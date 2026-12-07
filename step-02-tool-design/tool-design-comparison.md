# Bad tool vs. good tool: `remove` vs. `delete_note`

Both tools delete a note from Workers KV and run exactly the same storage code. The only difference is how they are described to the model. The model never sees the handler code. It chooses a tool, and fills in its arguments, only from the name, the description, the input schema and the annotations. So that's where a tool is won or lost.

- Bad version: [`src/tools/bad/remove.ts`](src/tools/bad/remove.ts) (not registered in the server)
- Good version: [`src/tools/delete-note.ts`](src/tools/delete-note.ts)

## Side by side

| | Bad: `remove` | Good: `delete_note` | Why the good one gets called correctly more often |
| --- | --- | --- | --- |
| **Name** | `remove` | `delete_note` | Verb plus object. The model matches "delete my note about Ali Traders" to it at a glance. `remove` could mean a note, a tag, a user or a file, so the model either skips it or tries it for the wrong job. |
| **Title and description** | None | "Permanently delete one note by its ID. It cannot be undone. Use this only when the user clearly asks… If you don't have the ID, call list_notes first." | The description is the only explanation the model gets. It says what the tool does, when to use it, and which tool to call first, so the model runs `list_notes` → `delete_note` instead of guessing. |
| **Input schema** | `{ x: string }`: no format, no limit, no description | `{ id: uuid }`, described as "The note's ID, as returned by list_notes or create_note" | With `x` the model has to guess, and usually passes the note's **title** ("Ali Traders"), which matches no key. The UUID format and description tell it exactly what to send and where to get it, and the SDK rejects anything else before the handler runs. |
| **Annotations** | None, so hosts must assume the worst | `destructiveHint: true`, `idempotentHint: true`, `readOnlyHint: false` | Claude asks the user before running a destructive tool, and ChatGPT treats any tool not marked read-only as a write that needs confirmation. The good tool's hints are accurate, so the user sees a clear confirmation and the model knows retrying is safe. |
| **Output** | `"ok"`, with no output schema | `{ id, title, deleted: true }` plus "Deleted note "Call Ali Traders" (ID …)." | The model can tell the user *which* note went and confirm it was the right one. After "ok" it can't. |
| **Errors** | Throws `"not found"` | Returns `isError` with "No note has the ID …. Call list_notes to see the notes that exist and their IDs." | A thrown error is a dead end, and the model often just tells the user "something went wrong". A recoverable error names the next step, so the model fixes the call itself. |

## What goes wrong with the bad tool in a real chat

User: *"Delete my note about Ali Traders."*

1. The model sees a tool called `remove` with no description. It may not connect "delete my note" to it at all, and reply that it can't delete notes.
2. If it does try it, `x` gives no hint, so it sends `{ "x": "Ali Traders" }`.
3. No note has the key `note:Ali Traders`, so the tool throws `not found`. The model can't tell whether the name was wrong, the note doesn't exist or the server is broken.
4. Nothing told the host the tool was destructive. The user may see only a generic prompt, with no sign that data is about to be permanently deleted.

With the good tool, the model calls `list_notes`, finds the ID of "Call Ali Traders", calls `delete_note` with that UUID, the host shows a delete confirmation, and the model reports exactly which note was deleted.

## The lesson

Tool names, descriptions and schemas are prompts. Every constraint you put in the schema is one less wrong call. Every "use X first" in a description saves a failed round trip. Every accurate annotation lets the host protect the user. Same code, very different results.
