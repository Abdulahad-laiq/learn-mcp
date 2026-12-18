import { z } from "zod";
import { PlanId } from "../billing/plans";

// Step 13: what a sales report Workflow run is started with. Step 14 turned the
// year into a period of whole months (params version 2). generate_sales_report
// and start_sales_report build it; the Workflow checks it with this same schema
// before it trusts a field, because params are data that crossed a boundary: a
// run can be started by an older version of this code, or by hand with
// `cf workflows instances create`.

/** Bumped if the shape ever changes, so a run can tell old params from new. */
export const PARAMS_VERSION = 2;

/** The Workflow's name in cloudflare.config.ts. The step number keeps step 14's runs apart. */
export const SALES_REPORT_WORKFLOW = "learn-mcp-step-20-sales-report";

const Id = z.string().trim().min(1).max(200).regex(/^[^:]+$/, "must not contain ':'");

/** The years a report can cover: the same range the table allows. */
export const Year = z.int().min(2000).max(2100);

/** A calendar month, such as 2025-07. */
export const Month = z.string().regex(/^(20\d\d|2100)-(0[1-9]|1[0-2])$/, "must be a month written YYYY-MM, such as 2025-07");

/** The longest period one report may cover (migration 0015 allows the same). */
export const MAX_MONTHS = 36;

/**
 * Step 14: a report over more months than this asks the user to confirm it
 * before it reads anything (the task's input_required state), because it
 * reads a lot of orders and holds a database connection for longer.
 */
export const CONFIRM_ABOVE_MONTHS = 12;

/** Whole months, both ends included: { from: "2025-01", to: "2025-12" } is the year 2025. */
export const ReportPeriod = z.object({ from: Month, to: Month });
export type ReportPeriod = z.infer<typeof ReportPeriod>;

function monthNumber(month: string): number {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return y * 12 + (m - 1);
}

function monthName(n: number): string {
  return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
}

/** How many months a period covers, both ends included (2025-01 to 2025-12 is 12; backwards is 0 or less). */
export function monthCount(period: ReportPeriod): number {
  return monthNumber(period.to) - monthNumber(period.from) + 1;
}

/** A whole calendar year as a period. */
export function yearPeriod(year: number): ReportPeriod {
  return { from: `${year}-01`, to: `${year}-12` };
}

/** Every month of a period, in order: ["2025-11", "2025-12", "2026-01"]. */
export function monthsOf(period: ReportPeriod): string[] {
  const first = monthNumber(period.from);
  return Array.from({ length: Math.max(0, monthCount(period)) }, (_, i) => monthName(first + i));
}

/**
 * The period as [start, end) dates for SQL: the first day of the first month,
 * and the first day of the month AFTER the last one, so "order_date < end"
 * never misses the last day of the last month.
 */
export function periodDates(period: ReportPeriod): { start: string; end: string } {
  return { start: `${period.from}-01`, end: `${monthName(monthNumber(period.to) + 1)}-01` };
}

/** The year the period starts in: what the table's year column holds. */
export function periodYear(period: ReportPeriod): number {
  return Number(period.from.slice(0, 4));
}

/** "2025" for a whole calendar year, else "2025-07 to 2026-12". */
export function describePeriod(period: ReportPeriod): string {
  const year = period.from.slice(0, 4);
  return period.from === `${year}-01` && period.to === `${year}-12` ? year : `${period.from} to ${period.to}`;
}

export const SalesReportParams = z.object({
  kind: z.literal("sales-report"),
  version: z.literal(PARAMS_VERSION),
  /** The tenant envelope (src/tenant/names.ts): who asked, for which company. */
  tenant: z.object({ orgId: Id, userId: Id, requestId: Id }),
  /** Also the Workflow instance ID. */
  reportId: z.uuid(),
  /** Step 14: the months to report on (version 1 had a year here). */
  period: ReportPeriod.refine((p) => monthCount(p) >= 1 && monthCount(p) <= MAX_MONTHS, `must cover 1 to ${MAX_MONTHS} months`),
  /**
   * Step 14: true when the user already confirmed a long report before it
   * started (the fallback for clients without Tasks: the model asked them and
   * called again with confirm_large). Otherwise a report over
   * CONFIRM_ABOVE_MONTHS waits for a confirmation event.
   */
  confirmed: z.boolean().default(false),
  /**
   * Step 20: the plan the report was counted on. The run stops if the
   * company's plan has gone down since (src/billing/runtime.ts). Optional, so
   * a run started before step 20 still reads.
   */
  plan: PlanId.optional(),
});

/** The event tasks/update sends when the user answers the confirmation form, and the Workflow waits for. */
export const CONFIRMATION_EVENT = "report-confirmation";

/**
 * How long a long report waits for the user to confirm it. A day is enough to
 * come back to the chat; after that nobody is waiting for it, so it is cancelled.
 */
export const CONFIRMATION_TIMEOUT = "1 day";

/** What tasks/update sends. Checked again by the Workflow: an event is data that crossed a boundary. */
export const ConfirmationEvent = z.object({
  decision: z.enum(["confirm", "decline"]),
  /** Who answered, from their verified token. The Workflow refuses an answer from anyone but the starter. */
  userId: Id,
  orgId: Id,
  requestId: Id,
});
export type ConfirmationEvent = z.infer<typeof ConfirmationEvent>;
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
