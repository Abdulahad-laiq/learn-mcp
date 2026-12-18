import { env } from "cloudflare:workers";
import type { PlanId } from "../billing/plans";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { tenantEnvelope, type TenantContext } from "../tenant";
import { parseOrdersCsv, toBatches } from "./csv";
import { batchMessages, type ImportBatchMessage } from "./messages";
import { insertImport, recordFailures } from "./store";
import { withSpan } from "../observability/trace";

// Step 12: the producer side. bulk_import_orders calls startImport(), which
// records the import in Neon FIRST and only then puts its batches on the
// queue, so a batch can never arrive for an import that doesn't exist yet.

/**
 * Messages per sendBatch() call. Queues takes up to 100 messages and 256 KB
 * per call; a batch of 50 rows is a few KB, so 20 stays well under both.
 */
const SEND_CHUNK = 20;

export type StartResult =
  | { ok: true; importId: string; rows: number; orders: number; batches: number; notQueuedRows: number }
  | { ok: false; problem: string };

export async function startImport(caller: TenantContext, csv: string, plan?: PlanId): Promise<StartResult> {
  const parsed = parseOrdersCsv(csv);
  if (!parsed.ok) return parsed;

  const importId = crypto.randomUUID();
  const batches = toBatches(parsed.orders);
  // Every message carries the tenant envelope from the verified request: the
  // consumer takes the company and user from here, never from the file.
  // Step 20: and the plan the rows were counted on, re-checked by the consumer.
  const messages = batchMessages(tenantEnvelope(caller), importId, batches, plan);

  await forTenant(caller, (db) =>
    insertImport(db, caller.orgId, {
      importId,
      createdBy: caller.userId,
      rowsTotal: parsed.rows,
      ordersTotal: parsed.orders.length,
      batchesTotal: batches.length,
    }),
  );

  // Send in chunks. If a chunk can't be sent, its rows (and the later ones')
  // are marked failed now, so the import still finishes and says what to
  // import again, instead of waiting forever for messages that never left.
  let notQueuedRows = 0;
  for (let i = 0; i < messages.length; i += SEND_CHUNK) {
    const chunk = messages.slice(i, i + SEND_CHUNK);
    try {
      await withSpan("queue.send", { queue: "order-imports", org_id: caller.orgId, request_id: caller.requestId, import_id: importId, messages: chunk.length }, () =>
        env.ORDER_IMPORTS.sendBatch(chunk.map((body) => ({ body, contentType: "json" }))),
      );
    } catch (error) {
      console.error(JSON.stringify({ event: "import_send_failed", org_id: caller.orgId, request_id: caller.requestId, import_id: importId, error: safeErrorSummary(error) }));
      notQueuedRows = await markNotQueued(caller, importId, messages.slice(i));
      break;
    }
  }
  return { ok: true, importId, rows: parsed.rows, orders: parsed.orders.length, batches: batches.length, notQueuedRows };
}

async function markNotQueued(caller: TenantContext, importId: string, unsent: ImportBatchMessage[]): Promise<number> {
  const failures = unsent.flatMap((m) =>
    m.orders.flatMap((o) =>
      o.rows.map((r) => ({ row: r.row, orderRef: o.ref, problem: "not_queued", reason: "This row could not be queued for import. Import these rows again." })),
    ),
  );
  await forTenant(caller, (db) => recordFailures(db, caller.orgId, importId, failures));
  return failures.length;
}
