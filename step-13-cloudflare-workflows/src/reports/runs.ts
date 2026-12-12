import { env } from "cloudflare:workers";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { isAdmin, tenantEnvelope, type TenantContext } from "../tenant";
import { APPROVAL_EVENT, PARAMS_VERSION, type ApprovalEvent, type SalesReportParams } from "./params";
import { insertReport, loadReport, moveReport, recentReports, type ReportRecord } from "./store";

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
export async function startReport(caller: TenantContext, year: number): Promise<{ ok: true; reportId: string } | { ok: false; problem: string }> {
  const reportId = crypto.randomUUID();
  // The row first, so get_report_status can find the report from the very
  // first moment, even before the run has started.
  await forTenant(caller, (db) => insertReport(db, caller.orgId, reportId, caller.userId, year));
  const params: SalesReportParams = { kind: "sales-report", version: PARAMS_VERSION, tenant: tenantEnvelope(caller), reportId, year };
  try {
    // The report ID is the instance ID: one key finds both.
    await env.SALES_REPORTS.create({ id: reportId, params });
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
    const instance = await env.SALES_REPORTS.get(reportId);
    const status = await instance.status();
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
  await (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload });
  return { ok: true, report };
}
