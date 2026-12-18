import type { PlanId } from "../billing/plans";
import { env } from "cloudflare:workers";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { isAdmin, tenantEnvelope, type TenantContext } from "../tenant";
import { APPROVAL_EVENT, CONFIRMATION_EVENT, PARAMS_VERSION, type ApprovalEvent, type ConfirmationEvent, type ReportPeriod, type SalesReportParams } from "./params";
import { countOrders, insertReport, loadReport, moveReport, recentReports, type ReportRecord } from "./store";
import { withSpan } from "../observability/trace";

// Step 13: what the report tools call. Starting a run, and reading one back:
// the report row from Neon (the source of truth, behind row-level security)
// joined with the live status Cloudflare keeps for the Workflow instance.

/** What Cloudflare says about a run, or "gone" once it has passed its retention (3 days on the free plan). */
export type RunStatus = InstanceStatus["status"] | "gone";

export interface ReportView extends ReportRecord {
  run_status: RunStatus;
  run_error: string | null;
}

/**
 * Records the report and starts its Workflow run, then returns at once. The
 * params carry the tenant envelope (who asked, for which company), never a
 * company from the model: the Workflow re-checks it before it reads or writes.
 */
export async function startReport(
  caller: TenantContext,
  period: ReportPeriod,
  confirmed = false,
  plan?: PlanId,
): Promise<{ ok: true; reportId: string } | { ok: false; problem: string }> {
  const reportId = crypto.randomUUID();
  // The row first, so get_report_status can find the report from the very
  // first moment, even before the run has started.
  await forTenant(caller, (db) => insertReport(db, caller.orgId, reportId, caller.userId, period));
  // Step 20: with the plan it was counted on, re-checked by the run.
  const params: SalesReportParams = { kind: "sales-report", version: PARAMS_VERSION, tenant: tenantEnvelope(caller), reportId, period, confirmed, ...(plan && { plan }) };
  try {
    // The report ID is the instance ID: one key finds both.
    await withSpan("workflow.create", { workflow: "sales-report", org_id: caller.orgId, request_id: caller.requestId, report_id: reportId }, () =>
      env.SALES_REPORTS.create({ id: reportId, params }),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "sales_report_start_failed", org_id: caller.orgId, request_id: caller.requestId, report_id: reportId, error: safeErrorSummary(error) }));
    const problem = "The report run could not be started. Nothing was built; try again in a moment.";
    await forTenant(caller, (db) => moveReport(db, caller.orgId, reportId, ["queued"], { status: "failed", stage: "failed", reason: problem }));
    return { ok: false, problem };
  }
  return { ok: true, reportId };
}

/**
 * Reports the caller may see: their own, or every report in the company for
 * an admin or owner. A report of another company is never found (row-level
 * security), and a colleague's is hidden from a member, so both give the same
 * "not found" answer.
 */
export async function viewReports(caller: TenantContext, reportId?: string): Promise<ReportView[]> {
  const everyone = isAdmin(caller);
  const rows = await forTenant(caller, async (db) => {
    if (!reportId) return recentReports(db, caller.orgId, caller.userId, everyone);
    const row = await loadReport(db, caller.orgId, reportId);
    return row && (everyone || row.created_by === caller.userId) ? [row] : [];
  });
  // Only now, for a report this caller may see, ask Cloudflare about its run.
  return Promise.all(rows.map(async (row) => ({ ...row, ...(await runStatus(row.report_id)) })));
}

async function runStatus(reportId: string): Promise<{ run_status: RunStatus; run_error: string | null }> {
  try {
    const status = await withSpan("workflow.status", { workflow: "sales-report", report_id: reportId }, async () =>
      (await env.SALES_REPORTS.get(reportId)).status(),
    );
    // The error itself stays in the logs; the row holds a reason safe to show.
    return { run_status: status.status, run_error: status.error ? status.error.name : null };
  } catch {
    // Not started yet, or past its retention: the Neon row still has the answer.
    return { run_status: "gone", run_error: null };
  }
}

export type DecisionResult =
  | { ok: true; report: ReportView }
  | { ok: false; problem: "not_found" | "not_ready" | "run_gone"; report?: ReportView };

/**
 * Sends an admin's decision to a ready report's run, where its last step is
 * waiting for it. The report is looked up in Neon first, as the caller, so a
 * report of another company is never found and no event goes to its run. The
 * Workflow checks the decision again, and the approver's role, before it
 * publishes anything.
 */
export async function sendDecision(caller: TenantContext, reportId: string, decision: ApprovalEvent["decision"]): Promise<DecisionResult> {
  const [report] = await viewReports(caller, reportId);
  if (!report) return { ok: false, problem: "not_found" };
  if (report.status !== "ready") return { ok: false, problem: "not_ready", report };
  if (report.run_status === "gone") return { ok: false, problem: "run_gone", report };
  const payload: ApprovalEvent = { decision, approverId: caller.userId, requestId: caller.requestId };
  await withSpan("workflow.send_event", { workflow: "sales-report", event: APPROVAL_EVENT, org_id: caller.orgId, request_id: caller.requestId, report_id: reportId }, async () =>
    (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload }),
  );
  return { ok: true, report };
}

/** Step 14: how many orders a period has, for the fallback's "are you sure?" question. */
export async function periodSize(caller: TenantContext, period: ReportPeriod): Promise<number> {
  return forTenant(caller, (db) => countOrders(db, caller.orgId, period));
}

/** A report that hasn't reached a final state yet: the only kind a cancel can still stop. */
const RUNNING = ["queued", "awaiting_confirmation", "building"] as const;

export type CancelResult = { ok: true; report: ReportView; cancelled: boolean } | { ok: false; problem: "not_found" };

/**
 * Step 14: cancels a report the caller may see (their own, or any in the
 * company for an admin; viewReports decides, so another company's is never
 * found). Cancelling STOPS the work: the Workflow run is terminated first,
 * so no later step can run, and only then is the row marked cancelled, and
 * only from a status that is still running. A report that already finished
 * (ready, published...) is left as it is: a finished task can't be cancelled.
 */
export async function cancelReport(caller: TenantContext, reportId: string): Promise<CancelResult> {
  const [report] = await viewReports(caller, reportId);
  if (!report) return { ok: false, problem: "not_found" };
  if (!(RUNNING as readonly string[]).includes(report.status)) return { ok: true, report, cancelled: false };

  try {
    await withSpan("workflow.terminate", { workflow: "sales-report", org_id: caller.orgId, request_id: caller.requestId, report_id: reportId }, async () =>
      (await env.SALES_REPORTS.get(reportId)).terminate(),
    );
  } catch (error) {
    // The run already ended (or is past its retention): nothing left to stop.
    console.log(JSON.stringify({ event: "sales_report_terminate_skipped", org_id: caller.orgId, request_id: caller.requestId, report_id: reportId, error: safeErrorSummary(error) }));
  }
  const who = report.created_by === caller.userId ? "you" : "an admin of your company";
  const cancelled = await forTenant(caller, (db) =>
    moveReport(db, caller.orgId, reportId, [...RUNNING], { status: "cancelled", stage: "cancelled", reason: `Cancelled by ${who} before it finished.` }),
  );
  console.log(JSON.stringify({ event: "sales_report_cancel", org_id: caller.orgId, request_id: caller.requestId, report_id: reportId, cancelled }));
  const [after] = await viewReports(caller, reportId);
  return { ok: true, report: after ?? report, cancelled };
}

export type ConfirmResult = { ok: true; sent: boolean } | { ok: false; problem: "not_found" | "not_the_starter" };

/**
 * Step 14: passes the user's answer to the confirmation form to the waiting
 * run. Only the user who started the report may answer it, in the same
 * company (the caller comes from the verified token, and viewReports reads
 * the report as them, so another company's report is never found). The run
 * checks the answer again, and the user's membership at that moment.
 * An answer to a report that isn't waiting any more is ignored, as the spec
 * asks for an answer that is no longer needed.
 */
export async function answerConfirmation(caller: TenantContext, reportId: string, decision: ConfirmationEvent["decision"]): Promise<ConfirmResult> {
  const [report] = await viewReports(caller, reportId);
  if (!report) return { ok: false, problem: "not_found" };
  if (report.created_by !== caller.userId) return { ok: false, problem: "not_the_starter" };
  if (report.status !== "awaiting_confirmation") return { ok: true, sent: false };
  const payload: ConfirmationEvent = { decision, userId: caller.userId, orgId: caller.orgId, requestId: caller.requestId };
  await withSpan("workflow.send_event", { workflow: "sales-report", event: CONFIRMATION_EVENT, org_id: caller.orgId, request_id: caller.requestId, report_id: reportId }, async () =>
    (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: CONFIRMATION_EVENT, payload }),
  );
  return { ok: true, sent: true };
}
