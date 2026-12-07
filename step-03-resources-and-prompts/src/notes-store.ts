import { env } from "cloudflare:workers";

// All note storage lives here, so the tools never touch KV directly and the
// key layout is decided in one place. From step 4 the keys gain the user's ID.
//
// Why KV and not a variable in memory: Cloudflare runs many copies (isolates)
// of this Worker in data centres around the world and may start or stop them
// at any time. A note kept in one copy's memory would be missing from the next
// request served by another copy, and lost whenever that copy is recycled.

export const NOTE_CATEGORIES = ["customer", "order", "supplier", "general"] as const;
export type NoteCategory = (typeof NOTE_CATEGORIES)[number];

export interface Note {
  id: string;
  title: string;
  body: string;
  category: NoteCategory;
  createdAt: string;
}

/** The small part of a note kept as KV metadata, so listing needs no extra reads. */
export type NoteSummary = Pick<Note, "id" | "title" | "category" | "createdAt">;

type SummaryMetadata = Omit<NoteSummary, "id">;

const PREFIX = "note:";
const keyFor = (id: string) => `${PREFIX}${id}`;

export async function createNote(input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), ...input, createdAt: new Date().toISOString() };
  const metadata: SummaryMetadata = { title: note.title, category: note.category, createdAt: note.createdAt };
  await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(keyFor(id), "json");
}

/** One page of note summaries. KV returns keys in key order, which here is ID order. */
export async function listNotes(
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const page = await env.NOTES.list<SummaryMetadata>({ prefix: PREFIX, limit, cursor });
  const notes = page.keys.flatMap((key) =>
    key.metadata ? [{ id: key.name.slice(PREFIX.length), ...key.metadata }] : [],
  );
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes a note and returns what was deleted, or null if there was no such note. */
export async function deleteNote(id: string): Promise<Note | null> {
  const note = await getNote(id);
  if (!note) return null;
  await env.NOTES.delete(keyFor(id));
  return note;
}
