import { z } from "zod";
import { NOTE_CATEGORIES } from "../notes-store";

// Shared pieces of the notes schemas, so every tool describes a note the same way.
//
// The SDK checks every input against these schemas before a handler runs, and
// turns a failure into an isError result ("Input validation error: ... <field>:
// <message>"). The custom messages below say what a valid value looks like and
// where to get one, so the model can fix its call instead of guessing.

export const NoteId = z
  .uuid({ error: "must be a note ID (a UUID). Get one from list_notes or create_note." })
  .describe(
    'The note\'s ID, as returned by list_notes or create_note, for example "3f2b9c1e-8d4a-4f6b-9e2a-1c7d5b8a9f03".',
  );

export const NoteCategory = z
  .enum(NOTE_CATEGORIES, { error: `must be one of: ${NOTE_CATEGORIES.join(", ")}.` })
  .describe("What the note is about: a customer, an order, a supplier, or general.");

export const NoteTitle = z
  .string({ error: "is required: a short title for the note." })
  .trim()
  .min(1, { error: "can't be empty. Give the note a short title." })
  .max(120, { error: "is too long. Keep the title to 120 characters or fewer." })
  .describe("A short title for the note, up to 120 characters.");

export const NoteBody = z
  .string({ error: "is required: the text of the note." })
  .trim()
  .min(1, { error: "can't be empty. Put the text of the note in body." })
  .max(5000, { error: "is too long. Keep the body to 5,000 characters or fewer, or split it into several notes." })
  .describe("The text of the note, up to 5,000 characters.");

export const NoteCreatedAt = z.string().describe("When the note was created, as an ISO 8601 timestamp in UTC.");

export const NoteSummaryShape = z.object({
  id: NoteId,
  title: NoteTitle,
  category: NoteCategory,
  createdAt: NoteCreatedAt,
});

export const NoteShape = z.object({
  id: NoteId,
  title: NoteTitle,
  body: NoteBody,
  category: NoteCategory,
  createdAt: NoteCreatedAt,
});
