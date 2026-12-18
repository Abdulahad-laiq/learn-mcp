import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sendDecision } from "../reports/runs";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

// Step 13: an admin's decision on a built sales report. The report's Workflow
// run is waiting for it (step.waitForEvent in src/reports/workflow.ts); this
// tool sends the event and the run's last step publishes or rejects the
// report, after reading the approver's role from the database once more.

const ApproveReportInput = z.object({
  report_id: z
    .uuid({ error: "must be a report_id from start_sales_report or get_report_status." })
    .describe("The report to decide on. It must be built (status ready in get_report_status)."),
  decision: z.enum(["approve", "reject"]).describe("approve publishes the report; reject turns it down. Either is final."),
  confirmation_token: ConfirmationTokenField,
});

const ApproveReportOutput = z.object({
  report_id: z.string(),
  decision: z.enum(["approve", "reject"]),
  sent: z.literal(true).describe("The decision reached the report's run; get_report_status shows the outcome in a few seconds."),
});

export function registerApproveReport(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve or reject a sales report",
      description:
        "Approve (publish) or reject a sales report that has been built and is waiting for a decision (status ready in " +
        "get_report_status). Only company admins and owners may decide. The decision is final: a published or rejected report " +
        "can't be changed. The report is published a few seconds later, in the background; call get_report_status to see it. " +
        "A report waits 3 days for a decision and then expires. Confirm the decision with the user before calling.",
      inputSchema: ApproveReportInput,
      outputSchema: ApproveReportOutput,
      // It changes a report's status for good (published or rejected), but
      // deletes nothing. Sending the same decision twice changes nothing more
      // (the run only acts on the first), so it is idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { report_id, decision } = args;
      const caller = getTenant(ctx);
      // The role read from the membership table on this request. The Workflow
      // reads it AGAIN right before publishing, in case it changes meanwhile.
      if (!isAdmin(caller)) return forbidden("approve_report", caller.role);
      // Step 16: the decision is final, so the person confirms by typing it.
      const word = decision === "approve" ? "APPROVE" : "REJECT";
      const confirm = await confirmFirst(ctx, {
        tool: "approve_report",
        args,
        summary: `${decision === "approve" ? "Approve and publish" : "Reject"} sales report ${report_id}. The decision is final and can't be changed.`,
        word,
      });
      if (confirm) return confirm;
      // Step 11: the per-user write limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "approve_report");
      if (limited) return limited;
      return withStorageErrors(
        "approve_report",
        "The decision may or may not have been sent: call get_report_status to see the report before trying again.",
        async () => {
          const sent = await sendDecision(caller, report_id, decision);
          if (!sent.ok) {
            switch (sent.problem) {
              case "not_found":
                return toolError(`No sales report ${report_id} in this company. Call get_report_status with no report_id to list recent reports.`);
              case "not_ready":
                return toolError(
                  `Sales report ${report_id} is ${sent.report!.status}, so there is nothing to decide. Only a report with status ready can be approved or rejected.`,
                );
              case "run_gone":
                return toolError(`Sales report ${report_id} can no longer be decided on: its run has ended. Start a new report with start_sales_report.`);
            }
          }
          const verb = decision === "approve" ? "approval" : "rejection";
          return {
            content: [
              {
                type: "text",
                text: `Your ${verb} of sales report ${report_id} was sent. The report is being ${decision === "approve" ? "published" : "rejected"} in the background; call get_report_status in a few seconds to see it.`,
              },
            ],
            structuredContent: { report_id, decision, sent: true as const },
          };
        },
      );
    },
  );
}
