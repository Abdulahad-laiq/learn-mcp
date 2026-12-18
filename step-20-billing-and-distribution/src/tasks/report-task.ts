import { ProtocolErrorCode } from "@modelcontextprotocol/server";
import { describePeriod, monthCount } from "../reports/params";
import { PAGE_SIZE } from "../reports/store";
import type { ReportView } from "../reports/runs";
import { describeReport, toReport } from "../tools/get-report-status";
import { isoTime, POLL_INTERVAL_MS, type DetailedTask } from "./protocol";

// Step 14: a sales report seen as an MCP task. The task ID is the report ID,
// which is also the Workflow instance ID, so nothing about a task is kept
// anywhere but the report row in Neon and Cloudflare's record of the run.
// Any copy of the Worker can answer for any task (lesson 17.4).
//
// The report row is the source of truth for the status; Cloudflare's own
// status of the run fills in what the row can't know (a run that errored
// before it could record why).

/**
 * The status message while a report is being built: how progress reaches the
 * client (the spec sends no progress notifications for tasks). The Workflow
 * records the order count before it reads, then the pages read after each
 * page step, so "page 3 of 5" is real progress, not time passing.
 */
export function workingMessage(view: ReportView): string {
  const period = describePeriod({ from: view.period_from, to: view.period_to });
  const total = view.orders_in_period;
  if (view.status === "queued") {
    return total === null ? `Sales report for ${period}: starting.` : `Sales report for ${period}: ${total} order(s) to read, starting.`;
  }
  if (view.pages_read === 0) return `Sales report for ${period}: starting to read ${total ?? "the"} order(s).`;
  if (total === null) return `Sales report for ${period}: reading orders, ${view.pages_read} page(s) read.`;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const read = Math.min(view.pages_read * PAGE_SIZE, total);
  return `Sales report for ${period}: reading orders, page ${Math.min(view.pages_read, pages)} of ${pages} (${read} of ${total} orders) read.`;
}

/** The key of the confirmation question in inputRequests. Unique for the task: it is only ever asked once. */
export const CONFIRM_KEY = "confirm_large_report";

/** The elicitation form a long report asks its starter to fill in, stating its size. */
export function confirmationRequest(view: ReportView): { method: string; params: Record<string, unknown> } {
  const period = { from: view.period_from, to: view.period_to };
  const months = monthCount(period);
  const orders = view.orders_in_period;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${months} months (${describePeriod(period)}), more than a year` +
        (orders === null ? "" : `, and reads ${orders.toLocaleString("en-US")} order(s)`) +
        ". It can take several minutes. Build it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Build this report", description: `Yes builds the ${months}-month report; no cancels it.` },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The tool result a finished report task carries: the same text and data get_report_status gives. */
export function reportResult(view: ReportView, userId: string): Record<string, unknown> {
  const report = toReport(view, userId);
  return {
    content: [{ type: "text", text: describeReport(report) }],
    structuredContent: { report },
    // A report its owner may no longer have is an answer, not a crash: the
    // spec puts a tool's own error in a completed task, marked isError.
    ...(report.status === "refused" ? { isError: true } : {}),
  };
}

/**
 * The task for one report the caller may see (viewReports already checked
 * that). Statuses map like this:
 *
 *   queued, building            working          statusMessage says how far it got
 *   awaiting_confirmation       input_required   inputRequests = the confirmation form
 *   ready, published,           completed        result = the report; publishing stays
 *   rejected, expired                            approve_report's job
 *   refused                     completed        result marked isError, with the reason
 *   failed, or a run Cloudflare failed           error = the reason, safe to show
 *   says errored
 *   cancelled, or a run         cancelled
 *   Cloudflare says terminated
 */
export function reportTask(view: ReportView, userId: string): DetailedTask {
  const base = {
    taskId: view.report_id,
    createdAt: isoTime(view.created_at),
    lastUpdatedAt: isoTime(view.updated_at),
    // Readable for as long as the report row exists: it is never deleted.
    ttlMs: null,
  };
  const stillRunning = view.status === "queued" || view.status === "building" || view.status === "awaiting_confirmation";

  if (view.status === "cancelled" || (stillRunning && view.run_status === "terminated")) {
    return { ...base, status: "cancelled", statusMessage: view.reason ?? "The report was cancelled." };
  }
  if (view.status === "failed" || (stillRunning && view.run_status === "errored")) {
    const message = view.reason ?? "The report run failed. Start a new report.";
    return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }
  if (stillRunning && view.run_status === "gone") {
    // Cloudflare no longer has the run and the row never finished: it can't move again.
    const message = "The report run is no longer available and never finished. Start a new report.";
    return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
  }
  if (view.status === "awaiting_confirmation") {
    // Only the user who started it may answer (tasks/update checks), so only
    // they are asked. An admin following a colleague's report sees that it
    // waits, and for whom.
    if (view.created_by !== userId) {
      return { ...base, status: "input_required", statusMessage: "Waiting for the user who started this report to confirm it.", pollIntervalMs: POLL_INTERVAL_MS };
    }
    return {
      ...base,
      status: "input_required",
      statusMessage: "Waiting for you to confirm this long report.",
      pollIntervalMs: POLL_INTERVAL_MS,
      inputRequests: { [CONFIRM_KEY]: confirmationRequest(view) },
    };
  }
  if (stillRunning) {
    return { ...base, status: "working", statusMessage: workingMessage(view), pollIntervalMs: POLL_INTERVAL_MS };
  }
  const statusMessage =
    view.status === "refused" ? (view.reason ?? "The report was refused.") : view.status === "ready" ? "Built. An admin can publish it with approve_report." : `Built, then ${view.status}.`;
  return { ...base, status: "completed", statusMessage, result: reportResult(view, userId) };
}
