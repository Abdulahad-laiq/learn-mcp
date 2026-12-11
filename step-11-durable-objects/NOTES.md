Live /mcp URL: https://learn-mcp-step-11.nafees-banquet123.workers.dev/mcp

# Step 11: Per-User State with Durable Objects

## Summary

Step 10 gave the model a procedure (a skill). Step 11 gives the server a memory for each user. The MCP server remains stateless: every request builds a fresh server and keeps nothing between calls. State that must persist between messages, but is not yet a business record, now lives in a Cloudflare Durable Object, with exactly one object per user per company. That object holds:

- **A draft order** that a sales rep builds over several messages, or even across conversations, and submits when ready.
- **An exact per-user rate limit** of 20 write-tool calls per minute, as Stockroom requested after one customer's script hammered the write tools.

## Architecture

| Concern | Where it lives | Why |
| --- | --- | --- |
| Finished orders and all business records | Neon Postgres (row-level security) | The source of truth |
| Draft order, submit lock, rate-limit counter | `UserState` Durable Object, one per user per company | Small per-user state that must be strongly consistent |
| Company settings cache | Workers KV | Read-mostly data that may be briefly stale |
| Sign-in data | D1 | Authentication only |

- **Class:** `src/state/user-state.ts`, exported from `src/index.ts`. It uses SQLite storage through the synchronous key-value API, so each method reads and writes without yielding and runs as one atomic step.
- **Declaration:** `cloudflare.config.ts` declares `exports: { UserState: exports.durableObject({ storage: "sqlite" }) }`, which replaces Wrangler's `migrations` list. No `env` binding is needed: with the `cf` CLI, a Worker reaches its own classes through `ctx.exports`, as Cloudflare's configuration documentation recommends.
- **Access:** `src/state/index.ts` is the only module that picks an object: `userState(caller)` returns `exports.UserState.getByName(tenantObjectName(caller))`.
- **Comparison with `McpAgent`:** The deprecated `McpAgent` pattern created one Durable Object per MCP session and ran the server inside it. Its state was tied to a connection, was lost on reconnect, and depended on protocol sessions, which the 2026-07-28 specification removed. Keying the object by company and user means a draft survives a new chat, the rate limit cannot be avoided by reconnecting, and the handler stays a plain stateless function.

## Tools added

| Tool | Behaviour | Annotations |
| --- | --- | --- |
| `add_to_draft` | Sets the customer and/or line quantities. A quantity replaces the previous one, and 0 removes the line. Names are validated against the company's catalog in Neon, with close matches suggested. | write, non-destructive, idempotent |
| `view_draft` | Returns the draft priced at current catalog prices, and its expiry time | read-only |
| `clear_draft` | Discards the draft | destructive, idempotent |
| `submit_draft` | Locks the draft, creates the order with the existing `createOrder` logic in a single Neon transaction, and clears the draft only after the order is saved. On failure the draft is kept unchanged. A repeated submit is refused and names the order already created. | write, non-destructive, not idempotent |

## Rate limiting

- A sliding window of **20 write-tool calls per user per 60 seconds**, kept in `UserState`.
- All nine write tools call `checkWriteLimit` (`src/tools/rate-limit.ts`) first, before role checks or database access. An architecture test fails the build if any write tool omits it.
- When the limit is reached, the tool returns a recoverable error that says when to retry: *"Rate limit reached (429): you can make at most 20 changes per 60 seconds, and you have used them all. … Try again in N seconds (after HH:MM:SS UTC). Read-only tools such as view_draft and list_orders still work meanwhile."*
- The design fails closed: if the limit cannot be checked, the write does not run.

## Draft expiry (alarm)

Every change to the draft sets the object's alarm to 24 hours later. When the alarm fires, a draft still untouched is deleted. An idle object is evicted from memory and costs nothing; its storage persists, and the alarm wakes it when due.

## Tenant isolation

- The object name is `org:<orgId>:user:<userId>`. It is built only from the verified token and the per-request membership check, and never from tool input. `tenantObjectName` rejects `:` in either ID, so a crafted ID cannot forge another object's name.
- No tool accepts a company or user ID.
- `test/user-state.test.ts` shows that the same user ID in two companies resolves to two separate objects, with separate drafts and separate rate limits.
- `test/tenancy/cross-tenant.test.ts` attacks all four draft tools with smuggled `org_id` and `user_id` arguments, and confirms in both directions that one company's draft is invisible to the other.

## Testing

- **Unit tests (`test/user-state.test.ts`):**
  - 30 truly simultaneous `takeWriteSlot()` calls let exactly 20 through.
  - The window slides.
  - The submit lock and abort behave correctly.
  - The alarm clears a draft older than 24 hours and keeps a newer one.
- **Integration tests through `/mcp` (`test/draft-tools.test.ts`):**
  - A draft is built across calls and submitted, and a second submit is refused.
  - Unknown products are refused with suggestions.
  - Drafts are kept per user.
  - 25 simultaneous `clear_draft` calls allow exactly 20, after which `create_order` is also refused while `view_draft` still works.
- **Result:** `npm test` passes all 295 tests in 26 files, and the typecheck is clean.

## Deployment

- **Worker:** `learn-mcp-step-11`. Without a token, `/mcp` returns 401 with the OAuth discovery document.
- **Durable Object namespace** (`npx cf durable-objects namespaces list`): `learn-mcp-step-11_UserState`, class `UserState`, `use_sqlite: true`.
- **Dedicated resources:**
  - D1 `learn-mcp-step-11-auth`
  - KV `learn-mcp-step-11-cache`
  - Neon branches `step-11` and `step-11-dev` in both the shared and the dedicated-tenant projects
  - Hyperdrive configs `learn-mcp-step-11` and `learn-mcp-step-11-tenant-bigretail`, with caching disabled
- **Free-plan limits:** To stay within them, I removed the `step-09-dev` and `step-10-dev` Neon branches (local development copies only) and the step 06 Hyperdrive config.

## Client verification

| Client | Account | Draft built and submitted | Repeat submit | Rate limit |
| --- | --- | --- | --- | --- |
| Claude | bitscalebot@gmail.com | **SO-2009**, Gulberg Superstore: Basmati Rice 5kg × 4, Cooking Oil 5L × 3, total 17,850 | Refused; no duplicate | 30 calls: 20 succeeded, 10 refused with the 429 message |
| ChatGPT | umer.laiq123@gmail.com | **SO-2008**, Gulberg Superstore: Basmati Rice 5kg × 4, Cooking Oil 5L × 3, total 17,850 | Refused; no duplicate | 30 calls: 1 succeeded, 29 refused, because earlier calls in the same minute had already used most of the window |

Both clients built the draft over several messages (start with one product, add another, change a quantity), and each step returned the updated draft with an estimated total. Each company keeps its own order numbering, so the two companies' orders do not interfere.

When asked for a product spelled exactly as "Zebra Juice", the server refused it with a list of real products and left the draft unchanged.

Screenshots: `claude.png` and `claude-2.png` (Claude), and `chatgpt.png` and `chatgpt-2.png` (ChatGPT).

## Practice questions

I completed all fifteen practice questions on my own before checking them against the answer key. For each one I got wrong, I worked out why each incorrect option fails and reviewed the concept behind the question.

## Reflection

- **What I learned:** A Durable Object gives each user a private, strongly consistent place to keep state, while the MCP handler itself stays stateless. Every request for a user reaches the same object, which handles one call at a time, so counts and drafts are always exact. The object's name must come from the verified company and user, never from model input.
- **What was hard and how I got past it:** The free-plan limits on Neon branches and Hyperdrive configs. Before step 11 could have its own resources, I had to decide which old development branches and which earlier step's configuration to remove. Demonstrating the rate limit was also tricky, because the clients make "parallel" calls one after another. Asking for more calls than the limit within one minute made the refusal appear reliably.
- **What I will learn next on my own:** How Durable Objects behave under heavy load and how alarm retries work, followed by Cloudflare Queues for background processing in step 12.
