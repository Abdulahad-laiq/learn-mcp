import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { userState } from "../state";
import { getTenant } from "../tenant";
import { DraftOutput, draftResult } from "./draft-shared";
import { withStorageErrors } from "./errors";

export function registerViewDraft(server: McpServer): void {
  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Show the user's own draft order: its customer and lines, priced at today's catalog prices, and when it expires. " +
        "The draft is kept between messages and conversations, so call this before adding to it or submitting it if you are not sure what it holds. " +
        "Read-only.",
      inputSchema: z.object({}),
      outputSchema: DraftOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("view_draft", "It only reads, so trying again is safe.", async () => {
        const draft = await userState(caller).viewDraft();
        return draftResult(caller, draft, "Your draft order:");
      });
    },
  );
}
