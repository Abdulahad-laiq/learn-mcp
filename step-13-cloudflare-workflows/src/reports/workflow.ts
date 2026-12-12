import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { isAdmin, recheckEnvelope } from "../tenant";
import { APPROVAL_EVENT, APPROVAL_TIMEOUT, ApprovalEvent, SalesReportParams } from "./params";
import { decideReport, insertReport, moveReport, readOrdersPage, saveTotals, setProgress } from "./store";
import { mergePages, type PageTotals, type ReportTotals } from "./totals";

// Step 13: the generate_sales_report Workflow. It runs inside this same Worker
// (exported from src/index.ts, declared with exports.workflow in
// cloudflare.config.ts), long after start_sales_report has answered.
//
// HOW A WORKFLOW RUNS. run() is called again from the top whenever the run
// resumes: after a retry, a crash, a redeploy or a long wait. Each step.do()
// that already finished is NOT run again: Cloudflare hands back the result it
// saved. So:
//   - every side effect (a database write) is inside a step;
//   - step names never change between runs (no dates, no random values), so
//     "read orders page 3" always finds its saved result;
//   - what one step needs from another comes from the earlier step's saved
//     result, never from a variable set outside a step.
//
// WHY EACH STEP IS SAFE TO RETRY (a step can run more than once: it may fail
// after its write but before its result is saved, and be tried again):
//   check access         reads only. Running it twice reads twice.
//   start building       inserts the row with ON CONFLICT DO NOTHING and moves
//                        it from queued to building; a repeat finds it already
//                        building and changes nothing.
//   read orders page N   reads a fixed slice of orders (the IDs after the
//                        previous page's last ID, from that step's SAVED result)
//                        and SETS pages_read to N, never adds to it. The same
//                        page read twice gives the same subtotals.
//   compute totals       pure arithmetic on saved results, no database.
//   save report          re-checks the owner, then writes the totals only
//                        WHERE status = 'building'; the second time no row is
//                        building, so nothing is written twice.
//   wait for approval    not a step.do: Workflows keeps the event it received,
//                        so a resumed run gets the same decision back.
//   publish report       re-checks both users, then writes only
//                        WHERE status = 'ready': a second run changes nothing.
//   refuse / expire /    move the row only from the statuses they expect.
//   fail

/** Every database step: Neon may be waking up, so wait a little longer each time. */
const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 5, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

/** 200 pages of 500 orders: 100,000 orders in a year, well inside the free plan's 1,024 steps. */
export const MAX_PAGES = 200;

export interface SalesReportOutput {
  reportId: string;
  status: "published" | "rejected" | "expired" | "refused";
  reason?: string;
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(event: WorkflowEvent<unknown>, step: WorkflowStep): Promise<SalesReportOutput> {
    // Params crossed a boundary: check them before trusting a field. A bad
    // shape can never become valid, so don't retry; fail the run at once.
    const parsed = SalesReportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report's params are not valid.", "InvalidParams");
    const { tenant, reportId, year } = parsed.data;
    const { orgId, userId, requestId } = tenant;
    // The company comes from the envelope (set from the verified token when
    // the report was asked for). forTenant looks up where its data lives.
    const scope = { orgId, requestId };
    const log = (event: string, fields: Record<string, unknown> = {}) =>
      console.log(JSON.stringify({ event, org_id: orgId, request_id: requestId, report_id: reportId, ...fields }));

    try {
      // 1. Authority NOW: the user may have been removed since they asked.
      const access = await step.do("check access", DB_STEP, async () => ownerMayRead(tenant));
      if (!access.allowed) return await this.refuse(step, scope, reportId, { userId, year }, access.reason, log);

      // 2. The row exists (start_sales_report wrote it) and says "building".
      await step.do("start building", DB_STEP, async () => {
        await forTenant(scope, async (db) => {
          await insertReport(db, orgId, reportId, userId, year);
          await moveReport(db, orgId, reportId, ["queued"], { status: "building", stage: "reading_orders" });
        });
      });

      // 3. The year's orders, a page at a time. Each page starts after the
      // last order ID of the page before, taken from that step's saved result.
      const pages: PageTotals[] = [];
      let after = 0;
      for (let n = 1; ; n++) {
        if (n > MAX_PAGES) {
          throw new NonRetryableError(`This year has more than ${MAX_PAGES} pages of orders, more than one report can read.`, "TooManyOrders");
        }
        const page = await step.do(`read orders page ${n}`, DB_STEP, async () =>
          forTenant(scope, async (db) => {
            const totals = await readOrdersPage(db, orgId, year, after);
            await setProgress(db, orgId, reportId, n);
            return totals;
          }),
        );
        pages.push(page);
        if (page.done || page.lastOrderId === null) break;
        after = page.lastOrderId;
      }

      // 4. Add the pages up. No database: the same pages give the same report.
      const totals: ReportTotals = await step.do("compute totals", async () => mergePages(year, pages));

      // 5. Save it, if the owner may still have it. This is the write that
      // matters, so their membership is read again right before it.
      const saved = await step.do("save report", DB_STEP, async () => {
        const check = await ownerMayRead(tenant);
        if (!check.allowed) return check;
        await forTenant(scope, (db) => saveTotals(db, orgId, reportId, totals));
        return { allowed: true as const };
      });
      if (!saved.allowed) return await this.refuse(step, scope, reportId, { userId, year }, saved.reason, log);

      log("sales_report_ready", { year, pages: pages.length, orders: totals.orders });

      // 6. Wait for an admin's decision (approve_report sends the event).
      // While it waits the instance is "waiting": it is not running anywhere,
      // uses no CPU, and doesn't count toward the concurrent-instance limit.
      // Cloudflare keeps its saved steps; when the event arrives (or the
      // timeout passes) run() starts again from the top, every finished step
      // above hands back its saved result without touching Neon, and the run
      // carries on from here. An event sent before this line is reached is
      // kept for it, so an early approval isn't lost.
      let payload: unknown;
      try {
        payload = (await step.waitForEvent<ApprovalEvent>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })).payload;
      } catch {
        // Nobody decided in time. The report stays readable as expired.
        await step.do("expire report", DB_STEP, async () => {
          await forTenant(scope, (db) => moveReport(db, orgId, reportId, ["ready"], { status: "expired", stage: "expired" }));
        });
        log("sales_report_expired");
        return { reportId, status: "expired" };
      }
      // The event crossed a boundary too: check it before trusting a field.
      const parsedEvent = ApprovalEvent.safeParse(payload);
      if (!parsedEvent.success) {
        return await this.refuse(step, scope, reportId, { userId, year }, "The approval that arrived was not valid, so the report was not published.", log);
      }
      const decision = parsedEvent.data;

      // 7. Publish (or reject). Authority NOW, read from the database right
      // before the write: the approver must still be an admin of this company
      // and the report's owner still a member. Either may have changed in the
      // days the report waited.
      const published = await step.do("publish report", DB_STEP, async () => {
        const check = await mayPublish(tenant, decision);
        if (!check.allowed) return check;
        const status = decision.decision === "approve" ? ("published" as const) : ("rejected" as const);
        await forTenant(scope, (db) => decideReport(db, orgId, reportId, status, decision.approverId));
        return { allowed: true as const, status };
      });
      if (!published.allowed) return await this.refuse(step, scope, reportId, { userId, year }, published.reason, log);

      log(`sales_report_${published.status}`);
      return { reportId, status: published.status };
    } catch (error) {
      // A step failed on every retry (or a NonRetryableError). Record it on
      // the row, in words safe to show, then fail the run so Cloudflare shows
      // it as errored too. The error itself goes to the log as a summary only.
      log("sales_report_failed", { error: safeErrorSummary(error) });
      const reason =
        error instanceof Error && (error.name === "TooManyOrders" || error.name === "InvalidParams")
          ? error.message
          : "The report could not be built: the database kept failing. Try again later.";
      await step.do("mark failed", DB_STEP, async () => {
        await forTenant(scope, (db) =>
          moveReport(db, orgId, reportId, ["queued", "building", "ready"], { status: "failed", stage: "failed", reason }),
        );
      });
      throw error;
    }
  }

  /** Ends the run as refused, with the reason on the row. */
  private async refuse(
    step: WorkflowStep,
    scope: { orgId: string },
    reportId: string,
    owner: { userId: string; year: number },
    reason: string,
    log: (event: string, fields?: Record<string, unknown>) => void,
  ): Promise<SalesReportOutput> {
    await step.do("refuse report", DB_STEP, async () => {
      await forTenant(scope, async (db) => {
        // The row may not exist yet (a run started by hand), so record it
        // first; both writes are no-ops the second time.
        await insertReport(db, scope.orgId, reportId, owner.userId, owner.year);
        await moveReport(db, scope.orgId, reportId, ["queued", "building", "ready"], { status: "refused", stage: "refused", reason });
      });
    });
    log("sales_report_refused");
    return { reportId, status: "refused", reason };
  }
}

/** Is the user who asked for the report still a member of the company? Read from the database now. */
async function ownerMayRead(tenant: SalesReportParams["tenant"]): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const caller = await recheckEnvelope(tenant, "workflow");
  if (caller === "not_a_member") {
    return { allowed: false, reason: "The user who asked for this report is no longer a member of this company, so it was not built." };
  }
  return { allowed: true };
}

/**
 * May this decision be carried out NOW? The approver must still be an admin
 * (or owner) of the company, and the report's owner still a member. Both are
 * read from the membership table at this moment, not from when the report was
 * asked for or approved (authority at run time, AGENTS.md "Multi-tenancy").
 */
async function mayPublish(
  owner: SalesReportParams["tenant"],
  decision: ApprovalEvent,
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const approver = await recheckEnvelope({ orgId: owner.orgId, userId: decision.approverId, requestId: decision.requestId }, "workflow");
  if (approver === "not_a_member") {
    return { allowed: false, reason: "The admin who approved this report is no longer a member of this company, so it was not published." };
  }
  if (!isAdmin(approver)) {
    return { allowed: false, reason: `The person who approved this report is now a ${approver.role}, and only company admins and owners may approve reports, so it was not published.` };
  }
  const starter = await ownerMayRead(owner);
  if (!starter.allowed) {
    return { allowed: false, reason: "The user who asked for this report is no longer a member of this company, so it was not published." };
  }
  return { allowed: true };
}
