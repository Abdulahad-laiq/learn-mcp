Live /mcp URL: https://learn-mcp-step-16.dev-abdulahad123.workers.dev/mcp 

(Cloudflare Account # 2)
# Step 16: Security hardening

## Summary

A large retailer's security team asked Stockroom for a threat model and proof that each risk is handled. Step 16 is that answer: [SECURITY.md](SECURITY.md) lists what the server protects, who might attack it, where they can get in and ten risks ranked, each with its fix and the test that proves it. The server itself gains:

- **Scopes per tool.** `stockroom:read` for every call, `stockroom:write` for the user's own work, `stockroom:admin` for changes to the company. MCP SDK v2's `requireScopes()` answers a missing scope with `403 insufficient_scope` before the tool runs; the role from the database is still checked inside each tool (two guards).
- **Confirmations before destructive or irreversible tools** (`remove_member`, `clear_draft`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `bulk_import_orders`, `approve_report`). Clients with elicitation get a form where the person types the email or a word such as `CLEAR`; other clients get a two-call fallback with a `confirmation_token`. Both are sealed with `createRequestStateCodec` under a new secret, `CONFIRMATION_SECRET`, bound to company, user, tool and arguments, valid for 5 minutes, and usable once.
- **No token passthrough.** Handlers never see the raw access token.
- **An audit log**: one JSON line per tool call (company, user, app, role, tool, outcome, time), one per refused token, and one per action with no person behind it (under a service identity). No arguments, results, tokens or personal data.
- **Untrusted-data notes** on results that quote text outsiders wrote, a **Workers AI rate limit** (30 searches a minute per user), and a cap on the size of any tool's arguments.

## What changed in the code

| Concern | Where |
| --- | --- |
| Scope names and each tool's level | `src/security/scope-names.ts`, `src/security/scopes.ts` |
| Scope check, audit line, AI limit and untrusted-data note for every tool, in one place | `src/security/harden.ts` (called first in `src/server.ts`) |
| Confirmations (elicitation and two-call fallback), the seal and its binding | `src/security/confirm.ts`; `useConfirmation()` in `src/state/user-state.ts` |
| Audit log and service identities | `src/security/audit.ts` |
| `requiredScopes` and `challengeScopes` on `/mcp`, refusal logging | `src/index.ts` |
| Scopes published to clients | `src/auth/create-auth.ts` |
| The raw token no longer reaches handlers | `src/tenant/context.ts` (`toAuthInfo`) |
| Tests for every risk | `test/hardening.test.ts`; two new rules in `test/architecture.test.ts` |

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run build` | pass |
| `test/hardening.test.ts` | 32 of 32 pass |
| `npm test` (full suite, on a local Postgres 16 with pgvector via `TEST_DATABASE_URL`) | 31 files, 414 of 414 pass |
| `npm test` against a Neon test branch (2026-12-13) | 413 of 414 pass. The one failure was the R7 test's timing, not the limiter: it sent 31 searches one after another, and with the whole suite running they took over a minute, so the first fell out of the sliding 60-second window. The test now sends the 31 calls at once; `test/hardening.test.ts` then passed 32 of 32 |
| Live `GET /mcp` without a token | `401`, with `scope="openid profile email offline_access stockroom:read stockroom:write stockroom:admin"` in `WWW-Authenticate`; the resource metadata lists the same three scopes |

## Deployment

- **Worker:** `learn-mcp-step-16`, deployed 2026-12-13 on a **second free Cloudflare account**. Steps 01 to 15 stay live on the first account, which had reached the free plan's 10 D1 databases and 10 Hyperdrive configs. This is option 2 in `docs/costs-and-cleanup.md`; nothing was deleted.
- **Own resources:** D1 `learn-mcp-step-16-auth`, KV `learn-mcp-step-16-cache`, queues `learn-mcp-step-16-order-imports`, `learn-mcp-step-16-order-imports-dlq` and `learn-mcp-step-16-events`, Workflow `learn-mcp-step-16-sales-report`, Hyperdrive configs for the shared and BigRetail databases with caching off, and secrets `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET`.
- **Neon:** branch `step-16` from `step-15` in the shared project `learn-mcp-step-14`. The BigRetail project was full, so it was renamed `learn-mcp-tenant-bigretail-steps-07-15` and a new project `learn-mcp-tenant-bigretail` holds `step-16`. Migrations 0001 to 0017 applied to both.

## Client verification

The demo sales are in both companies: one company is connected in Claude and the other in ChatGPT.

| Test | Claude | ChatGPT |
| --- | --- | --- |
| Destructive tool asks first | Pass: `clear_draft` showed a form: "Throw away your draft order and its 1 line(s), without creating an order. This can't be undone here. Type CLEAR to confirm.", with "Don't enter passwords or verification codes here." | Pass: `update_company_settings` (large-order threshold 60,000) asked me to confirm in the chat first (the two-call fallback) |
| Saying no (or a wrong word) changes nothing | Pass: two wrong answers, and the draft still held 2 × Cooking Oil 5L (5,900) | Pass: I answered "no", and the threshold was not changed |
| Confirming does it | Pass: typing CLEAR cleared the draft, and no order was created | Pass: after I confirmed, the threshold was saved as 60,000 PKR (financial year from January) |
| The server still works | Pass: added 2 × Cooking Oil 5L for Blue Area Provisions to the draft (5,900) | Pass: "Show my company settings" showed the new values in the settings widget |
| Connect: the consent page asks for the stockroom scopes | Not checked live; the 401 and resource metadata name them, and the "R2" tests cover them | Not checked live |
| Injection, and another company's order number | Not tested live; covered by the "R5" and cross-tenant tests | Not tested live; covered by the same tests |

Screenshots:

- `claude.png`: Claude's confirmation form for `clear_draft`, with CLEAR typed
- `claude-2.png`: the wrong answers changed nothing, then the draft was cleared
- `chatgpt.png`: ChatGPT asking me to confirm the new large-order threshold, my "no", and nothing changed
- `chatgpt-2.png`: after confirming, the settings were saved and shown in the settings widget

## Practice questions

I answered all 15 practice questions, then checked the key and studied the concept behind each one I got wrong.

## Reflection

- **What I learned:** A scope says what the app may do and a role says what the person may do, and the server needs both: `requireScopes` only reads the token, so the role is still checked in the database on every call. A confirmation has to be sealed and bound to the company, the user, the tool and its arguments, expire quickly and work only once, or someone could replay it. Text from orders, imports and events is data, never instructions.
- **What was hard and how I got past it:** The free plan was full again (10 D1 databases and 10 Hyperdrive configs), and I didn't want to delete more, so I put step 16 on a second free Cloudflare account, with a sign-in profile bound to this folder only. The BigRetail Neon project was also full, so I renamed it and made a new one. One test failed only on timing, so I learned to tell a flaky test from a real bug before changing code. Claude showed a form while ChatGPT used the two-call fallback, so I tested both.
- **What I will learn next on my own:** Testing and observability (step 17): evals through the Claude API's MCP connector, logs and traces, and an architecture check in CI so these security rules stay in place.
