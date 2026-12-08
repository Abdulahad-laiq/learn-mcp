import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { deleteNote } from "../notes-store";
import { noteNotFound, withStorageErrors } from "./errors";
import { NoteId, NoteTitle } from "./schemas";

const DeleteNoteInput = z.object({ id: NoteId });

const DeleteNoteOutput = z.object({
  id: NoteId,
  title: NoteTitle.describe("The title of the note that was deleted."),
  deleted: z.literal(true),
});

export function registerDeleteNote(server: McpServer, notify: ServerNotifier): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. It cannot be undone. Use this only when the user clearly asks to " +
        "delete or remove a specific note. If you don't have the ID, call list_notes first.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      annotations: {
        // Destroys data, so hosts should ask the user first. Idempotent:
        // deleting the same note again changes nothing more.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) =>
      withStorageErrors("delete_note", "Deleting the same note again is safe, so you can try again.", async () => {
        const note = await deleteNote(getIdentity(ctx), id);
        if (!note) return noteNotFound(id);
        // Its note:// resource is gone. Sent only after a real delete.
        notify.resourcesChanged();
        const output = { id: note.id, title: note.title, deleted: true as const };
        return {
          content: [{ type: "text", text: `Deleted note "${note.title}" (ID ${note.id}).` }],
          structuredContent: output,
        };
      }),
  );
}
