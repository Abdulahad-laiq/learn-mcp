# Step 21 notes: Stockroom Inventory (capstone design)

This is the agreed design for instruction 2. No code has been written for it yet. Instruction 3 starts the build.

## Assumptions about the client (correct these if they are wrong)

These are my assumptions, because we skipped the client interview to save time. Change any that don't fit and the design will follow.

- **Who:** a small distributor or retailer with 1 to 3 stockrooms, 5 to 20 staff, about 500 to 5,000 products (SKUs) and 10 to 50 suppliers.
- **Today:** stock is tracked in a spreadsheet. Reordering is done by memory or a weekly walk-round. Purchase orders go out by email or WhatsApp.
- **Users:** **staff** check stock, record stock movements (received, sold, adjusted) and draft reorders. **Managers** also approve and send purchase orders, edit products and suppliers, and change settings.
- **Pain:** running out of best-sellers, over-ordering slow items, and nobody remembering each supplier's terms (minimum order, lead time, returns).
- **Selling model:** sold to many small companies at a monthly price, so self-serve plans make sense rather than one invoiced build.
- **Clients:** staff use claude.ai, Claude Desktop or ChatGPT. Nobody needs a separate web app.

## Tenants and roles

- One **company** (Better Auth organization) is one tenant. The company comes only from the verified token (step 7's tenant module). There is no switch-company tool, and no tool takes a company or user ID as input.
- Roles stored by the organization plugin: `owner`, `admin`, `member`. The app maps them to **manager** (`owner`, `admin`) and **staff** (`member`). Membership and role are re-checked on every request, so a removal or demotion works on the next call.
- New D1 database for sign-in: `learn-mcp-step-21-auth`. All step-21 resources get their own `learn-mcp-step-21-*` names (KV, queues), never step 20's.
- Shared tier only: shared tables with row-level security. The dedicated-database enterprise tier is an extra we leave out (see below), but the tenant router stays so it could be added later.

## Neon tables (3NF)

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

## Tools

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

## Widgets (screens in the chat, Core)

React MCP Apps widgets, bundled into self-contained `ui://` resources. They follow the host's theme and keep payloads small. Reused from the step 19 and 20 widget build where possible.

| Widget | Shown by | Reuses |
| --- | --- | --- |
| Stock table | `get_stock_levels`, `list_low_stock` | `table.html` |
| Reorder form | `open_reorder_form` (submits to `create_purchase_order`) | `form.html` |
| Purchase-order card | `get_purchase_order`, after `create_purchase_order` and `approve_purchase_order` | new, built from `report.html` |
| KPI dashboard | `get_inventory_kpis` | `kpi-card.html` and `chart.html` |
| Plan card (extra 1) | `get_my_plan` | `plan.html` |

Tool and widget descriptions say which intent each one is for ("how much X do we have" means the stock table, "what should we reorder" means the reorder form, "how are we doing" means the KPI dashboard), so the model picks the screen.

## Core rows: how each is met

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

## Extras we chose (exactly two)

### Extra 1: Self-serve plans and billing (step 20)

- **Need:** Stockroom Inventory is sold to many small companies, so each one has to be able to start on a free plan and upgrade without Stockroom invoicing them by hand.
- **Why something simpler isn't enough:** a single price invoiced by hand doesn't scale to many small customers, and without usage limits checked on every call, a free company could use as much Workers AI and Neon as a paying one.
- **Running cost:** Stripe takes a fee per payment (no monthly fee in test mode or at low volume). The usage counters add one small Durable Object or KV read and write per call, which stays well inside the Workers paid plan's included requests. The plans are already built in step 20, so building this costs little.

### Extra 2: Search by meaning over supplier terms (step 8)

- **Need:** staff keep asking "what's the minimum order for this supplier?", "can we return damaged stock?", "what's the lead time?". The answers are in supplier PDFs and emails that nobody remembers.
- **Why something simpler isn't enough:** keyword search misses questions asked in different words from the document ("send back" against "returns"), and an answer without a citation can't be trusted for a purchase decision. pgvector cites the document and line, or abstains below a threshold, and a question set in CI measures it.
- **Running cost:** embeddings with `@cf/baai/bge-m3` on Workers AI cost a fraction of a cent per document and per search at this size. The passages fit in the same Neon database under the same row-level security, so there is no extra database to pay for.

## Extras we left out (one line each)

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

## Open questions for later instructions

- New Neon branch `step-21` in the existing project, or a new project? (The README allows either.)
- The step-20 code that is not needed (sales tools, reports Workflow, Tasks, Events, Queues, skills) gets removed in instruction 3, keeping auth, tenancy, billing, embeddings, widgets and the test setup.

Answered: a new Neon project `learn-mcp-step-21` with branch `step-21` (the old project had no room for another branch), and the sales code was removed in instruction 3.

## Instruction 4: what was built

**Schema (migration `db/migrations/0020_stockroom_inventory.sql`).** It drops the sales tables and the demo-sales `staging` schema, and creates `locations`, `suppliers`, `products`, `stock_levels`, `stock_movements`, `purchase_orders` and `purchase_order_lines`. Differences from the plan above:

- Money is `numeric(10,2)` / `numeric(12,2)` (`unit_cost`, `min_order_value`), as in the earlier steps, instead of whole cents.
- The supplier terms reuse step 8's `policy_documents` and `policy_passages` tables (same columns, same policies) rather than new `documents` / `passages` tables, so `npm run embed` and the retrieval eval keep working unchanged.
- The connector role can only add to `stock_movements` (no update or delete) and can never delete a purchase order (it is cancelled instead).
- An approved purchase order must name its approver (a CHECK constraint).

**Sample data.** `seed_inventory_demo(org)` gives a company two locations, three suppliers, twelve products (four of them low) with opening stock and the movement behind each level, and a draft `PO-1001`. The migration runs it for the two sample companies `org_sample_alpha` and `org_sample_beta`. `npm run db:seed -- --email you@example.com` gives your own company the same.

**Tools (13 new).** `find_products`, `get_stock_levels`, `list_low_stock`, `list_suppliers`, `get_inventory_kpis`, `record_stock_movement`, `upsert_product`, `upsert_supplier`, `create_purchase_order`, `get_purchase_order`, `list_purchase_orders`, `approve_purchase_order` and `cancel_purchase_order`, with queries in `src/inventory/queries.ts`. `search_sales_policy` and `add_policy_document` became `search_supplier_terms` and `add_supplier_document`. `open_reorder_form` and the widgets come in instruction 5. `find_products` tries name and SKU first, then the catalog by meaning, and says "no such product" rather than guess.

**Search and evals.** `policies/company-a` and `company-b` now hold supplier terms (three suppliers each), and `evals/retrieval.json` has six questions per company (five answerable, one to abstain on) plus three questions that name a SKU.

**Tests.** `test/tenancy/cross-tenant.test.ts` now attacks with every inventory tool in both directions (A and B both on the shared tier), including the other company's SKU, supplier, `PO-9001` (both companies have one), idempotency key and supplier terms. `test/schema.test.ts` checks the new constraints, and the RLS matrix covers every new table. The dedicated-tier tests were removed because Stockroom Inventory has no enterprise client yet; the router still refuses a dedicated company with no database. Step 20's "large share of the plan" tests went with the sales reports; instruction 6 decides the metered actions.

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
- **Still to do.** `evals/baseline.json` and the old `evals/*-results.md` files are still from the sales app. They get re-recorded with a real model run (`npm run evals`, `npm run evals:dashboard`) in instruction 8.

## Instruction 6: the two extras

**Extra 2, search by meaning (step 8).** This was already complete from instruction 4, and needed nothing more. It covers:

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
