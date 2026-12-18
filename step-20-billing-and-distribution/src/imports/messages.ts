import { z } from "zod";
import { PlanId } from "../billing/plans";
import type { TenantEnvelope } from "../tenant";
import { BATCH_ROWS, type OrderRows } from "./csv";

// Step 12: the shape of one message on the learn-mcp-step-20-order-imports
// queue. The producer (bulk_import_orders) builds it, and the consumer
// checks it with this same schema before it trusts a single field, because a
// message is data that crossed a boundary: it may come from an older version
// of this code, or be redelivered long after it was sent.

/** Bumped if the shape ever changes, so a consumer can tell old messages from new. */
export const MESSAGE_VERSION = 1;

const Id = z.string().trim().min(1).max(200).regex(/^[^:]+$/, "must not contain ':'");

/** The tenant envelope (src/tenant/names.ts): who started the work, for which company. */
const Envelope = z.object({ orgId: Id, userId: Id, requestId: Id });

const Row = z.object({
  row: z.int().min(2).max(1_000_000),
  // Raw text from the file. The consumer validates each value; here only the size is bounded.
  values: z.record(z.string(), z.string().max(1_000)),
  error: z.string().max(300).optional(),
});

export const ImportBatchMessage = z.object({
  kind: z.literal("order-import-batch"),
  version: z.literal(MESSAGE_VERSION),
  tenant: Envelope,
  importId: z.uuid(),
  /**
   * Step 20: the plan the rows were counted on. The consumer stops if the
   * company's plan has gone down since (src/billing/runtime.ts). Optional, so
   * a message sent before step 20 still reads.
   */
  plan: PlanId.optional(),
  /** 1-based, for logs only: batches may be processed in any order. */
  batchNo: z.int().min(1),
  orders: z
    .array(z.object({ ref: z.string().max(200), rows: z.array(Row).min(1).max(BATCH_ROWS) }))
    .min(1)
    .refine((orders) => orders.reduce((n, o) => n + o.rows.length, 0) <= BATCH_ROWS, `a batch holds at most ${BATCH_ROWS} rows`),
});
export type ImportBatchMessage = z.infer<typeof ImportBatchMessage>;

/** One message per batch, each wrapped in the tenant envelope of the request that started the import. */
export function batchMessages(tenant: TenantEnvelope, importId: string, batches: OrderRows[][], plan?: PlanId): ImportBatchMessage[] {
  return batches.map((orders, i) => ({
    kind: "order-import-batch",
    version: MESSAGE_VERSION,
    tenant: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId },
    importId,
    ...(plan && { plan }),
    batchNo: i + 1,
    orders: orders.map((o) => ({ ref: o.ref, rows: o.rows.map((r) => ({ row: r.row, values: { ...r.values }, ...(r.error && { error: r.error }) })) })),
  }));
}
