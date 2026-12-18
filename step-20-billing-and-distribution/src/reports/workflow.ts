import { planStillCovers } from "../billing/runtime";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { isAdmin, recheckEnvelope } from "../tenant";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  ApprovalEvent,
  CONFIRM_ABOVE_MONTHS,
  CONFIRMATION_EVENT,
  CONFIRMATION_TIMEOUT,
  ConfirmationEvent,
  monthCount,
  SalesReportParams,
  type ReportPeriod,
} from "./params";
import { countOrders, decideReport, insertReport, moveReport, readOrdersPage, saveTotals, setOrderCount, setProgress } from "./store";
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
//   count orders         (step 14) inserts the row if missing, counts and SETS
//                        orders_in_period: the same however often it runs.
//   ask for              (step 14) moves the row only from queued to
//   confirmation         awaiting_confirmation; a repeat finds nothing queued.
//   wait for             not a step.do: the answer tasks/update sent is kept
//   confirmation         by Workflows, so a resumed run gets it back.
//   check confirmation   reads only (the starter's membership, now).
//   cancel report        moves the row only from queued or awaiting_confirmation.
//   start building      inserts the row with ON CONFLICT DO NOTHING and moves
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

/** 200 pages of 500 orders: 100,000 orders in one report, well inside the free plan's 1,024 steps. */
export const MAX_PAGES = 200;

export interface SalesReportOutput {
  reportId: string;
  status: "published" | "rejected" | "expired" | "refused" | "cancelled";
  reason?: string;
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(event: WorkflowEvent<unknown>, step: WorkflowStep): Promise<SalesReportOutput> {
    // Params crossed a boundary: check them before trusting a field. A bad
    // shape can never become valid, so don't retry; fail the run at once.
    const parsed = SalesReportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report's params are not valid.", "InvalidParams");
    const { tenant, reportId, period, plan } = parsed.data;
    const { orgId, userId, requestId } = tenant;
    // The company comes from the envelope (set from the verified token when
    // the report was asked for). forTenant looks up where its data lives.
    const scope = { orgId, requestId };
    const log = (event: string, fields: Record<string, unknown> = {}) =>
      console.log(JSON.stringify({ event, org_id: orgId, request_id: requestId, report_id: reportId, ...fields }));

    try {
      // 1. Authority NOW: the user may have been removed since they asked.
      const access = await step.do("check access", DB_STEP, async () => ownerMayRead(tenant, plan));
      if (!access.allowed) return await this.refuse(step, scope, reportId, { userId, period }, access.reason, log);

      // 1b. Step 14: count the period's orders first. The count goes on the
      // row, where the confirmation form and the progress message read it.
      const orders = await step.do("count orders", DB_STEP, async () =>
        forTenant(scope, async (db) => {
          await insertReport(db, orgId, reportId, userId, period);
          const n = await countOrders(db, orgId, period);
          await setOrderCount(db, orgId, reportId, n);
          return n;
        }),
      );

      // 1c. Step 14: a report over more than a year waits for the user to
      // confirm it (the task's input_required state). The row says so, and
      // tasks/get shows the user a form; tasks/update sends their answer here.
      if (monthCount(period) > CONFIRM_ABOVE_MONTHS && !parsed.data.confirmed) {
        await step.do("ask for confirmation", DB_STEP, async () => {
          await forTenant(scope, (db) => moveReport(db, orgId, reportId, ["queued"], { status: "awaiting_confirmation", stage: "waiting_for_confirmation" }));
        });
        log("sales_report_awaiting_confirmation", { period, orders });

        // Like the approval wait: no CPU, no instance slot, and an answer sent
        // early is kept for this line.
        let answer: unknown;
        try {
          answer = (await step.waitForEvent<ConfirmationEvent>("wait for confirmation", { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT })).payload;
        } catch {
          return await this.cancel(step, scope, reportId, "Nobody confirmed this report within a day, so it was cancelled. Start it again when you're ready.", log);
        }

        // The answer is data that crossed a boundary, and authority is checked
        // NOW, in the database: it must come from the user who started the
        // report, for this company, and that user must still be a member.
        const decision = await step.do("check confirmation", DB_STEP, async () => checkConfirmation(tenant, answer));
        if (!decision.go) return await this.cancel(step, scope, reportId, decision.reason, log);
        log("sales_report_confirmed");
      }

      // 2. The row exists (start_sales_report wrote it) and says "building".
      await step.do("start building", DB_STEP, async () => {
        await forTenant(scope, async (db) => {
          await insertReport(db, orgId, reportId, userId, period);
          await moveReport(db, orgId, reportId, ["queued", "awaiting_confirmation"], { status: "building", stage: "reading_orders" });
        });
      });

      // 3. The period's orders, a page at a time. Each page starts after the
      // last order ID of the page before, taken from that step's saved result.
      const pages: PageTotals[] = [];
      let after = 0;
      for (let n = 1; ; n++) {
        if (n > MAX_PAGES) {
          throw new NonRetryableError(`This period has more than ${MAX_PAGES} pages of orders, more than one report can read. Choose fewer months.`, "TooManyOrders");
        }
        const page = await step.do(`read orders page ${n}`, DB_STEP, async () =>
          forTenant(scope, async (db) => {
            const totals = await readOrdersPage(db, orgId, period, after);
            await setProgress(db, orgId, reportId, n);
            return totals;
          }),
        );
        pages.push(page);
        if (page.done || page.lastOrderId === null) break;
        after = page.lastOrderId;
      }

      // 4. Add the pages up. No database: the same pages give the same report.
      const totals: ReportTotals = await step.do("compute totals", async () => mergePages(period, pages));

      // 5. Save it, if the owner may still have it. This is the write that
      // matters, so their membership is read again right before it.
      const saved = await step.do("save report", DB_STEP, async () => {
        const check = await ownerMayRead(tenant, plan);
        if (!check.allowed) return check;
        await forTenant(scope, (db) => saveTotals(db, orgId, reportId, totals));
        return { allowed: true as const };
      });
      if (!saved.allowed) return await this.refuse(step, scope, reportId, { userId, period }, saved.reason, log);

      log("sales_report_ready", { period, pages: pages.length, orders: totals.orders });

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
        return await this.refuse(step, scope, reportId, { userId, period }, "The approval that arrived was not valid, so the report was not published.", log);
      }
      const decision = parsedEvent.data;

      // 7. Publish (or reject). Authority NOW, read from the database right
      // before the write: the approver must still be an admin of this company
      // and the report's owner still a member. Either may have changed in the
      // days the report waited.
      const published = await step.do("publish report", DB_STEP, async () => {
        const check = await mayPublish(tenant, decision, plan);
        if (!check.allowed) return check;
        const status = decision.decision === "approve" ? ("published" as const) : ("rejected" as const);
        await forTenant(scope, (db) => decideReport(db, orgId, reportId, status, decision.approverId));
        return { allowed: true as const, status };
      });
      if (!published.allowed) return await this.refuse(step, scope, reportId, { userId, period }, published.reason, log);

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
          moveReport(db, orgId, reportId, ["queued", "awaiting_confirmation", "building", "ready"], { status: "failed", stage: "failed", reason }),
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
    owner: { userId: string; period: ReportPeriod },
    reason: string,
    log: (event: string, fields?: Record<string, unknown>) => void,
  ): Promise<SalesReportOutput> {
    await step.do("refuse report", DB_STEP, async () => {
      await forTenant(scope, async (db) => {
        // The row may not exist yet (a run started by hand), so record it
        // first; both writes are no-ops the second time.
        await insertReport(db, scope.orgId, reportId, owner.userId, owner.period);
        await moveReport(db, scope.orgId, reportId, ["queued", "awaiting_confirmation", "building", "ready"], { status: "refused", stage: "refused", reason });
      });
    });
    log("sales_report_refused");
    return { reportId, status: "refused", reason };
  }

  /** Step 14: ends the run as cancelled (declined, unanswered, or the user lost the right), with the reason on the row. */
  private async cancel(
    step: WorkflowStep,
    scope: { orgId: string },
    reportId: string,
    reason: string,
    log: (event: string, fields?: Record<string, unknown>) => void,
  ): Promise<SalesReportOutput> {
    await step.do("cancel report", DB_STEP, async () => {
      await forTenant(scope, (db) =>
        moveReport(db, scope.orgId, reportId, ["queued", "awaiting_confirmation"], { status: "cancelled", stage: "cancelled", reason }),
      );
    });
    log("sales_report_cancelled");
    return { reportId, status: "cancelled", reason };
  }
}

/**
 * Step 14: may the report go ahead on this answer? Checked when the answer
 * ARRIVES, against the database at this moment:
 *   - the answer must be well formed, and come from the same company and the
 *     same user who started the report (tasks/update checks this too, but the
 *     event is data that crossed a boundary, so the run checks it again);
 *   - that user must still be a member: one removed while the report waited
 *     gets it cancelled, with a reason that says so;
 *   - and they must have said yes.
 */
async function checkConfirmation(owner: SalesReportParams["tenant"], answer: unknown): Promise<{ go: true } | { go: false; reason: string }> {
  const parsed = ConfirmationEvent.safeParse(answer);
  if (!parsed.success || parsed.data.orgId !== owner.orgId || parsed.data.userId !== owner.userId) {
    return { go: false, reason: "The confirmation that arrived was not from the user who started this report, so it was cancelled." };
  }
  const starter = await recheckEnvelope({ orgId: owner.orgId, userId: owner.userId, requestId: parsed.data.requestId }, "workflow");
  if (starter === "not_a_member") {
    return { go: false, reason: "The user who started this report was removed from the company while it waited for confirmation, so it was cancelled." };
  }
  if (parsed.data.decision !== "confirm") {
    return { go: false, reason: "You chose not to build this report, so it was cancelled." };
  }
  return { go: true };
}

/**
 * Is the user who asked for the report still a member of the company, and
 * (step 20) does the company still have the plan the report was counted on?
 * Both read from the database now, before the run starts and again before it
 * saves the report.
 */
async function ownerMayRead(tenant: SalesReportParams["tenant"], plan: SalesReportParams["plan"]): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const caller = await recheckEnvelope(tenant, "workflow");
  if (caller === "not_a_member") {
    return { allowed: false, reason: "The user who asked for this report is no longer a member of this company, so it was not built." };
  }
  const covered = await planStillCovers(tenant.orgId, plan, "report");
  if (!covered.ok) return { allowed: false, reason: covered.reason };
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
  plan: SalesReportParams["plan"],
): Promise<{ allowed: true } | { allowed: false; reason: string }> {
  const approver = await recheckEnvelope({ orgId: owner.orgId, userId: decision.approverId, requestId: decision.requestId }, "workflow");
  if (approver === "not_a_member") {
    return { allowed: false, reason: "The admin who approved this report is no longer a member of this company, so it was not published." };
  }
  if (!isAdmin(approver)) {
    return { allowed: false, reason: `The person who approved this report is now a ${approver.role}, and only company admins and owners may approve reports, so it was not published.` };
  }
  // The membership check alone: the plan is checked by itself below, so each refusal keeps its own reason.
  const starter = await ownerMayRead(owner, undefined);
  if (!starter.allowed) {
    return { allowed: false, reason: "The user who asked for this report is no longer a member of this company, so it was not published." };
  }
  // Step 20: and the company still has the plan the report was counted on.
  const covered = await planStillCovers(owner.orgId, plan, "report");
  if (!covered.ok) return { allowed: false, reason: covered.reason };
  return { allowed: true };
}
