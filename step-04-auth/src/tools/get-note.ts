import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { getNote } from "../notes-store";
import { noteNotFound, withStorageErrors } from "./errors";
import { NoteId, NoteShape } from "./schemas";

const GetNoteInput = z.object({ id: NoteId });

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Get one note in full, including its body, by its ID. Use this when the user wants to read or quote a " +
        "specific note. If you don't have the ID, call list_notes first.",
      inputSchema: GetNoteInput,
      outputSchema: NoteShape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) =>
      withStorageErrors("get_note", "It only reads, so it is safe to try again.", async () => {
        const note = await getNote(getIdentity(ctx), id);
        if (!note) return noteNotFound(id);
        return {
          content: [
            { type: "text", text: `${note.title} [${note.category}], created ${note.createdAt}\n\n${note.body}` },
          ],
          structuredContent: note,
        };
      }),
  );
}
