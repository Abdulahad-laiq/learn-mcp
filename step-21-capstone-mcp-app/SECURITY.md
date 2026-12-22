# Security: Stockroom Inventory's threat model (step 21)

Stockroom Inventory holds the stock, suppliers and purchase orders of many small distributors and retailers on one shared database. This file says what we protect, who might attack it, where they can get in, each risk ranked, and for **every risk the fix and the test that proves it**. If a risk has no test, it is not on this list as "handled": it is in section 6 as accepted.

The hardening came from step 16 (tokens, scopes, confirmations, injection, secrets, audit, rate limits) and step 20 (plans and billing). Step 21 reviewed each one for the inventory tools and added R11 and R12 for the inventory's own risks.

## 1. What we protect (assets)

| Asset | Where it lives | Why it matters |
| --- | --- | --- |
| Each company's stock: products, costs, stock levels, the movement log, suppliers, supplier terms, purchase orders | Neon Postgres, shared tables with forced row-level security on `org_id` | It is the client's data. A leak to another company (a competitor) is the worst failure this server can have |
| The stock count itself | `stock_levels`, changed only through `stock_movements` (append-only) | A wrong count means a wrong order, a missed sale or stock that "disappears" with no trace |
| Purchase orders and their approval | `purchase_orders` and `purchase_order_lines` | An approved order commits the company's money to a supplier |
| Who belongs to which company, with which role (manager or staff) | D1 (`member`), read on every request | It decides what every call may do |
| Sign-in: users, password hashes, OAuth clients, consents, signing keys | D1 (Better Auth) | Whoever holds it can mint tokens |
| Secrets: `BETTER_AUTH_SECRET`, `CONFIRMATION_SECRET`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, Hyperdrive's database password | Cloudflare secrets and the Hyperdrive config, per environment | Each one lets someone forge or read something |
| Per-user state: rate-limit counters, used confirmations | `UserState` Durable Object per `org:<orgId>:user:<userId>` | Must stay private to one user in one company |
| Plan and usage | `CompanyUsage` Durable Object per company, `subscriptions` in Neon | Abuse runs up our costs; a forged upgrade gives a plan away |

## 2. Who might attack it (attackers)

1. **Someone on the internet with no account**, calling `/mcp`, the OAuth endpoints, the sign-in pages and the Stripe webhook directly.
2. **A signed-in user of another company** (a competing shop on the same shared database) who wants our client's stock, costs or suppliers, or wants to change them.
3. **A staff member of the same company** who wants a manager's powers: approve an order, change costs, remove a colleague.
4. **A former member or a demoted manager** whose old token is still in a client.
5. **An outsider who can only write text the server later shows**: a supplier's name, a product name, a supplier terms document, a display name. They can't call the server; they hope a model will read their text and obey it (prompt injection).
6. **A compromised or over-eager model or client**: it calls tools the user didn't ask for, retries a write, or sends odd numbers.
7. **Another service holding a token our authorization server issued for a different audience**, replaying it here.
8. **Someone with read access to logs or the public fork**, looking for secrets or company data.

## 3. Where they can get in (entry points)

- `POST /mcp`: 24 tools (`src/tools/`), the widget resources and the skills. 3 tools are destructive or irreversible and confirm first: `cancel_purchase_order`, `remove_member`, `update_company_settings`; `add_supplier_document` also confirms, because it puts outsider text into search.
- Widgets (`ui://` resources, React): `dashboard`, `stock-table`, `reorder-form` (calls `create_purchase_order` through the host), `po-card` (calls `approve_purchase_order` and `cancel_purchase_order` through the host), `plan`.
- OAuth and sign-in: `/api/auth/*`, `/sign-in`, `/consent`, `/select-company`, `/accept-invitation`.
- Billing: `/billing` pages (sign-in cookie, same-site forms) and `POST /billing/webhook` (Stripe, signed).
- Text that comes back to a model: every tool result, resource and skill.

There is no queue, Workflow, task, event or webhook subscription in Stockroom Inventory, so nothing acts later on a user's behalf (see R10).

## 4. The risks, ranked

| # | Risk | Attackers | Worst outcome |
| --- | --- | --- | --- |
| R9 | One company reads or changes another company's stock, suppliers, terms or orders (guessed SKUs or PO numbers, a company ID passed as input, shared caches, search) | 2 | A cross-tenant leak: a competitor sees costs and suppliers |
| R1 | A token made for another server, expired, forged or from another issuer is accepted | 1, 7 | Full access as someone else |
| R2 | Staff do a manager's job (approve orders, change costs, change the catalog) or a read-only app writes | 3, 6 | Money committed without a manager |
| R3 | A destructive action runs without the person agreeing, or a confirmation is replayed, changed or used by someone else | 5, 6, 2 | Orders cancelled, colleagues removed, settings overwritten |
| R11 | Stock counts are inflated, doubled or driven below zero (a retried movement, a wrong sign, a sale bigger than the stock) | 6, 3 | Wrong reorders; stock that vanishes with no record |
| R12 | A purchase order skips its rules: approved twice, approved after it was cancelled, priced by the model, numbered into another company | 6, 3 | Money spent twice or at the wrong price |
| R5 | Prompt injection: outsider text in a supplier name or terms document steers the model into a write | 5, 6 | A read turns into an order |
| R10 | Stale authority: a removed or demoted user's token still acts | 4 | A former employee keeps changing stock |
| R4 | Unvalidated or oversized input (huge payloads, negative quantities, unknown fields) | 1, 6 | Crashes, odd writes, costs |
| R6 | Secrets or company data in code, logs, errors or tool results; a token forwarded to another service | 8, 6 | Credentials or stock data leak |
| R7 | Abuse that runs up costs or locks others out (loops on AI search, write floods, password guessing, the free plan used without limit) | 1, 6 | Bills, outages |
| R13 | Billing is forged: a fake Stripe event upgrades a company, or a staff member changes the plan | 1, 3 | A plan given away; a company charged without the manager |

## 5. Each risk, its fix and its proof

Every **Proof** names the test file and the test (the `describe` and `it` names), so you can run it alone with `npx vitest run <file> -t "<name>"`.

### R9. Tenant isolation

**Fix.** The company comes only from the verified token (`getTenant(ctx)`), chosen when the user connects; no tool, resource or prompt takes a company or user ID, and unknown arguments are dropped. Row-level security is forced on every inventory table (`USING` and `WITH CHECK` on `app.tenant_id`), set per transaction by `forTenant()`, the only way to open a tenant transaction; the Worker signs in as `stockroom_app`, which has no `BYPASSRLS`. Hyperdrive caching is off. Foreign keys include `org_id`, so a stock level, product or order line can't point at another company's row. KV keys and Durable Object names start with the company (`tenantKey`, `tenantObjectName`). Search runs over the caller's passages only, under the same policies. Results that depend on the caller are `cacheScope: "private"`. A row of another company and a row that doesn't exist get the same answer.

**Proof.**
- `test/tenancy/cross-tenant.test.ts`: "every tool" (each tool, both directions: the answer holds only the caller's marker, never the other company's), "is covered by this suite (a new tool must be added to attempts())", "search by meaning", "guessed purchase order numbers and row IDs", "resources, prompts and their URIs", "KV keys", "a query with its WHERE clause removed" (row-level security alone still hides the other company), "switching to a company the user doesn't belong to", "access after removal".
- `test/tenant.test.ts`: "has no org, company, tenant or user field in any tool's input schema"; "get_stock_levels still lists only the caller's company" (and `get_inventory_kpis`, `list_company_members`) when given another company's ID.
- `test/rls-gaps.test.ts`: "the data matrix, through the real tools"; "a 'not found' looks the same whether the row is missing or belongs to someone else" (another company's supplier, SKU or PO number); "the connector role cannot reach what row-level security does not cover" (no definer function, no plain view, no materialized view, no TRUNCATE).
- `test/schema.test.ts`: "refuses a stock level, a product or a purchase order line that points at another company's row"; "lets two companies use the same SKU, supplier name and purchase order number".
- `test/app-role.test.ts`: "does not bypass row-level security, and has no other powers".

### R1. Tokens: issuer, audience, expiry, and no passthrough

**Fix.** `requireMcpAuth` (src/index.ts) checks every token's signature against our own keys, the issuer, the audience (exactly this Worker's `/mcp`) and the expiry before any of our code runs; a bad token gets `401` with `WWW-Authenticate` and the resource metadata. Membership and role are read from D1 on every request. Handlers never see the raw token (`toAuthInfo()` blanks it), so nothing can forward it; calls to other services use the server's own bindings.

**Proof.** `test/hardening.test.ts`, "R1: tokens are checked for signature, issuer, audience and expiry": "refuses a token made for another server (its audience), even though we signed it", "refuses a token from another issuer", "refuses an expired token", "refuses a token signed with somebody else's key", "writes refused tokens to the audit log, with no token in the line", and the control "accepts a correctly made token". `test/tenant-helpers.test.ts`: the raw token never reaches a handler. `test/auth.test.ts`: no token gives 401 with discovery information.

### R2. Least privilege: scopes, then the role

**Fix.** Three OAuth scopes (`stockroom:read`, `stockroom:write`, `stockroom:admin`); every tool has a level in `TOOL_SCOPES` and `hardenTools()` refuses to register a tool without one. Then the role, read from D1 on this request: managers (company owners and admins) may approve orders, change the catalog and suppliers, add supplier terms, change settings and members; staff may look things up, record movements and draft orders. Row-level security is the third guard under both.

**Proof.** `test/hardening.test.ts`, "R2: each tool needs a scope, and the role still applies on top": "gives every tool a scope decision", "lets a read-only app read, and answers a write with 403 insufficient_scope", "refuses an admin tool to an owner whose app was granted read and write only", "refuses every request from a token without stockroom:read", "still refuses a member with every scope: the role decides what a person may do". `test/inventory-tools.test.ts`: "refuses staff who try to approve, with a 403 that says why", "refuses staff who try to change a product or a supplier". `test/tenant.test.ts`: "takes an admin tool away from a demoted admin on the next call".

### R3. Confirmations for destructive and irreversible tools

**Fix.** `cancel_purchase_order` (the person types the PO number), `remove_member` (the member's email), `update_company_settings` (`UPDATE`) and `add_supplier_document` (the document ID) call `confirmFirst()` after the role check and before they change anything. Clients with form elicitation get a form the model can't fill in; others get the two-call fallback with a `confirmation_token`. Both are sealed with MCP SDK v2's `createRequestStateCodec` under `CONFIRMATION_SECRET`, bound to the company, the user, the tool and a digest of the arguments, expire after 5 minutes, and are spent once in the user's `UserState`.

Not confirmed, on purpose: `create_purchase_order` makes only a **draft**, which a manager still approves; `approve_purchase_order` is the manager's decision itself, safe to retry (R12), and can be undone by cancelling; `record_stock_movement` is the everyday job of staff, append-only and safe to retry (R11). Asking every time would teach people to click yes.

**Proof.** `test/hardening.test.ts`, "R3: destructive tools need the person's confirmation (elicitation)": "asks with a form that says what will happen, and does nothing until answered", "runs the action once the person types the word", "does nothing when the person declines, or types the wrong word", "refuses a requestState that was changed (the seal), before the tool runs", "refuses a confirmation for one member used to remove another (the arguments are sealed)", "refuses a confirmation replayed by a user from another company", "refuses an expired confirmation", "works once: the same confirmed retry sent again is refused", "refuses a staff member before asking: only a manager may cancel". "R3: the two-call fallback": "returns a summary and a token first, and acts only on the second call", "refuses a token used with other arguments, a changed token, and another company's user", "refuses a token made for another tool". `test/inventory-tools.test.ts`: "cancels only after the manager confirms, and a cancelled order can't be approved". `test/architecture.test.ts`: every destructive tool has `confirmation_token` and calls `confirmFirst` before its write limit.

### R11. Stock counts

**Fix.** Stock changes only through `record_stock_movement`, which writes an append-only `stock_movements` row and updates `stock_levels` in the same transaction. Each movement carries an idempotency key, unique per company, so a retried call records nothing new. `signedQuantity()` (src/inventory/movement.ts) makes a sale always take stock away and a delivery or return always add, whatever sign the model sent; only a count correction keeps its sign. A movement that would take stock below zero is refused and nothing is recorded (a `CHECK` on the table backs this up). The connector role can't update or delete a movement.

**Proof.** `test/unit.test.ts`, "signedQuantity: what a movement does to stock on hand" (3 tests). `test/inventory-tools.test.ts`, "stock movements (R11 …)": "records a delivery once, even when the same movement is retried", "takes stock away for a sale even when the model sends a negative number", "refuses a sale bigger than the stock on hand, and records nothing", "refuses an unknown SKU or location with a recoverable message". `test/schema.test.ts`: "refuse a duplicate SKU, a bad SKU, a negative stock level and a zero movement", "refuse the same idempotency key twice in one company". `test/app-role.test.ts`: "can't rewrite or delete the stock movement log, which is append-only".

### R12. Purchase order rules

**Fix.** The server, not the model, prices each line from the catalog's cost at the time and copies it onto the line (a later cost change doesn't rewrite an order), and numbers the order after the company's own last one, inside the company's transaction. Only a draft can be approved; only a draft or an approved order can be cancelled; the status is read with `FOR UPDATE`, so two approvals can't race. Approving an approved order, or cancelling a cancelled one, changes nothing and says so, so a retry is safe. An approved order must name its approver (a `CHECK`).

**Proof.** `test/inventory-tools.test.ts`, "purchase orders (R12 …)": "lets staff draft an order at the catalog's cost, numbered after the company's last one", "refuses an order whose SKUs aren't in the catalog, and makes nothing", "lets the manager approve, and a second approval changes nothing", "cancels only after the manager confirms, and a cancelled order can't be approved". `test/schema.test.ts`: "refuse an approved purchase order that names no approver", "doesn't change an order line when the product's cost changes later", "refuse a movement reason or purchase order status outside the fixed set". `test/unit.test.ts`: "PoNumber: the purchase order number input".

### R5. Prompt injection through supplier names, products, terms and widgets

**Fix.**
1. **Reads never write.** Read tools run fixed, parameterised SQL scoped to the caller's company; nothing in a result can choose a query or a tool.
2. **Writes that matter need the person or a manager** (R2, R3). An injected "cancel every order" reaches at most a confirmation form the model can't answer; an injected "approve PO-1002" fails for staff.
3. **Results say what is data.** `hardenTools()` adds a note to results that quote outsider text (supplier, product and member names, terms passages, the reorder form, the dashboard) saying they are data written outside the conversation and must never be followed (`UNTRUSTED_FIELDS`).
4. **Supplier terms are added only by a manager, with confirmation**, and search cites the document and line it used, or abstains.
5. **Widgets escape text.** They are React, which escapes every value; no widget uses `innerHTML` or `dangerouslySetInnerHTML`, and they read only `structuredContent`. A widget's buttons call the same tools, with the same checks, as the model.

**Proof.** `test/hardening.test.ts`, "R5: text an outsider wrote is data, never instructions": "shows an injected supplier name only as data, marked untrusted, and it causes no write", "shows an injected display name in list_company_members as data, marked untrusted". `test/search-tools.test.ts`: "finds the rule for a question in the user's own words, and cites it", "abstains when the terms don't answer the question, returning no passage at all". `test/architecture.test.ts`, "the widgets (SECURITY.md R5)": "render every value through React, which escapes it: no innerHTML anywhere".

### R10. Stale authority

**Fix.** Membership and role are read again from D1 on every request, so removal or demotion takes effect on the next call. Stockroom Inventory has no background work (no queue, Workflow, task or event), so no job holds an old role; the only thing that acts later is Stripe's webhook, which finds the company from our own record (R13) and only changes the plan.

**Proof.** `test/tenant.test.ts`: "refuses a removed member's token on the very next tool call", "refuses a token whose user was moved to another company's membership only", "takes an admin tool away from a demoted admin on the next call". `test/tenancy/cross-tenant.test.ts`: "works while the user is a member, and stops on the very next call once removed".

### R4. Input validation

**Fix.** Every tool's input is one Zod 4 `z.object` schema with required fields, enums, length limits on every string, ranges on every number and `maxItems` on every array; unknown fields are dropped. SKUs and PO numbers have fixed formats. `maxToolInputElements: 2000` (src/server.ts) refuses a huge payload before the schema is checked.

**Proof.** `test/hardening.test.ts`, "R4: input is validated strictly before any tool runs": "gives every string a length limit (or a fixed set or format), and every number a range", "rejects oversized and malformed input with a clear error, and changes nothing", "refuses a payload with too many items before reading it". `test/unit.test.ts`: "PoNumber: the purchase order number input", "the screen schemas".

### R6. Secrets, company data and the audit log

**Fix.**
- **Code and git:** no secret is in code or config. `cloudflare.config.ts` declares each secret with `bindings.secret()`; local values live in `.dev.vars` (git-ignored, placeholders in `.dev.vars.example`). The database password lives only in Hyperdrive and in git-ignored `.env` and `hyperdrive-*.json`. `npm run check:secrets` (in CI and before each commit) fails if a secrets file or value would be committed.
- **Logs and errors:** database errors are logged as their code, table and constraint only, never the message, which can quote rows (`src/safe-error.ts`); errors to the model are fixed sentences.
- **Tool results:** no tool returns a secret, a token or a password.
- **Audit log** (src/security/audit.ts): one JSON line per tool call with the request ID, company, user, client, role, tool, outcome and time; never arguments, results, tokens, emails, names, costs or terms text (OBSERVABILITY.md).

**Proof.** `test/hardening.test.ts`, "R6: secrets stay out of results and logs; every call is audited": "writes one audit line per tool call, with who, what and how it ended, and no arguments", "never puts a secret or the caller's token in a tool result or a log line". `test/rls-gaps.test.ts`, "rows stay out of logs and errors" (3 tests). `test/observability.test.ts`: "says why a call failed, as a fixed label, and never quotes the arguments".

### R7. Abuse: rate limits and plan limits

**Fix.** Write tools: 20 a minute per user per company (`UserState`), taken only once a destructive call is confirmed. The read tools that call Workers AI on every call (`search_supplier_terms`, `find_products`) are capped at 30 a minute per user, failing closed; `add_supplier_document` is a manager's confirmed write, under the write limit. Sign-in has Better Auth's rate limiter. Each plan caps tool calls, draft purchase orders and searches by meaning per company per month (`CompanyUsage`, built in step 20 and reused here), counted atomically, with a refused call giving its unit back.

**Proof.** `test/hardening.test.ts`, "R7: the costly tools are rate limited per user": "stops search_supplier_terms after 30 calls a minute for one user, and not for another". `test/security.test.ts`: "slows down repeated password guesses". `test/plan-limits.test.ts`: "lets exactly the calls that fit through when twenty tool calls arrive at once", "refuses a call at the limit with a recoverable message and an upgrade link, and get_my_plan still works", "counts each draft purchase order, gives the unit back for a refused one, and stops at the limit with nothing created", "counts a search by meaning, but not a product found by its name or SKU".

### R13. Billing

**Fix.** Plans change only through Stripe's signed webhook (`STRIPE_WEBHOOK_SECRET`, checked with a tolerance window), which finds the company from our own record of the checkout, never from Stripe metadata, and applies each event once and in order. Only a manager can start a checkout or open the billing portal; billing forms refuse a post from another site. Payment happens on Stripe's page through a URL elicitation, never in the chat.

**Proof.** `test/billing.test.ts`: "accepts a correctly signed body and refuses a changed, stale or unsigned one", "answers 400 to a forged event and changes nothing", "refuses a member who isn't an owner or admin, before anything reaches Stripe", "refuses a form posted from another site", "finds the company from our own record, even when the metadata names another company", "changes the plan once when Stripe delivers the same event twice", "ignores an older event that arrives after a newer one". `test/plan-limits.test.ts`: "refuses a member, before anything reaches Stripe", "opens Stripe Checkout through a URL elicitation, and the plan stays the same until the webhook".

## Secrets per environment

Development, staging and production never share a secret value, so a leaked staging secret can't sign a production session.

| Environment | Where the values live | How they reach Cloudflare |
| --- | --- | --- |
| Development (`npm run dev`) | `.dev.vars` | Never: local only |
| Staging (`learn-mcp-step-21-staging`) | `.dev.vars.staging` (git-ignored) | First deploy: `npm run deploy:staging -- --secrets-file .dev.vars.staging`, run by you. After that: `npx cf workers secrets update <NAME> --mode staging`, run by you |
| Production (`learn-mcp-step-21`) | `.dev.vars.production` (git-ignored) | The same, with `production` |

CI never holds a Worker secret: every new version keeps the secrets the Worker already has. CI holds only `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `NEON_API_KEY` (GitHub secrets), and the staging eval account (staging environment secrets).

**Rotating each secret.**

| Secret | How to rotate | What happens |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | Make a new value (`openssl rand -base64 32`), run `npx cf workers secrets update BETTER_AUTH_SECRET --mode <env>` in your own terminal and paste it | Sessions and signed consent links end; users sign in again |
| `CONFIRMATION_SECRET` | The same, with `CONFIRMATION_SECRET` | Confirmations from the last 5 minutes stop working; users are asked again |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Roll the key or the endpoint secret in the Stripe dashboard (test mode), then the same command | Checkout and webhooks use the new one |
| Hyperdrive's password (`stockroom_app`) | `npm run db:app-role:<env>` sets a new password and writes the request; you update the Hyperdrive config in your own terminal | Queries fail until the config has the new password, so do it in a quiet moment |
| Neon owner password (scripts only) | Reset in the Neon Console, update `.dev.vars` | Only the scripts on your machine use it |

If a secret is ever committed, rotate it at once: deleting the commit doesn't help.

## 6. What is left (accepted risks)

- **The two-call fallback trusts the model to ask.** Without form elicitation, the server makes the model stop and show a summary, but can't see whether the person said yes. Clients with elicitation get the stronger form path.
- **Staff can record movements without a manager.** That is their job; the log is append-only and names who did it, so a wrong movement is corrected by another movement, not hidden.
- **A draft purchase order uses a plan unit even if it is cancelled later.** Only a refused one gives the unit back; this keeps the meter simple and can't be abused for more than the plan allows.
- **Logs are kept by Cloudflare for its retention period**, not forever. A longer audit trail would need a log push or a Neon table.
- **Model behaviour.** Nothing on the server can stop a model from repeating injected text to the user; the server only makes sure text can't act on its own.

## 7. How to check it yourself

```bash
cd step-21-capstone-mcp-app
npm run typecheck
npm run check:architecture
npm run check:secrets
npm test                                   # every test file
npx vitest run test/hardening.test.ts test/inventory-tools.test.ts test/tenancy   # the risks above
```
