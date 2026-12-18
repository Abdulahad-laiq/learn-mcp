import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { userState } from "../state";
import { getTenant } from "../tenant";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";

export function registerClearDraft(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the user's draft order, its customer and all its lines, without creating an order. It can't be undone, " +
        "so confirm with the user first. To change one line, use add_to_draft instead (quantity 0 removes a line).",
      inputSchema: z.object({ confirmation_token: ConfirmationTokenField }),
      outputSchema: z.object({ cleared_lines: z.number().describe("How many lines the draft had.") }),
      // Deletes the draft; clearing an empty draft again changes nothing.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getTenant(ctx);
      // Step 16: confirm first, saying how much would be lost. An empty draft
      // has nothing to lose, so it is "cleared" without asking.
      const lines = await userState(caller)
        .viewDraft()
        .then((d) => d.lines.length)
        .catch(() => null);
      // A call that brings a confirmation back is always checked, so a replay
      // is refused even when the draft happens to be empty by then.
      const bringsConfirmation = ctx.mcpReq.requestState() !== undefined || args.confirmation_token !== undefined;
      if (lines !== 0 || bringsConfirmation) {
        const confirm = await confirmFirst(ctx, {
          tool: "clear_draft",
          args,
          summary: `Throw away your draft order${lines ? ` and its ${lines} line(s)` : ""}, without creating an order.`,
          word: "CLEAR",
        });
        if (confirm) return confirm;
      }
      const limited = await checkWriteLimit(caller, "clear_draft");
      if (limited) return limited;
      return withStorageErrors("clear_draft", "Clearing again is safe.", async () => {
        const result = await userState(caller).clearDraft();
        if (!result.ok) return toolError("The draft is being submitted right now, so it can't be cleared. Call view_draft in a moment.");
        return {
          content: [{ type: "text", text: result.clearedLines > 0 ? `Cleared the draft (${result.clearedLines} lines). No order was created.` : "The draft was already empty." }],
          structuredContent: { cleared_lines: result.clearedLines },
        };
      });
    },
  );
}
