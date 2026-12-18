import { planStillCovers } from "../billing/runtime";
import { forTenant } from "../db";
import { withSpan } from "../observability/trace";
import { auditService, SERVICE_ACTORS } from "../security/audit";
import { safeErrorSummary } from "../safe-error";
import { isAdmin, recheckEnvelope } from "../tenant";
import { ImportBatchMessage } from "./messages";
import { failUnwrittenRows, loadImport, refuseImport, writeBatch } from "./store";

// Step 12: the queue consumer. The same Worker that serves /mcp receives the
// import batches here (src/index.ts routes the queue() handler), a few at a
// time, in the background, long after bulk_import_orders has answered.
//
// Each message is handled on its own and acknowledged on its own:
//   ack()    it is done, or retrying can never help (a malformed message, an
//            import that isn't this company's, a user who may no longer
//            import). Bad ROWS are not a reason to retry either: they are
//            recorded with a reason and the message is done.
//   retry()  something passing went wrong (Neon or D1 unreachable, a
//            timeout). The queue delivers it again after a delay, and after
//            maxRetries (cloudflare.config.ts) moves it to the dead-letter
//            queue, whose consumer is handleDeadLetters below.
// Because every write is idempotent (store.ts), a retry, or a message that
// arrives twice, never creates a second order.

/** The roles that may import orders: the same ones the tool allows. */
export const MAY_IMPORT = "company admins and owners";

/** Seconds before a retry: a little longer each time, so a waking database has time. */
function retryDelay(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

/** A log line with the company first and no row data (names, prices) in it. */
function log(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export async function handleImportBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = ImportBatchMessage.safeParse(message.body);
    if (!parsed.success) {
      // No retry will make a malformed message valid. Without a valid envelope
      // we don't know whose import it is, so it can't be recorded anywhere.
      log("import_batch_malformed", { message_id: message.id });
      message.ack();
      continue;
    }
    const body = parsed.data;
    const { orgId, userId, requestId } = body.tenant;
    try {
      // Step 17: the consumer's span carries the request_id of the tool call
      // that queued it (trace context doesn't cross a queue by itself).
      const outcome = await withSpan("queue.consume", { queue: "order-imports", org_id: orgId, request_id: requestId, import_id: body.importId, batch: body.batchNo, attempt: message.attempts }, () =>
        processBatch(body),
      );
      log("import_batch", { org_id: orgId, request_id: requestId, import_id: body.importId, batch: body.batchNo, attempt: message.attempts, ...outcome });
      message.ack();
    } catch (error) {
      // Logged as a name and code, never the message: it could quote a row.
      console.error(
        JSON.stringify({ event: "import_batch_retry", org_id: orgId, user_id: userId, request_id: requestId, import_id: body.importId, batch: body.batchNo, attempt: message.attempts, error: safeErrorSummary(error) }),
      );
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

/** One batch: check whose it is, re-check the user's right to import, then write. */
export async function processBatch(body: ImportBatchMessage): Promise<Record<string, unknown>> {
  const { orgId, userId } = body.tenant;

  // Authority NOW, not when the import started: read the membership again.
  const caller = await recheckEnvelope(body.tenant);
  const refusal =
    caller === "not_a_member"
      ? "The user who started this import is no longer a member of this company, so the rest of the import was stopped."
      : !isAdmin(caller)
        ? `The user who started this import is now a ${caller.role}, and only ${MAY_IMPORT} may import orders, so the rest of the import was stopped.`
        : undefined;
  // Step 20: the plan NOW, too. If the company cancelled (or moved to a
  // smaller plan) since the rows were counted, the rest isn't written.
  const planRefusal = refusal ? undefined : await planStillCovers(orgId, body.plan, "import");
  const stop = refusal ?? (planRefusal && !planRefusal.ok ? planRefusal.reason : undefined);

  // The company comes from the envelope (set from the verified token when the
  // import started), never from the file. A removed user still has a company:
  // forTenant looks up its route when caller is not available.
  const scope = caller === "not_a_member" ? { orgId } : caller;
  return forTenant(scope, async (db) => {
    const imp = await loadImport(db, orgId, body.importId);
    // Row-level security shows only this company's imports, so a message that
    // names another company's import finds nothing here.
    if (!imp) return { outcome: "unknown_import" };
    if (imp.created_by !== userId) return { outcome: "wrong_user" };

    if (stop || imp.status === "refused") {
      if (stop) await refuseImport(db, orgId, body.importId, stop);
      const reason = stop ?? imp.refused_reason ?? "The import was stopped.";
      const failed = await failUnwrittenRows(db, orgId, body.importId, body.orders, "refused", reason);
      return { outcome: "refused", rows_failed: failed };
    }
    const { ordersWritten, rowsFailed } = await writeBatch(db, orgId, body.importId, body.orders);
    return { outcome: "written", orders_written: ordersWritten, rows_failed: rowsFailed };
  });
}

/**
 * The dead-letter queue's consumer. A message lands there after it failed
 * every retry; its rows were never written. Without this, the import would
 * show those rows as "waiting" forever (and the dead-letter queue deletes
 * unconsumed messages after a few days anyway). So each one's unwritten rows
 * are marked failed with a reason the user can act on: import them again.
 */
export async function handleDeadLetters(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    const parsed = ImportBatchMessage.safeParse(message.body);
    if (!parsed.success) {
      log("import_dead_letter_malformed", { message_id: message.id });
      message.ack();
      continue;
    }
    const body = parsed.data;
    try {
      const failed = await forTenant({ orgId: body.tenant.orgId }, async (db) => {
        const imp = await loadImport(db, body.tenant.orgId, body.importId);
        if (!imp || imp.created_by !== body.tenant.userId) return 0;
        return failUnwrittenRows(
          db,
          body.tenant.orgId,
          body.importId,
          body.orders,
          "not_processed",
          "This row could not be written after several tries (the database may have been unavailable). Import these rows again.",
        );
      });
      // Step 16: bookkeeping with no person behind it, under its own service identity.
      auditService(SERVICE_ACTORS.importDeadLetters, "mark_unwritten_rows_failed", body.tenant.orgId, body.tenant.requestId);
      log("import_dead_letter", { org_id: body.tenant.orgId, request_id: body.tenant.requestId, import_id: body.importId, batch: body.batchNo, rows_failed: failed });
      message.ack();
    } catch (error) {
      console.error(JSON.stringify({ event: "import_dead_letter_retry", org_id: body.tenant.orgId, import_id: body.importId, error: safeErrorSummary(error) }));
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}
