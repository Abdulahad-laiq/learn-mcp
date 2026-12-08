import { env } from "cloudflare:workers";

// All note storage lives here, so the tools never touch KV directly and the
// key layout is decided in one place.
//
// From step 4 every key starts with the company and the user:
//   org:<orgId>:user:<userId>:note:<noteId>
// The owner always comes from the verified token (see auth/identity.ts), never
// from tool input, and every read, list and delete stays inside the caller's
// own prefix. Another user's note is simply not reachable, even with its ID.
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

/** Whose notes: the company and user from the verified token. */
export interface NoteOwner {
  orgId: string;
  userId: string;
}

/** The KV prefix that holds exactly one user's notes in one company. */
const prefixFor = (owner: NoteOwner) => `org:${owner.orgId}:user:${owner.userId}:note:`;
const keyFor = (owner: NoteOwner, id: string) => `${prefixFor(owner)}${id}`;

export async function createNote(owner: NoteOwner, input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), ...input, createdAt: new Date().toISOString() };
  const metadata: SummaryMetadata = { title: note.title, category: note.category, createdAt: note.createdAt };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(keyFor(owner, id), "json");
}

/** One page of note summaries. KV returns keys in key order, which here is ID order. */
export async function listNotes(
  owner: NoteOwner,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const prefix = prefixFor(owner);
  const page = await env.NOTES.list<SummaryMetadata>({ prefix, limit, cursor });
  const notes = page.keys.flatMap((key) =>
    key.metadata ? [{ id: key.name.slice(prefix.length), ...key.metadata }] : [],
  );
  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/** Deletes a note and returns what was deleted, or null if there was no such note. */
export async function deleteNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const note = await getNote(owner, id);
  if (!note) return null;
  await env.NOTES.delete(keyFor(owner, id));
  return note;
}
