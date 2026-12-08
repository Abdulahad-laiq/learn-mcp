import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { getIdentity } from "../auth/identity";
import { getNote, listNotes, type Note } from "../notes-store";
import { NoteId } from "../tools/schemas";

// Each note is also published as a resource at note://{id}. A resource is
// read, not called: the host app (or the user, through its UI) decides which
// notes to attach to the conversation, whereas the model decides when to call
// the notes tools. Both read the same KV store through notes-store.ts.

// resources/list returns one flat list (the SDK does not page a template's
// list callback), so it is capped. The list_notes tool still pages through
// every note.
const MAX_LISTED_NOTES = 100;

const MIME_TYPE = "text/markdown";

/** The note's URI. Kept here so every note:// URI is built the same way. */
export const noteUri = (id: string) => `note://${id}`;

/** The note as one markdown document: what a host attaches to the chat. */
function noteAsMarkdown(note: Note): string {
  return `# ${note.title}\n\nCategory: ${note.category}\nCreated: ${note.createdAt}\nID: ${note.id}\n\n${note.body}\n`;
}

export function registerNoteResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // Called for resources/list: one entry per note, built from the KV
      // metadata alone, so no note body is read just to list them.
      // Only the caller's own notes: the owner comes from the verified token.
      list: async (ctx) => {
        const { notes } = await listNotes(getIdentity(ctx), MAX_LISTED_NOTES);
        return {
          resources: notes.map((n) => ({
            uri: noteUri(n.id),
            name: n.title,
            title: n.title,
            description: `A ${n.category} note, created ${n.createdAt}.`,
            mimeType: MIME_TYPE,
          })),
        };
      },
    }),
    {
      title: "Note",
      description:
        "One saved note (title, category, creation time and text) as markdown. Attach it to give the conversation " +
        "the note's full text. The ID is the one list_notes and create_note return.",
      mimeType: MIME_TYPE,
    },
    async (uri, { id }, ctx) => {
      // The template matches any text after note://, so check it is a real
      // note ID before touching the store. A bad or unknown ID is "not found"
      // (JSON-RPC -32602), never an empty contents list, as the spec requires.
      const parsed = NoteId.safeParse(Array.isArray(id) ? id[0] : id);
      const note = parsed.success ? await getNote(getIdentity(ctx), parsed.data) : null;
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note exists at ${uri.href}. It may have been deleted. Call resources/list or list_notes to see the notes.`,
        );
      }
      return {
        contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: noteAsMarkdown(note) }],
      };
    },
  );
}
