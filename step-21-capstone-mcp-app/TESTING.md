# Test plan: the Stockroom sales server (step 17)

What this server needs tested, which layer tests it, and what each layer catches that the others don't. The commands run from this folder.

## The layers

| Layer | How it runs | What it catches that nothing else does |
| --- | --- | --- |
| **Type check** | `npm run typecheck` (TypeScript 7 over `src/`, `test/` and `widgets/`, with the types `cf workers types` writes from `cloudflare.config.ts`) | A binding renamed in the config but not in the code, a wrong argument shape, a missing field, before anything runs. |
| **Unit tests** | Vitest in the Workers runtime (`@cloudflare/vitest-plugin`), calling one function directly | Wrong logic in pure code: CSV parsing, report totals in whole cents, tenant key and object names, the confirmation seal, safe error summaries, report periods, the audit line's fields. Fast and exact, but they skip sign-in, validation and routing. |
| **Runtime integration tests** | The same Vitest run, with real local bindings (D1, KV, Durable Objects, Queues, Workflows) and a throwaway Neon branch per run | What mocks hide: the Durable Object's alarm and lock, at-least-once queue delivery (idempotent writes, the dead-letter path), a Workflow waiting for an approval event, row-level security in real Postgres, Hyperdrive's connection string. |
| **MCP integration tests** | `exports.default.fetch("/mcp")` with a real OAuth token for a signed-up test user (`test/auth.ts`, `test/mcp.ts`) | The whole path a client takes: token and scope check, membership re-check, Zod validation, the hardening wrapper (scopes, rate limits, audit, untrusted-data note), confirmations, structured results, widget links. |
| **Isolation tests** | `test/tenancy/cross-tenant.test.ts` (company A shared tier, company B its own database) and `test/two-users.test.ts` (two users of ONE company) | Leaks: another company's rows, keys, Durable Objects, imports, reports, skills or events; another user's draft or import in the same company; a member doing an admin's job. A leak fails the step outright, so this suite runs in CI on every push. |
| **Architecture check** | `scripts/check-architecture.sh` (and the older `test/architecture.test.ts`) | A change that crosses a boundary in `ARCHITECTURE.md` (a tool importing `pg`, a KV key built by hand) even when every test still passes. |
| **Eval set** | `evals/prompts.json`; `npm run evals` through the Claude API, and the manual pass in `evals/manual-pass.md` | Behaviour, not code: the model choosing the wrong tool, wrong arguments or no widget after a description changes. Tests can't see this, because they call tools by name. `test/evals.test.ts` checks in CI, with no API key, that every eval still names a real tool, real arguments and the tool's real widget. |
| **Manual pass** | claude.ai or Claude Desktop, and ChatGPT | What only a real client shows: widgets rendering, confirmation dialogs, which tools a client loads, Tasks and Events support. |
| **Observability** | Workers Logs, traces, metrics (`OBSERVABILITY.md`) | Nothing is predicted: it shows what really happened to a call that went wrong in production. |

## What is tested where

| Part of the server | Tests |
| --- | --- |
| 32 tools (sales, company, search, draft, imports, reports, events) | `sales-tools`, `orders-tools`, `create-order`, `company-tools`, `search-tools`, `draft-tools`, `imports`, `reports`, `tasks`, `events`, `widgets` test files, all over MCP |
| Resources, prompts and the 4 widgets (`ui://stockroom/...`) | `widgets.test.ts`, `cross-tenant.test.ts` (resources and URIs) |
| Skills over MCP | `skills.test.ts` |
| `UserState` Durable Object (drafts, rate limits, alarm) | `user-state.test.ts`, `draft-tools.test.ts`, `two-users.test.ts` |
| Queue consumers (imports, dead letters, events) | `imports.test.ts`, `events.test.ts` |
| Sales report Workflow and MCP Tasks | `reports.test.ts`, `tasks.test.ts` |
| Events extension (poll, subscribe, webhooks) | `events.test.ts` |
| Sign-in, scopes, CIMD, token checks | `auth.test.ts`, `cimd-fetch.test.ts`, `security.test.ts`, `hardening.test.ts` |
| Tenancy, RLS and routing | `tenant*.test.ts`, `rls*.test.ts`, `db.test.ts`, `cross-tenant.test.ts` |
| Retrieval quality | `retrieval-eval.test.ts` (question set in CI) |
| Structured logs and spans | `observability.test.ts` |
| The eval set's shape | `evals.test.ts` |

## Gaps this plan found, and what was added in step 17

1. **Two users of one company.** The suites proved two *companies* stay apart, and drafts were tested across two users in two companies. Nothing tested two users *in the same company* over MCP, where only the user ID keeps drafts apart. `test/two-users.test.ts` adds it: both see the company's orders, each has their own draft, a member can't use admin tools, and each audit line names the right user.
2. **The structured log.** Step 16 logged each call; step 17 adds the error type, and `test/observability.test.ts` checks every field and that no arguments reach the log.
3. **The eval set in CI.** `test/evals.test.ts` fails when a tool, argument or widget named by an eval no longer exists.
4. **Tests on every push.** `.github/workflows/step-20.yml` runs the type check, the architecture check and the tests.

## What no layer here catches

Load and cost under many users, a client changing how it renders widgets, and a model update changing tool choice between eval runs. Run the evals again after a model or description change, and read the metrics after a release.

## The release pipeline (step 18)

`.github/workflows/step-20.yml` runs these layers in order, and a release goes no further than the first one that fails:

| When | Job | What it proves |
| --- | --- | --- |
| Every push and pull request | `check` | Type check, architecture check, secret check, the full test suite. On main, skipped tests fail the run |
| A push or merge to main | `build` | `cf build` once for staging and once for production, from the same commit |
| | `deploy-staging` | That staging build goes live with `cf deploy --prebuilt` |
| | `evals` | The step 17 eval script against staging with Claude Haiku 5.5, then `npm run evals:gate` |
| | `deploy-production` | Waits for your approval, then deploys the production build made in the same run |

**The eval gate.** `evals/baseline.json` holds the recorded Haiku result (27 of 30 right tool, widgets 7 of 7, connector 6 of 6). The release stops if the choice count falls by more than 1 (one prompt can flip between two runs of the same code), or if any widget or connector check fails (a customer would see that). It also stops if the run used another model, or if the eval set changed without the baseline. Raise the baseline after a better run is reviewed. Never lower it just to let a release through.

**Pipeline triggers.** It runs on branch pushes, pull requests and by hand, never on a tag push: a tag pushed with its commit used to start a second run, and two test runs at once can use up Neon's free 10 branches. Step 19 has no staging Worker, so its pipeline (`.github/workflows/step-20.yml`) is check, one production build, and the approved production deploy; run `npm run evals` by hand before merging.

**What CI covers, and what it doesn't.**
- Covered: the choice-only run (30 prompts) and the connector run (6 read-only prompts that really call staging's tools). CI signs a staging test account in with no browser (`scripts/eval-sign-in.ts`) and gets a fresh read-only token each run, so no token expires between runs.
- Not covered: widgets as they render in Claude and ChatGPT, write tools really running, and confirmations. These stay in the manual pass (`evals/manual-pass.md`).
- Not covered: the cross-client test.
- Not covered: database migrations for staging and production, which you still apply by hand before merging a change that needs one.
