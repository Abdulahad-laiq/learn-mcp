Live /mcp URL: https://learn-mcp-step-12.nafees-banquet123.workers.dev/mcp

# Step 12: Background Bulk Imports with Queues

## Summary

Stockroom's customers want to bring their order history over from spreadsheets: hundreds or thousands of rows at a time. Writing that many rows inside one tool call would be slow, could time out, and would leave a half-written import if anything failed partway. Step 12 moves the work into the background with Cloudflare Queues:

- **`bulk_import_orders`** checks the CSV, records the import, splits it into batches and puts them on a queue. It returns an import ID straight away.
- **A queue consumer** in the same Worker writes each batch, records every bad row with a reason, and never creates a duplicate order when a message is delivered twice.
- **`get_import_status`** reports progress, failures and whether the import has finished.

## Architecture

| Concern | Where it lives | Why |
| --- | --- | --- |
| Imports, failed rows and imported orders | Neon Postgres (row-level security) | Business records and the source of truth for progress |
| Batches waiting to be written | Queue `learn-mcp-step-12-order-imports` | Many independent pieces of background work |
| Messages that failed every retry | Queue `learn-mcp-step-12-order-imports-dlq` | Nothing is lost without a trace |
| Draft orders and rate limits | `UserState` Durable Object (step 11) | Unchanged |

The Worker that serves `/mcp` is both the **producer** (`bindings.queue`, named `ORDER_IMPORTS`) and the **consumer** (`triggers.queue`), so one codebase and one deploy cover the whole flow. `src/index.ts` sends batches from the main queue to `handleImportBatch` and batches from the dead-letter queue to `handleDeadLetters`.

### Queue settings

| Setting | Value | Reason |
| --- | --- | --- |
| `maxBatchSize` | 10 messages | Up to 500 rows per call, so fewer round trips to Neon |
| `maxBatchTimeout` | 5 seconds | A small import is not kept waiting for a full batch |
| `maxRetries` | 3 | Temporary problems (Neon waking up, a timeout) get more chances |
| `retryDelay` | 10 seconds | The consumer itself asks for 10, 20, then 40 seconds |
| `deadLetterQueue` | `…-order-imports-dlq` | After the last retry a message is kept, not deleted |
| `maxConcurrency` | 2 | One large import cannot use every database connection |

The step number is part of both queue names because a queue has only one consumer. If a later step copied this configuration with the same names, its Worker would take this step's messages.

## Message shape

One message per batch, validated with a Zod schema before anything in it is used:

```
{ kind: "order-import-batch", version: 1,
  tenant: { orgId, userId, requestId },
  importId, batchNo,
  orders: [{ ref, rows: [{ row, values, error? }] }] }
```

A batch holds whole orders and at most 50 rows. The tenant envelope comes from the verified sign-in token, never from the file or the model.

## Tools added

| Tool | Behaviour | Annotations |
| --- | --- | --- |
| `bulk_import_orders` | Admins and owners only, behind the step 11 write rate limit. It checks the header (required columns `order_ref, order_date, customer, product, quantity`, plus an optional `unit_price`) and the limits (200,000 characters, 2,000 rows, 50 lines per order). It records the import, sends the batches and returns the import ID. | write, non-destructive, not idempotent |
| `get_import_status` | Shows the state (queued, running, finished or refused) and the counts of rows imported, failed and waiting. Failures are summarised by kind, and only the first 20 are listed. With no ID, it lists the caller's five most recent imports. | read-only, idempotent |

## How the consumer stays correct

- **Idempotent writes.** Queues deliver at least once, so a message can arrive twice. Each imported order is stored with its import ID and order reference, which the database keeps unique, so an order already written is skipped. Each failed row is stored under its import ID and row number with `ON CONFLICT DO NOTHING`. Progress is counted from these rows rather than kept in a running total, so a repeated message cannot inflate it.
- **Whole orders.** All lines of an order are written together inside a savepoint. If one line is bad, every line of that order fails, each with its own reason.
- **Retry or not.** Temporary problems (the database or D1 unreachable, a timeout) are retried with a growing delay. Problems that cannot be fixed by retrying are acknowledged at once: bad rows, a malformed message, an import that does not belong to the company or user, and a user who may no longer import.
- **Dead-letter queue.** Its consumer marks the rows of each message it receives as failed ("could not be written after several tries; import these rows again"). It skips orders already written, so the import always finishes. On the Free plan an unread message is kept only 24 hours, so leaving messages in the dead-letter queue was not an option.

## Tenant isolation and authority at run time

- Every message carries the tenant envelope, and the consumer works through the step 7 tenant router, so row-level security applies and a dedicated company's import goes to its own database.
- Before each batch, `recheckEnvelope()` reads the user's current membership and role from D1. If the user has been removed, or demoted below admin, since starting the import, the import is marked **refused** with a clear reason. The remaining rows are recorded as failed and nothing more is written.
- The consumer also checks that the import belongs to that company and was started by that user. A forged message naming another company's import, or another user, writes nothing.
- `get_import_status` shows only the caller's own imports. Another user's import, another company's import and a made-up ID all receive the same reply, so guessing IDs reveals nothing.

## Testing

- **`test/imports.test.ts`** (18 tests):
  - the CSV reader
  - the tool annotations, and a bad header
  - a member who is not an admin is refused
  - a full import runs in the background through the real local queue
  - the same batch is delivered twice and then a third time, with no duplicate
  - a malformed message
  - an unreachable database leads to a retry with a delay
  - a forged company or user
  - a user removed mid-import, and a user demoted mid-import: 50 rows written, 10 refused, and a redelivery changes nothing
  - the dead-letter queue
- **`test/tenancy/cross-tenant.test.ts`** now also attacks both import tools with smuggled `org_id` and `user_id` arguments, polls the other company's import, and sends forged messages. Neither company's data changes.
- **Result:** the typecheck is clean, and all 18 import tests pass. The full suite ran 315 tests; its one failure was an older schema test that did not expect the new link from orders to imports, and that file passes after updating it.

## Deployment

- **Worker:** `learn-mcp-step-12`. Without a token, `/mcp` returns 401 with the OAuth discovery document.
- **Dedicated resources:**
  - D1 `learn-mcp-step-12-auth`
  - KV `learn-mcp-step-12-cache`
  - queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`
  - Neon branch `step-12` in the shared and the dedicated-tenant projects, with migration `0013_order_imports.sql`
  - Hyperdrive configs `learn-mcp-step-12` and `learn-mcp-step-12-tenant-bigretail`, with caching disabled
- **Free-plan limits:** To make room, I removed the `step-11-dev` branches, the `step-07-dev` and `step-08-dev` branches of the dedicated-tenant project, and the step 07 Hyperdrive configs. Step 12 uses one `step-12` branch for both local development and the deployed server.
- **First deploy:** A new Worker cannot have its secret set before it exists, so the first deploy supplied `BETTER_AUTH_SECRET` through a temporary secrets file (`cf deploy --secrets-file`) that was deleted straight afterwards.
- **Queue backlog** (`npx cf queues metrics get`), after both imports finished: main queue `backlog_count: 0`, dead-letter queue `backlog_count: 0`.

## Client verification

The same 12-row file (`sample-import.csv`, nine orders) was imported in each client. It includes five deliberately bad orders.

| Client | Account | Imported | Failed |
| --- | --- | --- | --- |
| Claude | bitscalebot@gmail.com | 6 rows as 4 orders: OLD-1001 to OLD-1004 became SO-2006 to SO-2009 | 6 rows |
| ChatGPT | umer.laiq123@gmail.com | 6 rows as 4 orders: OLD-1001 to OLD-1004 became SO-2006 to SO-2009 | 6 rows |

The failed rows and their reasons were identical in both clients:

| Line | Order | Reason |
| --- | --- | --- |
| 8 | OLD-1005 | Unknown customer "Karachi Mega Mart" |
| 9 | OLD-1006 | 2025-02-30 is not a real date |
| 10 | OLD-1007 | Quantity 0 |
| 11 | OLD-1008 | Unknown product "Green Tea 250g" |
| 12 | OLD-1009 | Price "abc" is not a number |
| 13 | OLD-1009 | Another line of the same order failed |

Before importing, both models read the file and predicted three of the problems: the date, the quantity and the price. The server found all six, because only the server could check the customers and products against the company's catalog, and only the server knew that an order is written whole or not at all.

**File uploads:** The CSV is passed to the tool as text in the conversation. MCP tools do not yet receive file uploads from Claude or ChatGPT, so a very large file would be better sent through a signed upload URL to storage such as R2, with the tool given only the file's key.

Screenshots: `claude.png` (Claude) and `chatgpt.png` (ChatGPT).

## Practice questions

I completed all fifteen practice questions on my own before checking them against the answer key. For each one I got wrong, I worked out why each incorrect option fails and reviewed the concept behind the question.

## Reflection

- **What I learned:** A queue lets a tool answer straight away while the real work happens in the background. Because a message can arrive twice, every write must be safe to repeat, and the background worker must check again that the user is still allowed before it writes anything.
- **What was hard and how I got past it:** The free-plan limits again. There was no room for a new Neon branch or Hyperdrive config, so I deleted old development branches and step 07's Hyperdrive by hand and used one branch for both development and the deployed server. The first deploy also failed because the secret could not be set before the Worker existed, so I deployed with a temporary secrets file.
- **What I will learn next on my own:** Cloudflare Workflows for long jobs with ordered steps and waits (step 13), and how to send large files to a server through R2 instead of pasting them into the chat.
