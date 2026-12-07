import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { deleteNote } from "../../notes-store";

// ⚠️ A DELIBERATELY BAD version of delete_note, kept only for comparison.
// See ../../../tool-design-comparison.md for what is wrong and why.
// It is NOT registered in server.ts. To see how a model handles it, add
// registerBadRemove(server) there temporarily, try it in the MCP Inspector,
// then take it out again.
//
// What is wrong, on purpose:
// - The name "remove" doesn't say what it removes.
// - There is no title and no description.
// - The input is one loose string called "x": no format, no length limit,
//   no .describe(), so the model can't tell it wants a note ID.
// - No annotations, so hosts can't tell it destroys data.
// - No output schema, and the reply is a bare "ok" with no ID or title.
// - It throws on a missing note instead of returning a recoverable error.

export function registerBadRemove(server: McpServer): void {
  server.registerTool(
    "remove",
    {
      inputSchema: z.object({ x: z.string() }),
    },
    async ({ x }) => {
      const note = await deleteNote(x);
      if (!note) throw new Error("not found");
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
