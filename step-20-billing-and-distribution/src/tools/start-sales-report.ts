import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Year, yearPeriod } from "../reports/params";
import { startReport } from "../reports/runs";
import { billed } from "../billing/listing";
import { confirmLargeShare, reserveUsage } from "../billing/meter";
import { ConfirmationTokenField } from "../security/confirm";
import { getTenant } from "../tenant";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Step 13: start a year-end sales report. The report is built by a Workflow
// (src/reports/workflow.ts) in the background, which can take minutes for a
// big year, so this tool only records the report and starts the run, and
// answers at once with its ID. get_report_status follows it.

const StartSalesReportInput = z.object({
  year: Year.optional().describe("The calendar year to report on, such as 2025. Leave it out for last year."),
  // Step 20: on a plan where one report is a large share of the month's
  // reports (Free includes two), the user confirms first.
  confirmation_token: ConfirmationTokenField,
});

const StartSalesReportOutput = z.object({
  report_id: z.string().describe("Pass this to get_report_status to follow the report."),
  year: z.number(),
  status: z.literal("queued"),
});

export function registerStartSalesReport(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description:
        "Start building a year-end sales report for the user's company: totals by month, the top products and the top customers. " +
        "Use it for one calendar year in a client without MCP Tasks; if your client supports Tasks, or the user wants a range of months, use generate_sales_report. " +
        "It runs IN THE BACKGROUND and this returns a report_id at once, before the report exists. Call get_report_status with the " +
        "report_id to see which step it is on and, when it is ready, a summary. A report usually takes under a minute; a big year can " +
        "take a few. Each call starts a NEW report, so if you're not sure one started, call get_report_status with no report_id (it " +
        "lists the user's recent reports) before calling again. Any member of the company may start one; an admin approves it later.",
      inputSchema: StartSalesReportInput,
      outputSchema: StartSalesReportOutput,
      // It adds a report and starts a run, changing nothing that exists; a
      // second call starts a second report (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getTenant(ctx);
      // Step 11: the per-user write limit comes first (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "start_sales_report");
      if (limited) return limited;
      const thisYear = new Date().getUTCFullYear();
      const target = args.year ?? thisYear - 1;
      if (target > thisYear) return toolError(`${target} hasn't started yet. Choose ${thisYear} or an earlier year.`);
      // Step 20: a report that uses a large share of the plan's monthly
      // reports is confirmed first, with a form that says how much.
      const share = await confirmLargeShare(ctx, caller, {
        tool: "start_sales_report",
        args,
        meter: "reports",
        amount: 1,
        what: `Build a sales report for ${target}, in the background.`,
      });
      if (share) return share;
      // Step 20: count the report against the plan; given back if it didn't start.
      const reserved = await reserveUsage(billed(ctx), "reports", 1, "start_sales_report");
      if (!reserved.ok) return reserved.error;
      return withStorageErrors(
        "start_sales_report",
        "The report may or may not have started: call get_report_status with no report_id to see the recent reports before trying again.",
        async () => {
          const started = await startReport(caller, yearPeriod(target), false, reserved.hold.planId).catch(async (error: unknown) => {
            await reserved.hold.release();
            throw error;
          });
          if (!started.ok) {
            await reserved.hold.release();
            return toolError(started.problem);
          }
          return {
            content: [
              {
                type: "text",
                text:
                  `Sales report ${started.reportId} for ${target} has started and is being built in the background. ` +
                  "Call get_report_status with this report_id to follow it; it usually takes under a minute.",
              },
            ],
            structuredContent: { report_id: started.reportId, year: target, status: "queued" as const },
          };
        },
      );
    },
  );
}
