Live /mcp URL: https://learn-mcp-step-17.dev-abdulahad123.workers.dev/mcp

# Step 17: Testing and observability

## Summary

Stockroom wants to know the sales assistant still works after every change, and to find out quickly why when it doesn't. Step 17 adds the four things that answer that:

- **A test plan and the missing tests.** [TESTING.md](TESTING.md) maps every layer (type check, unit, Workers-runtime integration, MCP, isolation, architecture, evals, manual pass, observability) to where it is tested, and lists what no layer catches. New tests: two users in ONE company over MCP (`test/two-users.test.ts`), the log line (`test/observability.test.ts`) and the eval set (`test/evals.test.ts`).
- **Evals.** 30 realistic prompts from managers and staff in `evals/prompts.json`, each with the expected tool, key arguments and widget. `npm run evals` runs them through the Claude API: a choice-only pass on all 30, then a read-only run through the Claude API's MCP connector. `npm run eval:token` gets the read-only token it needs, with no token copied by hand.
- **Logs and traces.** One structured JSON line per tool call, now with an `error_type` and a `trace_id`; Workers logs and traces turned on; custom spans around the database, queues and the Workflow. [OBSERVABILITY.md](OBSERVABILITY.md) says where to look and how to follow a user's report to its cause.
- **Architecture as the control.** [ARCHITECTURE.md](ARCHITECTURE.md) has 7 rules written from today's code, which I approved, and `scripts/check-architecture.sh` fails the build when a change crosses one. CI (`.github/workflows/step-17.yml`) runs the type check, the architecture check and the tests.

## What changed in the code

| Concern | Where |
| --- | --- |
| Span helper (no-op where tracing is absent), trace ID for the log line | `src/observability/trace.ts` |
| `error_type` and `trace_id` on the audit line; `errorTypeOf()` | `src/security/audit.ts` |
| A span around every tool call | `src/security/harden.ts` |
| Spans: `db.route_lookup`, `db.transaction` | `src/db.ts` |
| Spans: `queue.send`, `queue.consume` | `src/events/publisher.ts`, `src/imports/producer.ts`, `src/imports/consumer.ts` |
| Spans: `workflow.create`, `.status`, `.send_event`, `.terminate` | `src/reports/runs.ts` |
| Logs and traces on, sampling 1 | `cloudflare.config.ts` (`observability`) |
| Eval set, scoring, runner, token helper | `evals/prompts.json`, `evals/score.ts`, `scripts/evals.ts`, `scripts/eval-token.ts` |
| Architecture rules and check | `ARCHITECTURE.md`, `scripts/check-architecture.sh` |
| CI | `.github/workflows/step-17.yml` (repo root) |

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass |
| New test files (`two-users`, `observability`, `evals`) | 11 of 11 pass |
| `npm test`, full suite on a throwaway Neon branch | 423 of 425 pass. Both failures were timeouts, not wrong results: the RLS data matrix (several Neon round trips per table, 35 to 60 s against a 60 s limit) and the first two-users test (over 90 s with four files sharing one branch, about 4 s alone). I raised those timeouts; both files then passed 15 of 15 |
| `npm run check:architecture` | pass, all 7 rules |
| Live `GET /mcp` without a token | `401`, with the stockroom scopes in `WWW-Authenticate` |

**The architecture check catches a crossed boundary.** I added `import { Client } from "pg";` to `src/tools/list-orders.ts` on purpose, ran the check, then undid the edit (the check passes again):

```text
FAIL  1. only src/db.ts imports pg as a value
      src/tools/list-orders.ts:1:import { Client } from "pg"; // DELIBERATE VIOLATION for the architecture check test
ok    1. only src/db.ts opens a connection
ok    1. only src/db.ts calls set_config
FAIL  2. tools and widgets never import pg
      src/tools/list-orders.ts:1:import { Client } from "pg"; // DELIBERATE VIOLATION for the architecture check test
ok    2. tools import only forTenant from src/db.ts
ok    3. only src/index.ts calls resolveTenant
ok    4. org: keys and names are built only in src/tenant/names.ts
ok    4. only src/state/index.ts picks a Durable Object
ok    5. no tool input has an orgId, org_id, userId or user_id field
ok    6. BETTER_AUTH_SECRET is read only in src/auth
ok    6. CONFIRMATION_SECRET is read only in src/security/confirm.ts
ok    7. widgets import nothing from tools, db or tenant

Architecture check FAILED: 2 rule(s) broken. See ARCHITECTURE.md for each rule and why it exists.
```

**CI.** The workflow needs a `NEON_API_KEY` secret and `NEON_PROJECT_ID` / `NEON_ORG_ID` variables in the fork's Actions settings. Without the key it skips the tests with a visible warning; the type and architecture checks still run.

## Evals

Automated run on 2026-12-15 with `npm run evals`, Claude Opus 5.5, against the live server ([evals/results.md](evals/results.md)):

| Part | Result |
| --- | --- |
| Choice only, 30 prompts | 28 of 30 chose a right tool (26 the expected one, 2 an overlapping one); the expected widget in 5 of the 7 prompts that need one |
| MCP connector, 6 read-only prompts | 6 of 6 called the expected tool with no error |
| Cost | 517,000 input and 5,842 output tokens, about $2.18 of prepaid API credit |

- The two misses (E17 "submit it", E26 "change our currency") read the current state first (`view_draft`, `get_company_settings`). Only the first tool is scored, so they count as misses.
- E02 and E05 used `answer_business_question` instead of `get_sales_summary`, so no chart: the overlap in proposal 1 of [evals/tool-review.md](evals/tool-review.md).

**After the tool review.** I chose proposals 1, 2, 3 and 5 (description changes only), redeployed and reran on Claude Haiku 5.5 to save credit:

| | Opus 5.5, before | Haiku 5.5, after |
| --- | --- | --- |
| Right tool, 30 prompts | 28 (26 expected) | 27 (27 expected) |
| Right widget, 7 prompts | 5 | 7 |
| Connector, 6 prompts | 6 | 6 |
| Cost | $2.18 | $0.06 |

The chart now shows for top customers and best products, and "change our currency" goes straight to `update_company_settings`. Two new misses (E19 import with no tool call, E23 checking the report before approving) are on tools I didn't change, so I put them down to the cheaper model, to recheck on Opus.
- The eval token asks only for `stockroom:read`, and the connector run allows only read-only tools, so the run can't change data.
- The widget checks in each client are in [evals/manual-pass.md](evals/manual-pass.md).

## Deployment

- **Worker:** `learn-mcp-step-17`, deployed 2026-12-15 on the second free Cloudflare account (as step 16). The first deploy of a new Worker took its two secrets from a one-time file made from `.dev.vars`, deleted right after.
- **Own resources:** D1 `learn-mcp-step-17-auth`, KV `learn-mcp-step-17-cache`, queues `learn-mcp-step-17-order-imports`, `-order-imports-dlq` and `-events`, Workflow `learn-mcp-step-17-sales-report`, and Hyperdrive configs for the shared and BigRetail databases with caching off.
- **Neon:** branch `step-17` from `step-16` in the shared project and in the BigRetail project; no new migrations. Both test companies were seeded with the demo sales (475 order lines each).

## Observability after the deploy

- **Logs:** `npx cf o11y telemetry query --view events` filtered on `audit = tool_call` returned one line per tool call, with `trace_id`.
- **Metrics:** the same filter with `--view calculations`, grouped by tool and outcome: every call `ok`; for example `get_company_settings` 2 calls, average 1,090 ms; `describe_schema` 2,220 ms; `list_company_members` 238 ms.
- **A trace:** one `describe_schema` call, 3.4 s, 7 spans: `POST` → `tool describe_schema` → `db.route_lookup` (a D1 read) → `db.transaction` (its `connect` to Hyperdrive). Its audit line carried the same trace ID.
- **Live:** `npx cf observability tail --worker learn-mcp-step-17` streamed requests as they came in.
- Cloudflare's own per-request line records the caller's IP address and city; OBSERVABILITY.md says so and how to turn it off.

## Client verification

The 7 widget prompts from [evals/manual-pass.md](evals/manual-pass.md), checked against the server's audit log (which tool each account called) and the screenshots.

| Prompt | Expected | Claude | ChatGPT |
| --- | --- | --- | --- |
| E01 "How did we do each month this year?" | `get_sales_summary`, sales chart | pass, chart seen | fail: called `answer_business_question`, so no widget; ChatGPT drew its own chart |
| E02 "Who are our five biggest customers by revenue?" | `get_sales_summary`, sales chart | pass (tool) | fail: called `answer_business_question`, no widget |
| E03 "Show me the orders from Al-Madina Traders." | `list_orders`, orders table | pass (tool) | pass (tool) |
| E04 "List our 10 most recent orders." | `list_orders`, orders table | pass (tool) | pass (tool) |
| E05 "Which products sold best since 1 January 2026?" | `get_sales_summary`, sales chart | pass (tool) | fail: called `answer_business_question`, no widget |
| E14 "Open the order form…" | `open_order_form`, order form | pass (tool); the form was submitted, so a real order was created | pass (tool); the form was submitted here too, so a real order was created |
| E22 "How far along are my sales reports?" | `get_report_status`, report status | pass (tool) | pass (tool) |

"pass (tool)" means the right tool was called; only E01's widget is confirmed by a screenshot. ChatGPT called the right tool for orders, the order form and report status (4 of 7), but for monthly revenue, top customers and best products (E01, E02, E05) it chose `answer_business_question`, which has no widget, even after the description change. It answered from real data each time. The fix would be to take those three questions out of `answer_business_question` (proposal 1 in full); see `evals/manual-pass.md`.

Screenshots in this folder: `claude.png` (E01 with the sales chart), `chatgpt.png` (E01 in ChatGPT), `ci.png` (CI passing), `evals.png` (eval results), `trace.png` (the trace of ChatGPT's `answer_business_question` call: route lookup 615 ms, the tool's transaction 159 ms).

## For later

- The consent page still says "your Stockroom notes" (from step 4); it is sales data now.
- Tool overlap 4 (`search_sales_policy` vs `get_company_playbook`) waits for the manual pass; rerun E19 and E23 on Opus.

## Practice questions

I answered all 15 practice questions, then checked the key and studied the concept behind each one I got wrong.

## Reflection

- **What I learned:** A test and an eval check different things. A test proves my code gives the same right answer every time; an eval measures how often the model picks the right tool, arguments and widget from my descriptions, so it is a score, not a pass. The two eval misses were the model reading the current state before acting, and the two "alternatives" showed that two of my tools overlap, so the descriptions matter as much as the code. A log line is only useful if it can be joined to the rest: the `trace_id` in each audit line leads straight to the trace, and the trace showed where the time went (the database connection, not the tool). When agents write most of the code, the architecture check is what keeps the shape of the server: one deliberate `pg` import in a tool failed it at once.
- **What was hard and how I got past it:** Paying for evals. My claude.ai plan and its usage credits don't include API credits, so I added $5 of prepaid API credit on the Claude Console, turned auto-reload off and named the key for this step. The run cost $2.18, more than expected, because every request carries all 32 tool definitions; I learned to estimate tokens before running and to read the bill after. Cloudflare refused to deploy the new Worker without its secrets, so I deployed with a one-time secrets file made from `.dev.vars` in my own terminal, which kept the values out of the chat. Two tests failed in the full run but passed alone: they were Neon timeouts, not bugs, so I gave them more time instead of changing the code.
- **What I will learn next on my own:** Deploying to production and testing across clients (step 18), and making the evals cheaper with prompt caching of the tool list, so I can rerun them after every description change.
