# Step 02: Tool Design notes

**Live MCP URL:** https://learn-mcp-step-02.nafees-banquet123.workers.dev/mcp

A notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) stored in Workers KV (namespace `learn-mcp-step-02-notes`, bound as `NOTES`). The bad-vs-good comparison is in [tool-design-comparison.md](tool-design-comparison.md).

## Tool selection tests

I tried five prompts in Claude and in ChatGPT, without naming any tool. No descriptions needed changing.

| # | Prompt | Claude | ChatGPT |
| --- | --- | --- | --- |
| 1 | "Jot this down: Ali Traders wants 40 cartons of green tea by Friday and will pay on delivery." | `create_note` (order) | `create_note` |
| 2 | "Also make a note that our supplier Hamid Packaging is raising box prices by 8% next month." | `create_note` (supplier) | `create_note` |
| 3 | "What have I got saved so far?" | ? (fill in) | `list_notes` |
| 4 | "Remind me exactly what Ali Traders asked for." | `get_note` | ? (fill in) |
| 5 | "The Hamid Packaging one is out of date, get rid of it." | `delete_note` | `delete_note` |

Screenshots: [claude.png](claude.png) (prompts 4 and 5) and [chatgpt.png](chatgpt.png) (the notes list and prompt 5), with prompts 1 and 2 in [claude_1.png](claude_1.png) and [chatgpt_1.png](chatgpt_1.png).

Things I spotted:
- Claude and ChatGPT share one notes store, so ChatGPT's list also showed the notes made in Claude, including duplicate Ali Traders notes. Notes become per-user in step 4.
- `create_note` isn't idempotent: running the same prompt again saved a second copy instead of updating the first.
- Claude wrote "cash on delivery" into the note although I only said "pay on delivery", then flagged it itself when reading it back. The model can add words the user didn't say.

## What I noticed comparing the bad and good tool

Both tools run the same delete code, but the model only sees the name, description, schema and annotations. With the bad `remove` tool it can't tell it deletes notes or that `x` should be a note ID, so it would likely pass the note's title and get a dead-end "not found" error. With `delete_note` it looked up the ID with `list_notes` first, the client asked before deleting, and the reply named the note that was removed, as my tests showed.

## Practice questions

I answered all ten practice questions on my own, then reviewed the concepts behind the ones I got wrong.

## Reflection

- **What I learned:** how to build MCP tools, and that a tool gets picked correctly mainly because of a clear name and description.
- **What was hard and how I got past it:** I got some practice questions wrong, so I went back over those concepts until I understood where I had gone wrong.
- **What I will learn next on my own:** I'll explore the MCP Inspector in more depth.
