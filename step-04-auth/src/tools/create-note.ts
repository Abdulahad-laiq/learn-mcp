import type { McpServer, ServerNotifier } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { createNote } from "../notes-store";
import { withStorageErrors } from "./errors";
import { NoteBody, NoteCategory, NoteShape, NoteTitle } from "./schemas";

const CreateNoteInput = z.object({
  title: NoteTitle,
  body: NoteBody,
  category: NoteCategory.default("general"),
});

export function registerCreateNote(server: McpServer, notify: ServerNotifier): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, a body and a category (customer, order, supplier or general). Use this when " +
        "the user asks you to note, record or remember something. Returns the new note with its ID. " +
        "It always creates a new note and never changes an existing one.",
      inputSchema: CreateNoteInput,
      outputSchema: NoteShape,
      annotations: {
        // Adds data but never overwrites or deletes any. Not idempotent:
        // calling it twice saves two notes.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input, ctx) =>
      // create_note is not idempotent, so the hint asks the model to check
      // before retrying, rather than risk saving the same note twice.
      withStorageErrors(
        "create_note",
        "Call list_notes to check whether the note was saved before you try create_note again, so it isn't saved twice.",
        async () => {
          const note = await createNote(getIdentity(ctx), input);
          // A new note is a new note:// resource.
          notify.resourcesChanged();
          return {
            content: [{ type: "text", text: `Created note "${note.title}" with ID ${note.id}.` }],
            structuredContent: note,
          };
        },
      ),
  );
}
