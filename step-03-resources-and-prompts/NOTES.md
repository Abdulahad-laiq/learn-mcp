# Step 03: Resources and Prompts notes

**Live MCP URL:** https://learn-mcp-step-03.nafees-banquet123.workers.dev/mcp

The step 02 notes server (Worker `learn-mcp-step-03`, KV namespace `learn-mcp-step-03-notes` bound as `NOTES`), now also publishing each note as a resource at `note://{id}` and offering one prompt, `summarize_notes`, with an optional `tag` (a note category: customer, order, supplier or general).

## Why MCP prompts are rarely used today, and how a skill over MCP differs

MCP prompts get little attention today because a user has to pick one by hand. Modern agents work on their own, so servers put their effort into tools, which the model can call without waiting for the user.

A skill is different. MCP is the connectivity layer that gives the AI access to external APIs, databases and tools, while a skill (a `SKILL.md` folder) is the procedural layer that teaches the AI standard operating procedures and domain expertise.

## Tool, resource or prompt?

The rule I used: the **model** picks tools, the **app or user** picks resources to attach, and the **user** picks prompts. Anything with a side effect must be a tool.

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model needs it on its own, mid-task, to find note IDs before `get_note` or `delete_note`, and it chooses the parameters (`limit`, `cursor`). It also pages, which `resources/list` doesn't do here. |
| `get_note` | Tool | Lets the model read a note whenever it decides it needs one. This overlaps with `note://{id}`, but it's the only way to read a note in clients that don't let the user attach resources (ChatGPT today). |
| `create_note` | Tool | It writes data. Side effects are only allowed in tools, and the model decides when the user's words mean "save this". |
| `delete_note` | Tool | It destroys data, so it's a tool with `destructiveHint: true`, letting the client ask the user first. It could never be a resource (read-only) or a prompt (no side effects). |
| `note://{id}` | Resource (template) | A note is read-only data with a stable address. The user chooses which notes to attach as context ("use these two customer notes"), rather than leaving it to the model. `resources/list` shows the attachable notes. |
| `summarize_notes` | Prompt | A task the user starts on purpose ("weekly summary"), picked from a menu with an optional category. It only builds a message; the model then does the work with the tools and resources. |
| Resource list-changed notification | Neither | It's a notification, not a primitive. It tells subscribed clients to re-fetch `resources/list` after `create_note` or `delete_note`. |

### What I'd move or change

1. **Keep `get_note` and `note://{id}` both.** They read the same data for two different controllers (model and user). Removing the tool would break ChatGPT and any client without resource support. Removing the resource would take away the user's choice.
2. **Link tools to resources.** `create_note` and `get_note` could also return a `resource_link` to `note://{id}`, so a client can offer "attach this note" straight from the tool result. A small change for later.
3. **`summarize_notes` should become a skill in step 10.** Then the model can load the weekly-summary procedure whenever a manager asks for one, instead of the user having to find the prompt in a menu, and it works in clients that don't show prompts.
4. **Nothing should move into a prompt.** Every other feature is either something the model decides (tools) or data the user attaches (resources).

## Practice questions

I answered all ten practice questions and understood the concepts behind them.

## Reflection

- **What I learned:** the role of tools, prompts and resources as context, and what each one implies in MCP.
- **What was hard and how I got past it:** understanding these three in the context of MCP. I worked through my questions with Claude until they were clear.
- **What I will learn next on my own:** explore more of MCP.
