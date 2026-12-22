# Observability: where to look when something breaks

Stockroom Inventory (`learn-mcp-step-21`, and `learn-mcp-step-21-staging` before it) writes structured logs and traces to Cloudflare. This page says what it records, where to find it and how to follow one call from a user's report to its cause. The commands run from this folder; your agent runs them and you approve each one (`docs/cloudflare-cli-with-your-agent.md`).

## What the server records

**Logs and traces are on** in `cloudflare.config.ts` (`observability.logs` and `observability.traces`, both at sampling rate 1, so every request is kept). Workers Logs and traces are kept for a few days (traces for seven); lower the sampling rates if traffic grows.

**One log line per tool call** (`src/security/audit.ts`), JSON, so you can search and count by field:

| Field | Meaning |
| --- | --- |
| `audit` | `tool_call` (also `refused` for a request turned away before any tool ran, and `service_action` for background work with no person behind it) |
| `at`, `ms` | When the call started, and how long it took |
| `request_id` | One ID per request; the event lines below carry it too |
| `org_id`, `user_id`, `client_id`, `role` | Who called: opaque IDs and the role they had at that moment |
| `tool` | The tool |
| `outcome` | `ok`, `error` (a recoverable error the model saw), `confirmation_requested` or `failed` (the handler threw: a bug) |
| `error_type` | Why it wasn't `ok`, as a fixed label: `forbidden`, `rate_limited`, `storage_unavailable`, `not_found`, `confirmation_needed`, `tool_error` or `exception:<ErrorName>` |
| `trace_id` | The trace of this call, when the request was traced |

**Never logged:** arguments, results, tokens, emails, names, notes, quantities, costs, supplier terms or database error messages. A database error is logged as its code and table (`src/safe-error.ts`). To find the person behind a `user_id`, an admin looks it up in the sign-in database.

**Cloudflare's own request line.** With `invocationLogs` on, Cloudflare also logs one line per request with the method, URL and request metadata, which includes the caller's IP address and approximate location. That is personal data the server's own lines avoid. It is kept for Workers Logs' retention period and visible to anyone with access to the account's logs; turn `invocationLogs` off if a client's policy forbids it (the audit lines still record every tool call).

**Business event lines** (`src/observability/events.ts`): one line for each thing that changes stock or money, beside the audit line, so a business question is one log search.

| `event` | Fields | Written by |
| --- | --- | --- |
| `stock_movement` | `reason` (`received`, `sold`, `returned`, `adjusted`), `outcome` (`recorded`, `already_recorded`, `not_enough_stock`) | `record_stock_movement` |
| `purchase_order` | `action` (`created`, `approved`, `cancelled`), `outcome` (`changed`, `already`, `wrong_status`), `po_no` | `create_purchase_order`, `approve_purchase_order`, `cancel_purchase_order` |

Each also has `at`, `org_id`, `user_id`, `request_id` and `trace_id`. Never a SKU, a product or supplier name, a quantity, a cost or a note.

**Other lines** with an `event` field: `tenant_db` (which database a company's transaction went to), `billing_checkout` and `stripe_webhook` (step 20).

**Custom spans** (`src/observability/trace.ts`), inside Cloudflare's automatic spans for the request, fetch, KV and D1:

| Span | Around | Attributes |
| --- | --- | --- |
| `tool <name>` | every tool call (the hardening wrapper) | `tool`, `org_id`, `user_id`, `request_id` |
| `db.route_lookup` | finding which database a company uses | `org_id` |
| `db.transaction` | one tenant transaction: connect, BEGIN, set the company, the work, COMMIT | `org_id`, `request_id`, `tier`, `binding` |
| `ai.embed` | one Workers AI call for embeddings (search by meaning, adding supplier terms) | `model`, `texts` (how many) |

**Known limit.** Workers tracing is in open beta. Stockroom Inventory has no queue or Workflow, so one tool call is one trace; the audit line, the event line and the trace share `request_id` and `trace_id`.

## Where to look

| You want | Look here |
| --- | --- |
| Live log lines while you try something | `npx cf observability tail` (stop with Ctrl+C) |
| Old log lines, searched by field | `npx cf o11y telemetry query` (ask Claude for the query, for example "stock_movement lines with outcome not_enough_stock this week"), or the dashboard: **Workers & Pages → learn-mcp-step-21 → Observability** |
| One call's path through Neon and Workers AI | The trace: dashboard **Observability → Traces**, or search by `trace_id` from its log line |
| Requests, errors, CPU time and duration over time | Dashboard **Workers & Pages → learn-mcp-step-21 → Metrics** (staging: `learn-mcp-step-21-staging`) |

## What it looked like after the deploy (step 20, 2026-12-15; re-run these for step 21 after its deploy and record the result in NOTES.md)

Commands run from this folder:

- `npx cf o11y telemetry query --view events --parameters-filters '[{"key":"$workers.scriptName","operation":"eq","type":"string","value":"learn-mcp-step-20"},{"key":"audit","operation":"eq","type":"string","value":"tool_call"}]' --timeframe-from <ms> --timeframe-to <ms>` returned the audit lines, each with its `trace_id`.
- The same filter with `--view calculations`, `--parameters-calculations '[{"operator":"count","alias":"calls"},{"operator":"avg","key":"ms","keyType":"number","alias":"avg_ms"},{"operator":"p99","key":"ms","keyType":"number","alias":"p99_ms"}]'` and `--parameters-group-bys '[{"type":"string","value":"tool"},{"type":"string","value":"outcome"}]'` gave calls and latency per tool and outcome.
- `--view traces` listed the traces; filtering events on `$metadata.traceId` showed one trace's spans.
- `npx cf observability tail --worker learn-mcp-step-20` streamed requests live.

One `describe_schema` call during the eval run: trace `fc6648e3…`, 3.4 s end to end, 7 spans: `POST` → `tool describe_schema` → `db.route_lookup` (with a `d1_first` read) → `db.transaction` (with its `connect` to Hyperdrive). The audit line for the call carried the same `trace_id`.

## Following a report from a user

1. **Find the call.** Ask the user for the time and what they asked. Query the `audit` lines for that tool around that time (and the company's `org_id`, if you know it).
2. **Read the outcome.** `ok` means the server did what it said, so look at what the model did with it. `error` with an `error_type` tells you which kind: `forbidden` is a role problem, `rate_limited` a limit, `storage_unavailable` Neon or Hyperdrive, `not_found` a wrong ID. `failed` is a bug: look for the `<tool> threw:` line with the same `request_id`.
3. **Open the trace.** From `trace_id`. A slow `db.transaction` that spends its time before the first query is the connection (Hyperdrive, or a Neon compute waking up); a slow one after it is the query.
4. **Read the business line.** For a stock or order problem, search the same `request_id` for its `stock_movement` or `purchase_order` line: `not_enough_stock`, `already_recorded` (a retry) or `wrong_status` usually explains it.
5. **Check the metrics** if many users report it: a jump in errors or CPU time after a deploy points at that deploy.

## When to change what is recorded

Add a field to the log line only if it is an ID or a fixed label. Never add arguments, results or text a person typed: logs are read by more people, for longer, than the data they describe, and row-level security does not protect them.
