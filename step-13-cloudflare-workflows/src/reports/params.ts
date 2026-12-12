import { z } from "zod";

// Step 13: what a sales report Workflow run is started with. start_sales_report
// builds it; the Workflow checks it with this same schema before it trusts a
// field, because params are data that crossed a boundary: a run can be started
// by an older version of this code, or by hand with `cf workflows instances create`.

/** Bumped if the shape ever changes, so a run can tell old params from new. */
export const PARAMS_VERSION = 1;

/** The Workflow's name in cloudflare.config.ts. The step number keeps step 14's runs apart. */
export const SALES_REPORT_WORKFLOW = "learn-mcp-step-13-sales-report";

const Id = z.string().trim().min(1).max(200).regex(/^[^:]+$/, "must not contain ':'");

/** The years a report can cover: the same range the table allows. */
export const Year = z.int().min(2000).max(2100);

export const SalesReportParams = z.object({
  kind: z.literal("sales-report"),
  version: z.literal(PARAMS_VERSION),
  /** The tenant envelope (src/tenant/names.ts): who asked, for which company. */
  tenant: z.object({ orgId: Id, userId: Id, requestId: Id }),
  /** Also the Workflow instance ID. */
  reportId: z.uuid(),
  year: Year,
});
export type SalesReportParams = z.infer<typeof SalesReportParams>;

/** The event approve_report sends and the Workflow's last step waits for. Letters, digits, - and _ only. */
export const APPROVAL_EVENT = "report-approval";

/**
 * How long a built report waits for a decision. Long enough for a manager who
 * is away for a couple of days, short enough that a forgotten report expires
 * within the week. While it waits the run uses no CPU and doesn't count toward
 * the account's concurrent-instance limit.
 */
export const APPROVAL_TIMEOUT = "3 days";

/** What approve_report sends. Checked again by the Workflow: an event is data that crossed a boundary. */
export const ApprovalEvent = z.object({
  decision: z.enum(["approve", "reject"]),
  /** The admin who decided, from their verified token. Re-checked right before publishing. */
  approverId: Id,
  requestId: Id,
});
export type ApprovalEvent = z.infer<typeof ApprovalEvent>;
