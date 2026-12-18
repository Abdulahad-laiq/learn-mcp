import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CONFIRM_ABOVE_MONTHS, describePeriod, MAX_MONTHS, Month, monthCount, monthsOf, type ReportPeriod } from "../reports/params";
import { periodSize, startReport } from "../reports/runs";
import { clientSupportsTasks, POLL_INTERVAL_MS, type CreateTaskResult } from "../tasks/protocol";
import { billed } from "../billing/listing";
import { confirmLargeShare, reserveUsage } from "../billing/meter";
import { ConfirmationTokenField } from "../security/confirm";
import { getTenant } from "../tenant";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Step 14: generate_sales_report, the task-based way to build a sales report.
// It starts the same Workflow as step 13's start_sales_report (one report row
// in Neon, one Workflow instance with the report's ID), then answers at once:
//
//   - to a client that supports the Tasks extension (it says so in this
//     request's _meta), with a TASK HANDLE. The client follows the report with
//     tasks/get (src/tasks/) and gets the finished report from it.
//   - to any other client, with a plain answer naming the report ID, to follow
//     with get_report_status, the step 13 fallback. Never by holding the call
//     open: a report can take minutes, longer than a tool call should.
//
// A report over more than a year is confirmed by the user first. A Tasks
// client is asked through the task itself: the run waits in input_required
// with a form until tasks/update answers it. Any other client gets the plain
// two-call fallback: the first call starts nothing and states the size; the
// model asks the user, then calls again with confirm_large: true.

const GenerateSalesReportInput = z.object({
  from_month: Month.optional().describe("The first month to include, written YYYY-MM, such as 2025-01."),
  to_month: Month.optional().describe(
    "The last month to include, written YYYY-MM, such as 2025-12. With only from_month, the report runs to last month; " +
      "with only to_month, it covers the 12 months ending there.",
  ),
  confirm_large: z
    .boolean()
    .optional()
    .describe(
      "Only for a period longer than 12 months, and only after the user has said yes to its size: set true to build it. " +
        "Leave it out the first time; the answer then tells you the size to ask the user about.",
    ),
  // Step 20: on a plan where one report is a large share of the month's
  // reports (Free includes two), the user confirms first.
  confirmation_token: ConfirmationTokenField,
});

/** "YYYY-MM" of a date, in UTC. */
function monthOf(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** The period asked for, with the defaults filled in, or why it can't be used. */
export function choosePeriod(input: { from_month?: string; to_month?: string }, now = new Date()): ReportPeriod | string {
  const thisMonth = monthOf(now);
  const lastMonth = monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
  const lastYear = now.getUTCFullYear() - 1;
  let period: ReportPeriod;
  if (!input.from_month && !input.to_month) period = { from: `${lastYear}-01`, to: `${lastYear}-12` };
  else if (input.from_month && !input.to_month) period = { from: input.from_month, to: lastMonth < input.from_month ? input.from_month : lastMonth };
  else if (!input.from_month && input.to_month) period = { from: monthsOf({ from: "2000-01", to: input.to_month }).at(-12) ?? "2000-01", to: input.to_month };
  else period = { from: input.from_month!, to: input.to_month! };

  if (period.to > thisMonth) return `${period.to} hasn't started yet. Choose ${thisMonth} or an earlier month as to_month.`;
  const months = monthCount(period);
  if (months < 1) return `from_month (${period.from}) is after to_month (${period.to}). Swap them.`;
  if (months > MAX_MONTHS) return `${describePeriod(period)} is ${months} months; one report covers at most ${MAX_MONTHS}. Split it into shorter reports.`;
  return period;
}

export function registerGenerateSalesReport(server: McpServer): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Build a sales report for the user's company over a range of whole months (up to 36; by default last calendar year): " +
        "the report tool to use when your client supports MCP Tasks or the period isn't one calendar year (otherwise start_sales_report). " +
        "totals by month, the top products and the top customers. It reads every order in the period, which can take minutes, so it " +
        "runs in the background. If your client supports MCP Tasks, this returns a task: follow it with tasks/get, which shows the " +
        "progress and then the finished report. Otherwise it returns a report_id at once: call get_report_status with it to follow the " +
        "report. Each call starts a NEW report, so if you're not sure one started, call get_report_status with no report_id before " +
        "calling again. A period over 12 months needs the user's yes first: the task asks for it, or without Tasks the first call " +
        "starts nothing and tells you the size to confirm. Any member may start one; an admin publishes it later with approve_report.",
      inputSchema: GenerateSalesReportInput,
      // No outputSchema: the answer is either a task handle or a short plain
      // result, and the finished report comes later, through tasks/get.
      // It adds a report and starts a run, changing nothing that exists; a
      // second call starts a second report (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) => {
      const caller = getTenant(ctx);
      // Step 11: the per-user write limit comes first (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "generate_sales_report");
      if (limited) return limited;
      const period = choosePeriod(input);
      if (typeof period === "string") return toolError(period);
      const label = describePeriod(period);

      return withStorageErrors(
        "generate_sales_report",
        "The report may or may not have started: call get_report_status with no report_id to see the recent reports before trying again.",
        async () => {
          // The report row first, then the Workflow run: by the time the
          // handle below reaches the client, tasks/get can already find it.
          const tasks = clientSupportsTasks(ctx);
          const large = monthCount(period) > CONFIRM_ABOVE_MONTHS;
          if (large && !tasks && input.confirm_large !== true) {
            const orders = await periodSize(caller, period);
            const months = monthCount(period);
            return {
              content: [
                {
                  type: "text" as const,
                  text:
                    `Nothing started yet. A report for ${label} covers ${months} months, more than a year, and reads ${orders} order(s); ` +
                    "it can take several minutes. Ask the user whether to build it. Only if they say yes, call generate_sales_report " +
                    "again with the same months and confirm_large: true.",
                },
              ],
              structuredContent: { status: "needs_confirmation" as const, period, months, orders_in_period: orders, confirm_with: "confirm_large" },
            };
          }
          // Step 20: after the size question (so a two-call client answers it
          // first), a report that uses a large share of the plan's monthly
          // reports is confirmed with a form that says how much.
          const share = await confirmLargeShare(ctx, caller, {
            tool: "generate_sales_report",
            args: input,
            meter: "reports",
            amount: 1,
            what: `Build a sales report for ${label}, in the background.`,
          });
          if (share) return share;
          // Count it against the plan; given back if it didn't start.
          const reserved = await reserveUsage(billed(ctx), "reports", 1, "generate_sales_report");
          if (!reserved.ok) return reserved.error;
          // A Tasks client's long report asks inside the task (confirmed false);
          // a fallback client got here only after confirm_large: true.
          const started = await startReport(caller, period, large && !tasks, reserved.hold.planId).catch(async (error: unknown) => {
            await reserved.hold.release();
            throw error;
          });
          if (!started.ok) {
            await reserved.hold.release();
            return toolError(started.problem);
          }

          if (tasks) {
            const now = new Date().toISOString();
            const task: CreateTaskResult = {
              resultType: "task",
              taskId: started.reportId,
              status: "working",
              statusMessage: large ? `Sales report for ${label}: counting its orders, then it asks you to confirm.` : `Sales report for ${label}: waiting to start.`,
              createdAt: now,
              lastUpdatedAt: now,
              ttlMs: null,
              pollIntervalMs: POLL_INTERVAL_MS,
            };
            // A task handle is not a CallToolResult, and the SDK's handler type
            // only knows those. It lets any resultType through on tools/call,
            // so this cast only changes what TypeScript is told.
            return task as unknown as CallToolResult;
          }

          // The fallback, for a client without Tasks: the step 13 way.
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Sales report ${started.reportId} for ${label} has started and is being built in the background. ` +
                  "Call get_report_status with this report_id to follow it; it usually takes under a minute.",
              },
            ],
            structuredContent: { report_id: started.reportId, period, status: "queued" as const, follow_with: "get_report_status" },
          };
        },
      );
    },
  );
}
