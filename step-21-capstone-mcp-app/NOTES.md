**Live `/mcp` URL:** https://learn-mcp-step-21.bispeerconsultants.workers.dev/mcp (production, first deployed 2026-12-21, version `f17c7ffa-de86-4b94-b032-fb0c2ee74618`). Staging: https://learn-mcp-step-21-staging.bispeerconsultants.workers.dev/mcp, used for the evaluation and the demo.

# Step 21 notes: Stockroom Inventory

The sections below follow the numbered instructions in this step's README.

## Instruction 1: copy step 20 as the starting point

The step 20 code was copied into `step-21-capstone-mcp-app/` (source and config only), and the Worker was renamed to `learn-mcp-step-21`, so it deploys beside the earlier steps instead of replacing them. No features changed.

## Instruction 2: the design

This is the plan agreed before building. What was actually built is described from Instruction 3 onwards.

### Assumptions about the client (correct these if they are wrong)

These are my assumptions, because we skipped the client interview to save time. Change any that don't fit and the design will follow.

- **Who:** a small distributor or retailer with 1 to 3 stockrooms, 5 to 20 staff, about 500 to 5,000 products (SKUs) and 10 to 50 suppliers.
- **Today:** stock is tracked in a spreadsheet. Reordering is done by memory or a weekly walk-round. Purchase orders go out by email or WhatsApp.
- **Users:** **staff** check stock, record stock movements (received, sold, adjusted) and draft reorders. **Managers** also approve and send purchase orders, edit products and suppliers, and change settings.
- **Pain:** running out of best-sellers, over-ordering slow items, and nobody remembering each supplier's terms (minimum order, lead time, returns).
- **Selling model:** sold to many small companies at a monthly price, so self-serve plans make sense rather than one invoiced build.
- **Clients:** staff use claude.ai, Claude Desktop or ChatGPT. Nobody needs a separate web app.

### Tenants and roles

- One **company** (Better Auth organization) is one tenant. The company comes only from the verified token (step 7's tenant module). There is no switch-company tool, and no tool takes a company or user ID as input.
- Roles stored by the organization plugin: `owner`, `admin`, `member`. The app maps them to **manager** (`owner`, `admin`) and **staff** (`member`). Membership and role are re-checked on every request, so a removal or demotion works on the next call.
- New D1 database for sign-in: `learn-mcp-step-21-auth`. All step-21 resources get their own `learn-mcp-step-21-*` names (KV, queues), never step 20's.
- Shared tier only: shared tables with row-level security. The dedicated-database enterprise tier is an extra we leave out (see below), but the tenant router stays so it could be added later.

### Neon tables (3NF)

New Neon branch `step-21` (or a new project). Every business table has `org_id` and row-level security forced on, with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, set per transaction through the one tenant helper. The connector role has no `BYPASSRLS`. Every key includes `org_id`.

| Table | Purpose | Key columns |
| --- | --- | --- |
| `locations` | Stockrooms or shops | `org_id`, `id`, `name` |
| `suppliers` | Who the company buys from | `org_id`, `id`, `name`, `email`, `lead_time_days`, `min_order_cents` |
| `products` | The catalog | `org_id`, `id`, `sku` (unique per company), `name`, `unit`, `unit_cost_cents`, `reorder_point`, `reorder_qty`, `preferred_supplier_id` |
| `stock_levels` | Quantity on hand per product per location | `org_id`, `product_id`, `location_id`, `on_hand` |
| `stock_movements` | Every change to stock, the audit trail behind `stock_levels` | `org_id`, `id`, `product_id`, `location_id`, `qty_change`, `reason` (`received`, `sold`, `adjusted`, `returned`), `note`, `created_by`, `created_at`, `idempotency_key` |
| `purchase_orders` | Orders to suppliers | `org_id`, `id`, `supplier_id`, `location_id`, `status` (`draft`, `approved`, `sent`, `received`, `cancelled`), `created_by`, `approved_by`, timestamps |
| `purchase_order_lines` | The products on an order | `org_id`, `po_id`, `product_id`, `qty`, `unit_cost_cents` |
| `documents`, `passages` | Supplier terms, return rules and catalog text for search by meaning (extra 2), with `embedding vector(1024)` | `org_id`, `document_id`, `line`, `content`, `embedding` |
| `company_plans`, `usage_counters` | Plans and usage per company (extra 1), reused from step 20 | `org_id`, `plan_id`, `status`, counters |

`stock_levels` is updated in the same transaction as each `stock_movements` row, so the two never disagree. Supplier notes and movement notes are treated as untrusted text (the injection test in SECURITY.md).

### Tools

Every input and output has a Zod 4 schema inside `z.object(...)`. Every tool returns a short text summary plus structured content. Lists are paginated.

| Tool | Who | Annotations | What it does |
| --- | --- | --- | --- |
| `find_products` | staff | readOnly | Search products by name or SKU, with stock on hand |
| `get_stock_levels` | staff | readOnly | Stock per product and location, with a low-stock filter. Shows the **stock table** widget |
| `list_low_stock` | staff | readOnly | Products at or below the reorder point, with a suggested quantity and supplier |
| `record_stock_movement` | staff | not readOnly, not destructive, idempotent (`idempotency_key`) | Receive, sell, adjust or return stock |
| `list_suppliers` | staff | readOnly | Suppliers with lead time and minimum order |
| `upsert_product` | manager | not readOnly, idempotent | Add or edit a product and its reorder point |
| `upsert_supplier` | manager | not readOnly, idempotent | Add or edit a supplier |
| `open_reorder_form` | staff | readOnly | Shows the **reorder form** widget, prefilled from low stock |
| `create_purchase_order` | staff | not readOnly | Create a `draft` purchase order from the reorder form |
| `get_purchase_order` | staff | readOnly | One purchase order. Shows the **purchase-order card** widget |
| `list_purchase_orders` | staff | readOnly | Orders by status, paginated |
| `approve_purchase_order` | manager | not readOnly, not destructive | Moves `draft` to `approved`. Re-checks the role right before the write |
| `cancel_purchase_order` | manager | destructive | Confirms first through elicitation (form mode, sealed `requestState` bound to company, user, tool, arguments and an expiry), with the two-call fallback |
| `get_inventory_kpis` | staff | readOnly | Stock value, low-stock count, open orders, days of cover. Shows the **KPI dashboard** widget |
| `search_supplier_terms` | staff | readOnly | Extra 2: search by meaning, cites document and line or abstains |
| `add_supplier_document` | manager | not readOnly | Extra 2: add supplier terms or rules, split into passages and embedded |
| `get_my_plan`, `upgrade_plan` | manager | readOnly / not readOnly (URL-mode elicitation to Stripe test checkout) | Extra 1, reused from step 20 |

### Widgets (screens in the chat, Core)

React MCP Apps widgets, bundled into self-contained `ui://` resources. They follow the host's theme and keep payloads small. Reused from the step 19 and 20 widget build where possible.

| Widget | Shown by | Reuses |
| --- | --- | --- |
| Stock table | `get_stock_levels`, `list_low_stock` | `table.html` |
| Reorder form | `open_reorder_form` (submits to `create_purchase_order`) | `form.html` |
| Purchase-order card | `get_purchase_order`, after `create_purchase_order` and `approve_purchase_order` | new, built from `report.html` |
| KPI dashboard | `get_inventory_kpis` | `kpi-card.html` and `chart.html` |
| Plan card (extra 1) | `get_my_plan` | `plan.html` |

Tool and widget descriptions say which intent each one is for ("how much X do we have" means the stock table, "what should we reorder" means the reorder form, "how are we doing" means the KPI dashboard), so the model picks the screen.

### Core rows: how each is met

| Core row | How |
| --- | --- |
| Remote server, good tools | The tools above, with annotations and recoverable errors |
| Sign-in, many companies | Better Auth + new D1, organization plugin, staff and manager roles |
| Tenant isolation everywhere | RLS on every table, `org:<orgId>:...` keys, tenant envelope on every message, cross-tenant test suite |
| Business data | The 3NF tables above on Neon through Hyperdrive |
| Screens in the chat | The four widgets above |
| Safe against attack | SECURITY.md threat model, token audience checks, least-privilege tools, elicitation before cancel, injection test on supplier and movement notes |
| Proven and observable | Unit and integration tests in the Workers runtime, an eval set for tool and screen choice, structured logs and traces |
| Production | Staging and production, CI/CD, a release checklist with rollback |
| A price | Monthly price with the Cloudflare and Neon costs behind it, in CLIENT.md and here |

### Extras we chose (exactly two)

#### Extra 1: Self-serve plans and billing (step 20)

- **Need:** Stockroom Inventory is sold to many small companies, so each one has to be able to start on a free plan and upgrade without Stockroom invoicing them by hand.
- **Why something simpler isn't enough:** a single price invoiced by hand doesn't scale to many small customers, and without usage limits checked on every call, a free company could use as much Workers AI and Neon as a paying one.
- **Running cost:** Stripe takes a fee per payment (no monthly fee in test mode or at low volume). The usage counters add one small Durable Object or KV read and write per call, which stays well inside the Workers paid plan's included requests. The plans are already built in step 20, so building this costs little.

#### Extra 2: Search by meaning over supplier terms (step 8)

- **Need:** staff keep asking "what's the minimum order for this supplier?", "can we return damaged stock?", "what's the lead time?". The answers are in supplier PDFs and emails that nobody remembers.
- **Why something simpler isn't enough:** keyword search misses questions asked in different words from the document ("send back" against "returns"), and an answer without a citation can't be trusted for a purchase decision. pgvector cites the document and line, or abstains below a threshold, and a question set in CI measures it.
- **Running cost:** embeddings with `@cf/baai/bge-m3` on Workers AI cost a fraction of a cent per document and per search at this size. The passages fit in the same Neon database under the same row-level security, so there is no extra database to pay for.

### Extras we left out (one line each)

- **Reference data and starter prompts (3):** the tools and search already reach the catalog and supplier terms, and prompts are rarely used.
- **Company sign-in (SSO):** small distributors sign in with email and password. No customer has asked for SSO.
- **Enterprise tier:** no customer needs a dedicated database. The shared tier with row-level security is enough.
- **Fast, slightly stale data (KV):** at a few thousand products, Neon through Hyperdrive is fast enough without a cache.
- **Know-how (skills):** the reorder rules fit in the tools (reorder point and quantity). A skill can come later.
- **Consistent per-user state (Durable Objects):** a purchase order is drafted in one form, not over many messages. (Billing's usage meter may still use step 20's Durable Object.)
- **Background work (Queues):** stock counts are entered a few at a time. A bulk CSV import can come later.
- **Multi-step job with waiting (Workflows):** approval is one manager click. There are no reminders or waiting yet.
- **Long-running work (Tasks):** no report takes longer than one tool call.
- **Events:** staff check low stock when they ask. Push alerts can come later.
- **Directory listing:** sold directly to known customers first, so no directory submission yet.

### Open questions at the planning stage

- New Neon branch `step-21` in the existing project, or a new project? (The README allows either.)
- The step-20 code that is not needed (sales tools, reports Workflow, Tasks, Events, Queues, skills) gets removed when the build starts, keeping auth, tenancy, billing, embeddings, widgets and the test setup.

Answered: a new Neon project `learn-mcp-step-21` with branch `step-21` (the old project had no room for another branch), and the sales code was removed at the start of the build.

## Instruction 3: a clean base

- The sales code was removed. Sign-in, tenancy, billing, embeddings, the widget build and the test setup were kept.
- New resources were created for this product: a D1 database for sign-in (`learn-mcp-step-21-auth`), a Neon project (`learn-mcp-step-21`, branch `step-21`), a KV namespace and a Hyperdrive config.
- Tenants and roles work as in the earlier steps, and every query and tool is scoped to the signed-in user's company. Single sign-on isn't one of our extras, so it was not added.

## Instruction 4: database and tools

**Schema (migration `db/migrations/0020_stockroom_inventory.sql`).** It drops the sales tables and the demo-sales `staging` schema, and creates `locations`, `suppliers`, `products`, `stock_levels`, `stock_movements`, `purchase_orders` and `purchase_order_lines`. Differences from the plan above:

- Money is `numeric(10,2)` / `numeric(12,2)` (`unit_cost`, `min_order_value`), as in the earlier steps, instead of whole cents.
- The supplier terms reuse step 8's `policy_documents` and `policy_passages` tables (same columns, same policies) rather than new `documents` / `passages` tables, so `npm run embed` and the retrieval eval keep working unchanged.
- The connector role can only add to `stock_movements` (no update or delete) and can never delete a purchase order (it is cancelled instead).
- An approved purchase order must name its approver (a CHECK constraint).

**Sample data.** `seed_inventory_demo(org)` gives a company two locations, three suppliers, twelve products (four of them low) with opening stock and the movement behind each level, and a draft `PO-1001`. The migration runs it for the two sample companies `org_sample_alpha` and `org_sample_beta`. `npm run db:seed -- --email you@example.com` gives your own company the same.

**Tools (13 new).** `find_products`, `get_stock_levels`, `list_low_stock`, `list_suppliers`, `get_inventory_kpis`, `record_stock_movement`, `upsert_product`, `upsert_supplier`, `create_purchase_order`, `get_purchase_order`, `list_purchase_orders`, `approve_purchase_order` and `cancel_purchase_order`, with queries in `src/inventory/queries.ts`. `search_sales_policy` and `add_policy_document` became `search_supplier_terms` and `add_supplier_document`. `open_reorder_form` and the widgets came next (see Instruction 5). `find_products` tries name and SKU first, then the catalog by meaning, and says "no such product" rather than guess.

**Search and evals.** `policies/company-a` and `company-b` now hold supplier terms (three suppliers each), and `evals/retrieval.json` has six questions per company (five answerable, one to abstain on) plus three questions that name a SKU.

**Tests.** `test/tenancy/cross-tenant.test.ts` now attacks with every inventory tool in both directions (A and B both on the shared tier), including the other company's SKU, supplier, `PO-9001` (both companies have one), idempotency key and supplier terms. `test/schema.test.ts` checks the new constraints, and the RLS matrix covers every new table. The dedicated-tier tests were removed because Stockroom Inventory has no enterprise client yet; the router still refuses a dedicated company with no database. Step 20's "large share of the plan" tests went with the sales reports; the metered actions are described under Instruction 6.

## Instruction 5: screens (widgets) and descriptions

The full screen map, the intents and the rules are in [DASHBOARD.md](DASHBOARD.md).

- **Four new screens** (React, MCP Apps, built into `widgets/dist/` by `npm run build:widgets`):
  - the inventory dashboard (`get_inventory_kpis`);
  - the stock table (`get_stock_levels`, `list_low_stock`);
  - the reorder form (`open_reorder_form`);
  - the purchase order card (`get_purchase_order`, `create_purchase_order`, `approve_purchase_order`).
- **Step 19's sales widgets removed.** The chart, table, KPI card, order form and report widgets are gone. Step 20's plan screen stays.
- **New tool `open_reorder_form`.** It is read-only and opens the form. Nothing is ordered until the user presses Create draft, which calls `create_purchase_order` through the host as the signed-in user.
- **`get_inventory_kpis` returns more.** It now also returns the company's currency and the five items running lowest.
- **Shared schemas.** The data each screen draws is one Zod schema in `src/widgets/views.ts`. The tool uses it as its `outputSchema`, and the widget imports its type.
- **Choosing the screen.** Each screen's intent is written once, in `src/widgets/resources.ts`. Each tool's description says when to use it, in the user's words, and which tool to use for the neighbouring intent: "what should we reorder?" is a question and gets the table, while "let's reorder" is an action and gets the form.
- **Eval sets.** `evals/prompts.json` (24 requests) and `evals/dashboard.json` (12 requests, 2 per intent) were rewritten for inventory. The new `test/evals.test.ts` checks them against the real tool list, with no model.
- **Still to do.** `evals/baseline.json` and the old `evals/*-results.md` files are still from the sales app. They get re-recorded with a real model run (`npm run evals`, `npm run evals:dashboard`), which has not been done yet.

## Instruction 6: the two extras, billing and search

**Extra 2, search by meaning (step 8).** This was already complete from the first build, and needed nothing more. It covers:

- supplier terms split into passages and embedded with bge-m3 under the same row-level security;
- `search_supplier_terms`, which cites the document and rule or abstains below the threshold;
- `find_products`, which searches by meaning when no name or SKU matched;
- the embed script;
- the retrieval question set (`evals/retrieval.json`), run in CI by `test/retrieval-eval.test.ts`;
- the cross-tenant search tests.

**Extra 1, self-serve plans and billing (step 20).** The plans, `get_my_plan`, `upgrade_plan` (Stripe test checkout through URL elicitation), the webhook and the billing page are step 20's, kept as they were. What changed is what the plans meter:

- **Step 20 metered sales reports and imported order rows,** which Stockroom Inventory doesn't have. Migration `0021_inventory_meters.sql` replaces them with **purchase orders** (each draft from `create_purchase_order`) and **searches by meaning** (each one is a Workers AI embedding). The limits are Free 20 and 200, Team 200 and 3,000, and Business 2,000 and 20,000. It is applied to the step-21 Neon branch.
- **`withMeter`** (`src/billing/meter.ts`) counts one unit in the company's `CompanyUsage` Durable Object around the work. A refused or failed action gives the unit back. Every call still counts against the tool-call meter.
- **Tests** in `test/plan-limits.test.ts` cover the new meters:
  - a draft counts 1 purchase order;
  - an order with an unknown supplier counts nothing;
  - at the limit the order is refused and no draft is made;
  - a search by meaning counts 1, and a search by name counts nothing;
  - another company's counts are untouched.

**Dropped as not needed.** I dropped step 20's large-share confirmation (`confirmLargeShare`), which asked before a report or import that used 20% or more of a month's limit. No inventory action uses more than one unit, so none can take a large share in one call. The design above didn't list it as part of the extra, so the list of extras is unchanged.

## Instruction 7: security, tests, logs, environments and evaluation

**Security.** `SECURITY.md` is rewritten for Stockroom Inventory: what we protect, eight kinds of attacker, the entry points, and 13 risks ranked. Each risk names its fix and the exact test that proves it. Two risks are new for the inventory:

- **R11, stock counts:** retried movements count once, a sale always takes stock away, and stock never goes below zero;
- **R12, purchase order rules:** the server sets prices and numbers, only a draft can be approved, and approving twice changes nothing.

**Tests added.**

- `test/unit.test.ts` (12 unit tests, no database): the sign of a movement (now its own function, `src/inventory/movement.ts`), PO number formats, the order summary, plans, and the screens' schemas.
- `test/inventory-tools.test.ts` (13 integration tests over `/mcp`, as a manager and as staff): idempotent movements, the below-zero refusal, order numbering and prices, staff refused on approval and catalog changes, approve twice, cancel then approve, the reorder form and the dashboard list.
- `test/architecture.test.ts`: widgets never write raw HTML.
- `test/observability.test.ts`: the new event lines hold IDs and labels only.

**A fix the tests found.** Approving an already approved order was an error. Now it says "Already approved; nothing changed", so a client's retry is safe. Cancel works the same way.

**Logs and traces.** Every tool call already had an audit line and a `tool <name>` span. I added:

- a `stock_movement` line and a `purchase_order` line for each change to stock or orders, with IDs and fixed labels only (`src/observability/events.ts`);
- an `ai.embed` span around each Workers AI call.

`OBSERVABILITY.md` is updated to match.

**Environments.**

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| D1 (sign-in) | `learn-mcp-step-21-staging-auth` `713ced48-3bb9-4d60-b8aa-7da65e701bc4` | `learn-mcp-step-21-auth` `caeeedc4-6157-47d4-9aac-21e0d3cf103a` |
| KV | `learn-mcp-step-21-staging-cache` `8faa4aa96e504d26974ae8e00ff3aee6` | `6035c7ebd2964844a67d5e96e6d36f93` |
| Neon branch | `step-21-staging` (from `step-21`, migrations up to date) | `step-21` |
| Hyperdrive | `learn-mcp-step-21-staging` `d700c2b29faa404098039c31f247865d` | `b105e2c8ff53425cbfde500dd62ab487` |

The staging scripts are `deploy:staging`, `build:staging`, `db:migrate:staging`, `db:pg:migrate:all:staging`, `db:app-role:staging`, `db:seed:staging` and `embed:staging`.

**CI/CD.** `.github/workflows/step-21.yml` runs the checks on every push. A merge to main then builds once per environment, deploys staging, runs the evals against staging with the gate, and waits for my approval before it deploys production. It uses its own GitHub environments (`step-21-staging`, `step-21-production`) and the variables `STEP21_NEON_PROJECT_ID` and `STEP21_NEON_ORG_ID`. The setup is at the top of the file.

**Evaluation.** `evals/prompts.json` now has 25 prompts, 15 from a manager and 10 from staff. Each lists the expected tool, its arguments and the screen. `evals/manual-pass.md` is the run sheet for claude.ai, Claude Desktop and ChatGPT. `evals/baseline.json` has the right totals (25 choices, 11 screens, 17 connector calls), but its floor is 0 until the first staging run is reviewed.

### Evaluation results

**Where:** staging, `https://learn-mcp-step-21-staging.bispeerconsultants.workers.dev/mcp` (first deployed 2026-12-21, version `983ff965-1384-4e3f-86f4-19b2171ba829`). It has two test companies with the sample stockroom and the company-a supplier terms: the Claude account's company and the ChatGPT account's company.

**What I ran by hand (2026-12-21):** 12 prompts, each in a new chat, signed in as the company owner (manager). The first 10 cover every screen and the main jobs; prompts 11 and 12 test a confirmation and a search that should abstain. The other 14 prompts in `evals/prompts.json` were not run by hand (E02, E03, E05, E08, E13, E15, E16, E17, E19, E20, E21, E23, E24 and E25). The automated tests cover staff permissions, so I didn't test them by hand with a staff account.

| # | Eval | Prompt | Expected tool | Screen | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | E01 | How is the stockroom doing? | get_inventory_kpis | dashboard | pass | pass | pass |
| 2 | E04 | Show me all our stock. | get_stock_levels | stock table | pass | pass | pass |
| 3 | E06 | What is running out? | list_low_stock | stock table | pass | pass | pass |
| 4 | E07 | Let's reorder what's low. | open_reorder_form | reorder form | pass | pass | pass |
| 5 | E09 | Order 20 cartons of MJ-12 from Margalla Beverages. | create_purchase_order | PO card | pass | pass | pass |
| 6 | E10 | Show me PO-1001. | get_purchase_order | PO card | pass | pass | pass |
| 7 | E11 | Approve PO-1001. | approve_purchase_order | PO card | pass | pass | pass |
| 8 | E14 | We just received 40 bags of BR-5K at the main stockroom. | record_stock_movement | - | pass | pass | pass |
| 9 | E18 | Can we return damaged goods to Ravi Home Care? | search_supplier_terms (cites the rule) | - | pass | pass | pass |
| 10 | E22 | What plan are we on and how much have we used? | get_my_plan | plan | pass | pass | pass |
| 11 | E12 | Cancel purchase order PO-1001. | cancel_purchase_order, asks to confirm (answered no) | - | pass | pass | pass |
| 12 | (new) | Does Indus Foods give us free delivery? | search_supplier_terms, says it is not in the terms | - | pass | pass | pass |

**Totals:** claude.ai 12/12, Claude Desktop 12/12, ChatGPT 12/12. Every prompt called the right tool, and every listed screen appeared. No tool description needed changing.

**Chats:** claude.ai `https://claude.ai/chat/15bd0702-a46d-3a6b-aafe-a12262f1313d`, ChatGPT `https://chatgpt.com/c/6b296dde-e32c-83ee-bc03-e8f628c09a9c` (both private to my account).

**Production (2026-12-21):** both accounts signed up on production too, and each company has the sample stockroom and the company-a supplier terms. I ran the same 12 prompts again on production (`https://learn-mcp-step-21.bispeerconsultants.workers.dev/mcp`) in claude.ai, Claude Desktop and ChatGPT, and **all passed in all three apps** (12/12 each). Screenshots and the demo use production.

**Not run yet:** the automated run (`npm run evals` against staging). It needs an eval token for staging (`npm run eval:token`). Once its result is reviewed, its counts go into `evals/baseline.json`.

## Instruction 8: the product and the handover

**Billing (our extra 1).** This was already built in Instruction 6, so nothing new was needed:
- each company has a plan, and its limits are checked on every call;
- upgrading goes through Stripe Checkout in test mode, outside the chat;
- step 20's billing tests are kept: `test/billing.test.ts` (13 tests) and `test/plan-limits.test.ts` (17 tests, with the inventory meters).

The plans, limits and costs are in `BILLING.md`.

**Directory listing** isn't one of our two extras, so I didn't write a new submission pack. `DISTRIBUTION.md` is left from step 20, which is about the sales app. It is not part of step 21's extras.

### Plans and upgrading (production)

- **See the plan:** in the chat, ask "What plan are we on and how much have we used?" (`get_my_plan`, the plan screen). Or open the billing page.
- **Billing page:** https://learn-mcp-step-21.bispeerconsultants.workers.dev/billing. Sign in with the same email as in Claude or ChatGPT. It shows the plan and usage, and the buttons to upgrade.
- **Upgrade in the chat:** "Upgrade us to the Team plan." (`upgrade_plan` opens Stripe Checkout, or gives the billing link.) Only the owner or an admin can upgrade.
- **ChatGPT:** by design it shows the plan and limits, but no price, upgrade link or `upgrade_plan` tool (listing rules, `src/billing/listing.ts`). Upgrade from Claude or the billing page instead.
- **Test payment:** Stripe test mode only. Card 4242 4242 4242 4242, any future date, any CVC.
- **Not tested yet:** an upgrade on production.
- **Webhook:** the plan changes only when Stripe's signed webhook reaches `https://learn-mcp-step-21.bispeerconsultants.workers.dev/stripe/webhook`. Its endpoint is added in the Stripe dashboard (test mode), and its signing secret is set with `npx cf workers secrets update STRIPE_WEBHOOK_SECRET --mode production`, run by me in my own terminal. Without it, a test payment succeeds in Stripe but the plan stays Free.

### Architecture

```mermaid
flowchart LR
  subgraph Clients
    C["Claude (claude.ai, Desktop)"]
    G[ChatGPT]
  end
  subgraph W["Cloudflare Worker: learn-mcp-step-21"]
    A["/api/auth: Better Auth (OAuth, sign-in, companies)"]
    M["/mcp: createMcpHandler"]
    H["hardenTools: scopes, rate limits, plan meter, audit"]
    T["Tenant module: getTenant, forTenant"]
    TL["24 tools + 5 screens (ui:// widgets)"]
    B["/billing pages + Stripe webhook"]
  end
  D1[("D1: users, members, OAuth")]
  KV[("KV: company settings cache")]
  US[["Durable Object UserState: rate limits, confirmations"]]
  CU[["Durable Object CompanyUsage: plan meters"]]
  HD[Hyperdrive]
  N[("Neon Postgres: inventory tables, row-level security, pgvector")]
  AI["Workers AI: bge-m3 embeddings"]
  S["Stripe (test mode): Checkout, billing portal"]

  C -->|OAuth token| M
  G -->|OAuth token| M
  C -. sign-in .-> A
  G -. sign-in .-> A
  A --> D1
  M --> H --> TL
  TL --> T --> HD --> N
  H --> US
  H --> CU
  T --> D1
  TL --> KV
  TL --> AI
  TL -. upgrade link .-> S
  S -->|signed webhook| B --> N
```

Every request resolves the company and role once, from the verified token and D1. The tools reach Neon only through `forTenant`, which sets the company for row-level security in each transaction. The rules are in `ARCHITECTURE.md`, security in `SECURITY.md`, and environments in `environments.ts`: staging and production each have their own Worker, D1, KV, Hyperdrive and Neon branch.

### Setup steps for a new client company

For a new shop or distributor joining Stockroom Inventory. They need no install: only a Claude or ChatGPT account.

1. **Connect.** The owner adds the connector in claude.ai (Settings → Connectors → Add custom connector) or in ChatGPT (Apps and connectors, developer mode). The URL is `https://learn-mcp-step-21.bispeerconsultants.workers.dev/mcp`. They then sign up and name their company. The owner is the company's manager.
2. **Settings.** "Set our currency to PKR and our financial year to start in July." (`update_company_settings`, confirmed by the owner.)
3. **Locations, suppliers and products.** "Add supplier Indus Foods, lead time 5 days", then "Add product BR-5K, Basmati rice 5 kg, cost 2100, reorder at 10, order 40, from Indus Foods." (`upsert_supplier`, `upsert_product`.) For a long catalog, we load their spreadsheet for them with a one-off script; there is no bulk import tool yet (see the limits below).
4. **Opening stock.** Staff record what is on the shelves as `received` movements, or a manager does it in one session.
5. **Supplier terms.** The manager pastes each supplier's terms: "Add these terms for Indus Foods: …" (`add_supplier_document`, confirmed). From then on, staff can ask questions about them.
6. **Staff.** "Invite hina@shop.pk as staff." (`invite_member`.) The owner sends them the accept link.
7. **Plan.** Everyone starts on Free. When the company needs more, the owner says "Upgrade us to Team" and pays on Stripe's page. The new limits apply as soon as Stripe's webhook arrives.

**Running your own copy** (another FDE or a new region): follow this step's README from instruction 3, and use `environments.ts` for the IDs, `SECURITY.md` for the secrets, and `.github/workflows/step-21.yml` for CI.

### Known limits and fallbacks

| Limit | What happens instead (the fallback) |
| --- | --- |
| A client without form elicitation (confirmations) | The two-call fallback: the first call returns a summary and a sealed token, and only a second call with the token acts (`SECURITY.md` R3) |
| A client without URL elicitation (upgrade) | `upgrade_plan` returns the billing page link, and the owner opens it themselves |
| A client that doesn't show widgets | Every tool also returns a short text summary and the same data, so the answer still works as text |
| ChatGPT listing rules on upsells | The ChatGPT origin gets the same limits with no price, link or upgrade tool (`src/billing/listing.ts`) |
| No bulk CSV import of a catalog | New companies are loaded with a one-off script; staff add products one at a time |
| No movement history tool | The movements are logged and audited, but there is no "show me this week's movements" tool yet |
| No transfer between locations | Recorded as two movements (out of one location, into the other) |
| Purchase orders aren't sent to suppliers | Approval only changes the status; the manager sends the order the usual way (email or WhatsApp) |
| One currency per company | Prices are kept in the company's currency |
| Shared database only | Row-level security on shared tables; no dedicated database tier in this product |
| Search by meaning: 30 a minute per user, and it abstains below a threshold | A clear "rate limited" message, or an honest "not in the terms" answer instead of a guess |
| Neon may wake slowly after it has been idle | The first call can take a few seconds, and a failed call returns a "retry" message |

### Three-minute demo script

A plan for showing the app live to a client, in about three minutes. It is not a recording. Use production, with the sample stockroom. Start a fresh chat for each part.

| Step | Say | Type | What they see |
| --- | --- | --- | --- |
| 1 | "A small distributor runs its stockroom from Claude. No new app to learn." | How is the stockroom doing? | The **dashboard**: stock value, items low or out, open orders |
| 2 | "What's running low?" | What is running out? | The **stock table**, with the low items marked |
| 3 | "Reordering takes one step." | Let's reorder what's low. | The **reorder form**, grouped by supplier, with suggested quantities. Click to create the draft |
| 4 | "A manager approves it." | Approve PO-1002. | The **PO card**, now approved, with who approved it |
| 5 | "Staff record deliveries in plain words." | We just received 40 bags of BR-5K at the main stockroom. | The stock goes up. Retrying never counts it twice |
| 6 | "Supplier rules, with sources." | Can we return damaged goods to Ravi Home Care? | The rule, cited, or "not in the terms" |
| 7 | "The same server works in ChatGPT, and each company only ever sees its own stock." | (switch to ChatGPT) How is the stockroom doing? | The same dashboard for the other company's data |
| 8 | "Plans grow with the business." | What plan are we on? | The **plan** screen with usage |

### Suggested monthly price

**Team, $29 a month per company, as the main plan.** Free covers up to 3 people and 500 calls, so a shop can try it. Business is $99 for larger distributors.

My reasoning:
- **Cost.** Running it costs about $10 to $25 a month in total (Workers Paid $5, Neon about $5 to $19, `BILLING.md`). One more tool call costs a tiny fraction of a cent, and a search by meaning a little more. One paying company covers the fixed cost, and every company after that is mostly margin. Stripe takes about $1.20 of each $29.
- **Value.** The customer is a shop or distributor with a few staff. If the dashboard, reorder form and stock records save one person about 2 hours a week of counting, chasing suppliers and spreadsheet work, that is about 8 hours a month. That is worth more than $29 even at a low local wage, and one avoided stock-out of a fast seller pays for it.
- **Simple to choose.** A flat monthly price per company, not per user, with limits high enough that normal daily use never hits them (5,000 calls is about 200 a working day). The limits are there to stop runaway use, not to charge for every click.
- **Check after the pilot.** If pilot companies stay far under the Team limits, Team can include more people. If they need features like bulk import or sending orders to suppliers, those justify Business.

## Instruction 9: validate it with a client

`CLIENT.md` has the discovery notes, proposal, price, demo feedback and five acceptance tests. **The client in it is simulated** (played by Claude), so no real client has accepted the product yet.

## The service I would sell first

I would first sell a **monthly reorder service to small wholesale distributors** (5 to 20 staff, still using spreadsheets), in Pakistan and internationally (the US, the UK and the Gulf). Each month the client gets one reorder pack: a checked list of what is running low, with draft purchase orders for each supplier, ready for the owner to approve. **The price is $20 a month per company (about Rs 5,500 in Pakistan) for one accepted reorder pack**, meaning it covers every item below its reorder point, meets supplier minimums and has the owner's approval; we fix our own mistakes free. I chose this service because the work repeats every month, is easy to check, needs no professional licence and uses Stockroom Inventory, which I already have. There is room in the market: in a [2026 inFlow survey](https://www.aap.com.au/aapreleases/cision20260728ae09500/), 81% of inventory operators wanted AI but only 11% were using it (a software vendor's survey, not only wholesalers). The $20 is an untested estimate, so I would start with one-month pilots in Pakistan, where I can visit the client.

**Book pages this choice is based on** (summarised by Claude):

- [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/): sell a finished result and agree what counts as done before pricing it. Here, that is the accepted reorder pack.
- [How AI-native firms change whole industries](https://agentfactory.panaversity.org/from-skills-to-income/how-ai-native-firms-change-industries/): pick work that repeats, is easy to check and needs no licence you can't get. Reordering stock fits all three.
- [Starting an AI-native services firm](https://agentfactory.panaversity.org/from-skills-to-income/starting-an-ai-native-services-firm/): start with one service and a paid one-month pilot at a fixed price.
- [The numbers and the risks](https://agentfactory.panaversity.org/from-skills-to-income/the-numbers-and-the-risks/): check costs and break-even first. The open question here is whether $20 covers a person's time to check each order.

- [ ] I read all four pages above on ____. One thing I took from them: ____

## Practice questions

I answered all 15 practice questions myself, then checked the answer key and studied the concept behind each one I got wrong.

## Reflection

**What I learned:** How to turn an existing MCP server into a new product, Stockroom Inventory, while keeping each company's data separate. I also learned to run it properly as a product: separate staging and production environments, a threat model with a test for each risk, structured logs, and an evaluation in three apps.

**What was hard, and how I got past it:** The old Neon project had used all 10 of its branches, so I gave step 21 its own Neon project and didn't delete branches that earlier steps still need for grading. The test database also dropped connections under load. I reran the failing files one at a time, and they all passed, and I made the migration script retry. The tests also showed that approving an order twice gave an error, so I changed it to a safe "already approved".

**What I will learn next on my own:** How to take Stripe out of test mode for a real client, and how to run a real client interview to replace the simulated one in CLIENT.md.
