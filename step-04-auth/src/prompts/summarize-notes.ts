import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NOTE_CATEGORIES } from "../notes-store";

// A prompt is a message template the USER picks (often from a slash or "+"
// menu). It only builds messages: it reads nothing and changes nothing. The
// work happens afterwards, when the model follows the message and calls the
// notes tools or reads the note:// resources the user attached.
//
// Prompt arguments are always strings on the wire. "tag" is a note category,
// because that is the label notes carry; the enum makes the SDK reject any
// other value with a clear -32602 error before this code runs.
const SummarizeNotesArgs = z.object({
  tag: z
    .enum(NOTE_CATEGORIES, { error: `must be one of: ${NOTE_CATEGORIES.join(", ")}. Leave it out to summarise every note.` })
    .optional()
    .describe(`Only summarise notes with this category: ${NOTE_CATEGORIES.join(", ")}. Leave it out for all notes.`),
});

/** The instruction the model receives. Kept separate so the test can check its wording. */
export function summarizeNotesText(tag?: string): string {
  const scope = tag ? `my ${tag} notes (category "${tag}")` : "all my notes";
  const filter = tag
    ? `list_notes has no category filter, so keep only the notes whose category is "${tag}". `
    : "";
  return [
    `Summarise ${scope}, focusing on the last 7 days. This is for a weekly review at Stockroom.`,
    "",
    "How to gather them:",
    `1. If I attached any note:// resources, use those first. Otherwise call list_notes, following nextCursor until it is null, to find the notes. ${filter}`,
    "2. For each note you need in full, read its note://{id} resource or call get_note with its ID. Do not guess a note's text from its title.",
    "",
    "Then write the summary:",
    "- Group the points by customer, order and supplier, and put anything else under General.",
    "- Start with anything that needs action this week (follow-ups, deliveries, price changes).",
    '- Name the note each point comes from by its title, for example (from "Call Ali Traders").',
    "- If there are no matching notes, say so plainly instead of inventing any.",
    "- Do not create, change or delete notes while summarising.",
  ].join("\n");
}

export function registerSummarizeNotes(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarise my notes",
      description:
        "A weekly summary of your saved notes, grouped by customer, order and supplier, with the action items first. " +
        "Optionally limit it to one category.",
      argsSchema: SummarizeNotesArgs,
    },
    ({ tag }) => ({
      description: tag ? `Summary of the ${tag} notes` : "Summary of all notes",
      messages: [{ role: "user", content: { type: "text", text: summarizeNotesText(tag) } }],
    }),
  );
}
