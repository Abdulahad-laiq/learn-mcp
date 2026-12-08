import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { listNotes } from "../notes-store";
import { toolError } from "./errors";
import { NoteSummaryShape } from "./schemas";

const ListNotesInput = z.object({
  limit: z
    .int({ error: "must be a whole number from 1 to 50." })
    .min(1, { error: "must be at least 1." })
    .max(50, { error: "can be at most 50. Ask for 50 and page with nextCursor to see more." })
    .default(20)
    .describe("How many notes to return in this page, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1, { error: "can't be empty. Leave cursor out to get the first page." })
    .max(1024, { error: "is not a cursor from list_notes. Leave it out to get the first page." })
    .optional()
    .describe("The nextCursor from a previous list_notes call, to get the next page. Leave it out for the first page."),
});

const ListNotesOutput = z.object({
  notes: z
    .array(NoteSummaryShape)
    .describe("One page of notes: ID, title, category and creation time, without the body."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page, or null when there are no more notes."),
});

export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved notes, one page at a time, with each note's ID, title, category and creation time (not the body). " +
        "Use this when the user wants to see their notes, or to find a note's ID before get_note or delete_note. " +
        "To read one note in full, use get_note.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: {
        // Only reads. destructiveHint is set anyway because the Anthropic
        // Directory asks for it on every tool.
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }, ctx) => {
      const owner = getIdentity(ctx);
      let output: Awaited<ReturnType<typeof listNotes>>;
      try {
        output = await listNotes(owner, limit, cursor);
      } catch (error) {
        console.error("list_notes failed", error);
        // KV rejects a cursor it didn't issue or that has expired. Without a
        // cursor, the failure can only be the store itself.
        return toolError(
          cursor
            ? "That cursor is not valid or has expired. Call list_notes again without a cursor to start from the first page."
            : "The notes store could not be reached just now, so list_notes did not finish. It only reads, so it is safe to try again.",
        );
      }
      const lines = output.notes.map((n) => `- ${n.title} [${n.category}] (id ${n.id})`);
      const more = output.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "";
      const text = output.notes.length
        ? `Showing ${output.notes.length} note(s):\n${lines.join("\n")}${more}`
        : cursor
          ? "There are no more notes after this point."
          : "There are no notes yet. Use create_note to add one.";
      return {
        content: [{ type: "text", text }],
        structuredContent: output,
      };
    },
  );
}
