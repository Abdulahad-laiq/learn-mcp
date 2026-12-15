import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { answerConfirmation, cancelReport, viewReports } from "../reports/runs";
import { safeErrorSummary } from "../safe-error";
import { getTenant } from "../tenant";
import { clientSupportsTasks, missingTasksCapability, TASKS_EXTENSION, TaskIdParams, taskNotFound, type DetailedTask } from "./protocol";
import { CONFIRM_KEY, reportTask } from "./report-task";

// Step 14: the server side of the Tasks extension. Like the skills extension
// (src/skills/), it adds its own methods to the server and announces itself
// in the server's capabilities, so a client knows it may get task handles.
//
// The only kind of task this server makes is a sales report
// (generate_sales_report), so a task ID is a report ID.

/** The report ID is a UUID; anything else can't be a task of ours. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Serves tasks/get on a server. Call before the server answers anything. */
export function registerTasks(mcp: McpServer): void {
  const server = mcp.server;
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  // tasks/get: the task's status, and its result once it is done. The caller
  // comes from the verified token, exactly as for a tool, and the report is
  // read AS the caller: row-level security hides another company's, and
  // viewReports hides a colleague's from a plain member. Every one of those
  // gets the same "Task not found" as an ID that never existed.
  server.setRequestHandler("tasks/get", { params: TaskIdParams }, async ({ taskId }, ctx): Promise<Record<string, unknown>> => {
    if (!clientSupportsTasks(ctx)) throw missingTasksCapability();
    const caller = getTenant(ctx);
    if (!UUID.test(taskId)) throw taskNotFound();
    const [view] = await readOrFail("tasks/get", () => viewReports(caller, taskId.toLowerCase()));
    if (!view) throw taskNotFound();
    const task: DetailedTask = reportTask(view, caller.userId);
    return { ...task };
  });

  // tasks/cancel: stops the report. cancelReport terminates the Workflow run
  // first, so no later step can run, then marks the row cancelled. The ack is
  // empty; the client sees "cancelled" on its next tasks/get. A task that
  // already finished is left as it is (cancelling is a request, not a rewrite).
  server.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async ({ taskId }, ctx): Promise<Record<string, unknown>> => {
    if (!clientSupportsTasks(ctx)) throw missingTasksCapability();
    const caller = getTenant(ctx);
    if (!UUID.test(taskId)) throw taskNotFound();
    const outcome = await readOrFail("tasks/cancel", () => cancelReport(caller, taskId.toLowerCase()));
    if (!outcome.ok) throw taskNotFound();
    return {};
  });

  // tasks/update: the client's answers to the task's inputRequests. The only
  // question a report asks is the confirmation of a long report (CONFIRM_KEY);
  // answers to keys we never asked are ignored, as the spec says. Anything
  // but an accepted form with confirm: true counts as "no".
  //
  // The SDK lifts inputResponses out of the params before the handler sees
  // them (the same field carries answers on a retried tool call) and hands
  // them over, unvalidated, as ctx.mcpReq.inputResponses.
  server.setRequestHandler("tasks/update", { params: TaskIdParams }, async ({ taskId }, ctx): Promise<Record<string, unknown>> => {
    if (!clientSupportsTasks(ctx)) throw missingTasksCapability();
    const caller = getTenant(ctx);
    if (!UUID.test(taskId)) throw taskNotFound();
    const raw = ctx.mcpReq.inputResponses?.[CONFIRM_KEY];
    if (raw === undefined) return {};
    const answer = ElicitAnswer.safeParse(raw);
    const decision = answer.success && answer.data.action === "accept" && answer.data.content?.confirm === true ? "confirm" : "decline";
    const outcome = await readOrFail("tasks/update", () => answerConfirmation(caller, taskId.toLowerCase(), decision));
    if (!outcome.ok && outcome.problem === "not_found") throw taskNotFound();
    if (!outcome.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the user who started this report can answer its confirmation.");
    return {};
  });
}

/** An elicitation answer (ElicitResult): only the fields this server reads. */
const ElicitAnswer = z.looseObject({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.looseObject({ confirm: z.boolean().optional() }).optional(),
});

/** A database blip becomes a short, retryable error; the details go to the log only (safe-error.ts). */
async function readOrFail<T>(method: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    console.error(`${method} failed: ${safeErrorSummary(error)}`);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The server couldn't read this task just now. Try again in a moment.");
  }
}
