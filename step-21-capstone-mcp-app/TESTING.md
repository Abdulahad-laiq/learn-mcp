# Test plan: Stockroom Inventory (step 21)

What this server needs tested, which layer tests it, and what each layer catches that the others don't. The commands run from this folder. Every risk in SECURITY.md names the test that proves it.

## The layers

| Layer | How it runs | What it catches that nothing else does |
| --- | --- | --- |
| **Type check** | `npm run typecheck` (TypeScript 7 over `src/`, `test/` and `widgets/`, with the types `cf workers types` writes from `cloudflare.config.ts`) | A binding renamed in the config but not in the code, a wrong argument shape, a missing field, before anything runs |
| **Unit tests** | `test/unit.test.ts` and the pure parts of other files (tenant names, the confirmation seal, safe error summaries, the audit line, the test embedder): one function at a time, no database | Wrong logic in pure code: the sign of a stock movement, PO number formats, the order summary text, plan limits and Stripe price keys, the screens' schemas. Milliseconds, so they run on every save |
| **Integration tests** | Vitest in the Workers runtime (`@cloudflare/vitest-plugin`) with real local D1, KV and Durable Objects, and a throwaway Neon branch per run; tools called over `/mcp` with a real OAuth token for a signed-up test user (`test/auth.ts`, `test/mcp.ts`) | The whole path a client takes: token and scope, membership re-check, Zod validation, the hardening wrapper, confirmations, row-level security in real Postgres, stock and order rules (`test/inventory-tools.test.ts`), plan meters, billing webhooks |
| **Isolation tests** | `test/tenancy/cross-tenant.test.ts` (two companies, every tool both ways), `test/rls*.test.ts`, `test/two-users.test.ts` (two users of one company) | Leaks: another company's stock, suppliers, terms, orders, keys or Durable Objects; a staff member doing a manager's job. A leak fails the step outright, so this suite runs in CI on every push |
| **Architecture check** | `scripts/check-architecture.sh` and `test/architecture.test.ts` | A change that crosses a boundary in `ARCHITECTURE.md` (a tool importing `pg`, a tenant read outside `src/tenant/`, a widget writing raw HTML) even when every test still passes |
| **Eval set** | `evals/prompts.json` (25 prompts); `npm run evals` through the Claude API, and the manual pass in `evals/manual-pass.md` | Behaviour, not code: the model choosing the wrong tool, wrong arguments or the wrong screen. `test/evals.test.ts` checks in CI, with no API key, that every eval names a real tool, real arguments and the tool's real screen |
| **Manual pass** | claude.ai, Claude Desktop and ChatGPT, against staging | What only a real client shows: screens rendering, confirmation dialogs, which tools a client loads |
| **Observability** | Workers Logs, traces, metrics (`OBSERVABILITY.md`) | Nothing is predicted: it shows what really happened to a call that went wrong in production |

## What is tested where

| Part of the server | Tests |
| --- | --- |
| Inventory tools (stock, movements, products, suppliers, purchase orders, reorder form, KPIs) | `inventory-tools`, `schema`, `rls-gaps`, `cross-tenant`, `unit` |
| Supplier terms and search by meaning | `search-tools`, `retrieval-eval` (question set in CI), `embeddings`, `policy-schema` |
| Company tools (members, settings, companies) | `company-tools`, `two-users`, `tenant` |
| The 5 screens (`ui://stockroom/...`) and their descriptions | `evals`, `cross-tenant` (resources and URIs), `architecture` (no raw HTML) |
| Plans, meters and billing | `plan-limits`, `billing`, `unit` |
| Sign-in, scopes, CIMD, token checks | `auth`, `cimd-fetch`, `security`, `hardening` |
| Confirmations, injection, input limits, rate limits, audit | `hardening` |
| Tenancy, RLS, routing and the connector role | `tenant*`, `rls*`, `db`, `app-role`, `cross-tenant` |
| Structured logs, event lines and spans | `observability` |

## Gaps found while testing, and what was added

1. **Inventory rules had no direct tests.** Idempotent movements, the sign of a sale, the below-zero refusal, PO numbering, approving twice and approving a cancelled order were only covered indirectly. `test/inventory-tools.test.ts` (13 tests) adds them, and the sign rule moved to a pure function (`src/inventory/movement.ts`) with unit tests.
2. **Approving twice was an error.** A retried approval now changes nothing and says "Already approved", so a client retry is safe (SECURITY.md R12).
3. **No unit layer of its own.** `test/unit.test.ts` (12 tests) covers the pure rules in milliseconds.
4. **Business events weren't logged.** The audit line says a tool ran; the new `stock_movement` and `purchase_order` lines say what it did, with IDs and labels only (`test/observability.test.ts`).
5. **The widget escaping rule wasn't checked.** `test/architecture.test.ts` now fails if a widget writes raw HTML.

## What no layer here catches

Load and cost under many users, a client changing how it renders widgets, and a model update changing tool choice between eval runs. Run the evals again after a model or description change, and read the metrics after a release.

## The release pipeline

`.github/workflows/step-21.yml` runs these layers in order, and a release goes no further than the first one that fails:

| When | Job | What it proves |
| --- | --- | --- |
| Every push and pull request | `check` | Type check, architecture check, secret check, the full test suite. On main, skipped tests fail the run |
| A push or merge to main | `build` | `cf build` once for staging and once for production, from the same commit |
| | `deploy-staging` | That staging build goes live on `learn-mcp-step-21-staging` with `cf deploy --prebuilt` |
| | `evals` | The 25-prompt eval script against staging with Claude Haiku 5.5, then `npm run evals:gate` |
| | `deploy-production` | Waits for your approval, then deploys the production build made in the same run to `learn-mcp-step-21` |

**The eval gate.** `evals/baseline.json` holds the floor. It is **not recorded yet** (every "right" is 0): after the first staging run, review it and copy its counts in. Raise the baseline after a better run is reviewed; never lower it to let a release through.

**Not in CI:** database migrations (apply them to `step-21-staging`, then `step-21`, by hand before merging), Worker secrets (set once per Worker from your own terminal), screens and confirmations as a real client shows them (the manual pass).
