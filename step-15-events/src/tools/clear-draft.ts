import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { userState } from "../state";
import { getTenant } from "../tenant";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

export function registerClearDraft(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throw away the user's draft order, its customer and all its lines, without creating an order. It can't be undone, " +
        "so confirm with the user first. To change one line, use add_to_draft instead (quantity 0 removes a line).",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared_lines: z.number().describe("How many lines the draft had.") }),
      // Deletes the draft; clearing an empty draft again changes nothing.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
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
