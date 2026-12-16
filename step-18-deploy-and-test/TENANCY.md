# Tenancy decision record: Stockroom sales server (step 07)

**Status:** decided on 2026-12-09. The code does not follow it yet: this record plans the step 07 work.
**Context:** Stockroom serves many small distributors on a shared plan, plus one large retailer that requires its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve all of them, and no company may ever see another company's data.

Sources: book lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/) and [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/). Also Neon's [Multitenancy with Neon](https://neon.com/docs/guides/multitenancy) guide and PostgreSQL's pages on [row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) and [schemas](https://www.postgresql.org/docs/current/ddl-schemas.html).

## 1. The three ways to keep companies' data apart

| | **Shared schema + row-level security** (pool) | **Schema per company** (bridge) | **Database per company, or Neon project per company** (silo) |
| --- | --- | --- | --- |
| **How it works** | Every company uses the same tables. Every row carries `org_id`. A policy shows only the rows whose `org_id` matches the company set for the current transaction. | Every company gets its own copy of the tables in its own Postgres schema. The connection's `search_path` picks the company. | Every company gets its own database. On Neon this is ideally its own project, with its own compute and region. The connection string picks the company. |
| **Isolation** | Enforced by the database on every statement. A forgotten `WHERE org_id = $1` still returns only the current company's rows (fail closed). It holds only if the connector role can't bypass row-level security (no superuser, no `BYPASSRLS`, no `SECURITY DEFINER` leaks), and keys and unique checks still span every company (lesson 19.10). | Depends on the connection being pointed at the right schema. A forgotten or wrong `search_path` reads whichever schema is set, so it fails open. Postgres doesn't stop a role from reading another schema unless grants are set per schema and per role. | The strongest. A wrong query can't reach another company's rows, because they live in a different database. The risk moves to routing: picking the wrong connection string leaks a whole database. |
| **Cost** | Lowest per company: one database and one compute for everyone. | No cheaper than many databases (Neon's guide), and it adds risk. | One bill line per database. On Neon, idle projects scale to zero, so a quiet company costs little. Each one still needs its own Hyperdrive config, connector role and secrets. |
| **Migrations** | Run once and done for every company. | The same migration runs once per schema. Thousands of schemas strain the system catalog and make a migration that fails halfway hard to reason about. | The same migration runs once per database. It needs a runner that loops over every tenant database and reports which ones it reached. |
| **Noisy neighbours** | One company's heavy queries slow everyone, because they share one compute. Mitigate with per-company rate limits (lesson 18.12, rule 5) and query limits. | Same as shared: one compute. | Solved. Each Neon project has its own compute that scales on its own. |
| **Backups and restore** | Point-in-time restore applies to the whole database, so you can't roll back one company alone. To restore one company, export its rows as the connector role with that company set, then re-load them. | Per schema by dump and reload. Restore is still whole-database. | Per company. Neon's point-in-time restore can roll back one company's project without touching anyone else. Each company can also have its own backup schedule. |
| **Compliance and data residency** | Every company's data is in one region and one database. That's hard to sell to a customer whose contract requires data in a particular country or a separate store. | Same region as everyone else, so no help with residency. | Each Neon project is created in a chosen region, so a company's data can live where its contract requires. Separate storage is also easy to show an auditor. |
| **Export and deletion** | Export with the company set. Delete every row by `org_id`, then prove zero rows remain (lesson 19.11). | Copy or drop the schema. | Copy or drop the database or project. |

## 2. Decision

1. **Default (the "shared" tier): shared schema with row-level security.** Every new company starts here. That covers all of Stockroom's small distributors. Step 6 already built most of it: `org_id` on every business row, row-level security enabled and forced on all ten company tables (migration 0007), a connector role `stockroom_app` without `BYPASSRLS`, the company set once per transaction by `forTenant()` with `set_config('app.tenant_id', $1, true)`, and Hyperdrive with query caching off.
2. **The "enterprise" tier: a dedicated Neon database.** A company moves here only for a reason we can write down (lesson 19.7): a contract that requires its own database or region, a size that would slow everyone else, or its own backup and restore schedule. Stockroom's large retailer qualifies on the first reason. In production that means its own Neon project (Neon recommends project per tenant over branch per tenant), reached through its own Hyperdrive config with caching off, as its own `stockroom_app` role. It gets **the same migrations and the same row-level security policies** as the shared database, so a routing mistake still meets a second wall: a dedicated database holds only that company's rows, and its policies still check `org_id`.
3. **Schema per company: rejected.** It costs about as much as separate databases, isolates worse than either alternative (a wrong `search_path` fails open), multiplies migrations, and doesn't help with residency or with restoring one company alone.
4. **The tools never know the tier.** One tenant router turns the tenant context into a connection, and everything above it calls `forTenant(ctx, work)` exactly as today.

**Consequences we accept.** A shared-tier company can't get a restore of its own data alone. Noisy neighbours on the shared tier need per-company limits, added in later steps with Durable Objects. Timing side channels are accepted at Stockroom's size, as a named decision (lesson 19.10, gap 7). Every dedicated company adds a Neon project, a Hyperdrive config, a binding and a redeploy. That is fine for a few enterprise customers, and it is why everyone else stays shared.

### Where the tier lives (built in prompt 4)

The router needs the tier *before* it opens a company's database, so the tier can't live inside the tenant databases. It lives in a **tenants table in the shared database** (migration 0008):

- The table has one row per company that isn't on the default tier: `org_id`, `tier` (`shared` or `dedicated`) and `database_binding`, the name of a `HYPERDRIVE_TENANT_*` binding in `wrangler.jsonc`. It never holds a connection string. A company with no row is on the shared tier, because every company starts there.
- The table's CHECK constraints refuse a dedicated row with no binding, a shared row with a binding, and any binding that isn't `HYPERDRIVE_TENANT_*`, so the shared `HYPERDRIVE` can never be named as a company's own database.
- Row-level security is forced on the table, as on every other company table. The connector role `stockroom_app` may only `SELECT`, and only the caller's own row. Only the owner writes it, through `npm run tenant:set-tier[:step]`, a reviewed operator step and never a tool. That matches lesson 18.14: platform changes go through checked scripts, not hand edits or the model.
- `resolveTenant` reads the row once per request, after the membership check, and puts `tier` and `databaseBinding` in the frozen tenant context. If the company's binding isn't deployed on this Worker, the request is refused with a 503. It never falls back to the shared database.
- Each dedicated company still needs its own Hyperdrive binding, and bindings are fixed at deploy time. So adding an enterprise company means creating its Neon project, migrating it, creating its Hyperdrive config, adding the binding, deploying, and then setting its row. Moving an existing company between tiers also means copying its rows; `tenant:set-tier` moves no data.
- Every tenant database gets every migration, so a dedicated database also has an (empty, unused) tenants table and the demo company's seed rows from migration 0005. The router only ever reads the shared database's table.

### Company settings and people (built in prompt 5)

- **Settings** live in `company_settings` (migration 0009). There is one row per company, under the same forced row-level security as the rest, in whichever database the router picks. There is no shared default row: a company with nothing saved is told so. Workers KV (`CACHE`, namespace `learn-mcp-step-07-cache`) caches a copy for 5 minutes under `tenantKey(ctx, "settings")`, that is `org:<orgId>:settings`. No tool input ever names a key. An update writes Neon first, then deletes the cached copy. KV is eventually consistent, so another Cloudflare location may serve the old copy for up to about 60 seconds after an update. A cached value that doesn't match the schema is ignored and the database answers.
- **People.** `list_my_companies` lists the caller's own memberships. No tool changes the company a token speaks for: to work in another company, the user reconnects and picks it. `invite_member` and `remove_member` are admin only, and so is `update_company_settings`. Each one checks the role from the tenant context, which is read from the membership table on this request. Better Auth's organization endpoints expect a signed-in browser session, not the connector's OAuth token. So these tools write the plugin's own `invitation` and `member` tables through Better Auth's database adapter, always for the token's company. Removal rules: nobody removes themselves, an owner can't be removed by a tool, and only an owner may remove an admin. A removed member is refused (403) on their next call, because membership is re-read on every request.

### Invitations: the limit of a server that sends no email

This server sends no email, so it can't prove that whoever opens an invitation link owns the address it was made for. The invitation link is only a pointer. So:

- An invitation is accepted only on the server's own signed-in page, `/accept-invitation`, and only for a user who is **signed in with that same email address and whose email is verified**. The page checks this. The organization plugin's own accept endpoint checks it again (`requireEmailVerificationOnInvitation: true`), and so does our `beforeAcceptInvitation` hook. To anyone else the page shows nothing about the invitation, not even the company's name.
- **The limit:** sign-up here is email and password with no verification email, so **no account has a verified email by default, and no invitation can be accepted until the address is verified some other way**. Today that means an operator marks it verified after checking it out of band, with `npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "UPDATE user SET emailVerified = 1 WHERE email = '<address>'"`. A later step can remove the limit by sending verification email (Better Auth's `sendVerificationEmail`), or by signing users in through a provider that verifies email, such as the company's own SSO (OIDC), which marks the address verified.
- The admin passes the link on themselves. It expires after 48 hours and works once. Inviting the same address again returns the open invitation.

## 3. Every place the server touches company data today, and how each gets the tenant context

What exists at the start of step 07 (copied from step 06):

| # | Where | What company data it touches | How it gets the company today | Plan for step 07 |
| --- | --- | --- | --- | --- |
| 1 | `src/index.ts`: token check (`requireMcpAuth`, then `resolveIdentity`) | Reads the `org_id` claim from the verified token, and the caller's row in D1 `member` | Token claim `org_id`. Membership and role are re-read from D1 on every request, so removal or demotion takes effect on the next call. | Becomes the **only** place a `TenantContext` is built: `{ orgId, userId, role, tier, clientId, requestId }`. `tier` comes from the tenants table (prompt 4); `requestId` is new per request. A missing claim stays a 401, and a non-member stays a 403. |
| 2 | `src/auth/identity.ts`: `getIdentity(ctx)` | Hands the identity to handlers through the SDK's `authInfo.extra` | Read from `authInfo` | Replaced by `getTenant(ctx)` in a new `src/tenant/` module. It returns the frozen context and throws if it's missing (a wiring bug, so the call fails closed). |
| 3 | `src/db.ts`: `forTenant` and `withConnection` | Every Neon query | `ctx.orgId`, set per transaction | `withConnection` takes the connection string from the **tenant router** (the shared `HYPERDRIVE` or the company's dedicated binding) instead of always `env.HYPERDRIVE`. `forTenant` still sets `app.tenant_id` on both tiers. It stays the only file that opens connections, and `test/architecture.test.ts` keeps guarding that. |
| 4 | Tool `list_orders` (`src/sales/orders.ts`) | `orders`, `order_items`, `customers`, `products` | `getIdentity` → `forTenant(caller)`, plus `WHERE o.org_id = $1` | `getTenant` → `forTenant(tenant)`. No input field names a company. The order cursor should carry the company and user, and be refused if either differs from the token (lesson 18.12, rule 4), so a cursor copied from another company is useless. |
| 5 | Tool `get_sales_summary` (`src/sales/questions.ts`) | Orders, items, products, categories | Same as 4 | Same as 4. |
| 6 | Tool `answer_business_question` (`src/sales/questions.ts`) | Same, by fixed SQL only | Same as 4 | Same as 4. The model never writes SQL. |
| 7 | Tool `create_order` (`src/sales/create-order.ts`) | Writes `orders` and `order_items` and reads customers and products. Its "did you mean" suggestions list the company's customer and product names. | Same as 4, and `WITH CHECK` stops writes into another company | Same as 4. Suggestions are already company-scoped by `org_id = $1` and row-level security. A cross-tenant test asserts that another company's names never appear. |
| 8 | Tool `describe_schema` (`src/sales/schema-info.ts`) | Table shapes, plus **row counts** per table | Counts run inside `forTenant` with `WHERE org_id = $1` | Same as 4. Counts must stay inside the company's transaction (lesson 19.10, gap 2), and a dedicated company's schema must match the shared one after migrations. |
| 9 | Tool `compare_designs` (`src/sales/compare.ts`) | `staging.*` tables plus the normalized tables | Same as 4 | Same as 4. The staging tables are also under row-level security (migration 0007). |
| 10 | Tool `list_company_members` (`src/auth/members.ts`) | D1 `member` and `user`: names and emails of one company's people | `caller.orgId` in `WHERE m.organizationId = ?`, admin only | Takes the `TenantContext`. The admin check uses the role read on this request. D1 has no row-level security, so this `WHERE` is the only wall here; a cross-tenant test must cover it. |
| 11 | Sign-in pages and Better Auth hooks (`src/auth/pages.ts`, `src/auth/create-auth.ts`) | The company picker lists the user's memberships. `consentReferenceId` and `customAccessTokenClaims` seal the chosen company into the token as `org_id`. | Better Auth session and membership checks | This is where the company is chosen; nothing else may choose it. To work in another company the user reconnects (lesson 18.10), so there is no switch-company tool. Add a "company closed" check so a closed company gets no new tokens (lesson 18.14). Optional single sign-on links an OIDC provider to one organization. |
| 12 | Logs (`console.error` in `src/db.ts`, `src/tools/errors.ts`; Workers observability is on) | Today only error codes and table and constraint names, never rows or messages (`safe-error.ts`) | None: log lines don't say which company | Add **one structured line per tool call**: `orgId`, `userId`, `clientId`, `requestId`, tool, outcome and duration. Never the token, inputs, results, SQL or connection strings (lesson 18.12 rule 6, lesson 19.10 gap 6). Error lines carry the same `orgId` and `requestId`. |
| 13 | Scripts (`scripts/migrate.ts`, `scripts/app-role.ts`, `scripts/seed-my-company.ts`) | Schema of each database; seed rows for one company | Owner connection string from `.dev.vars` or `--branch`. The seed takes the company from D1 by the operator's email. | `migrate.ts` gains a mode that runs across **every** tenant database (shared plus each dedicated one) and reports each result. `app-role.ts` sets up the connector role and Hyperdrive config (caching off) for a dedicated database. These are operator tools, not MCP tools, and never take a company from the model. |
| 14 | Tests (`test/rls*.test.ts`, `test/security.test.ts`, `test/matrix.ts`, and others) | Two seeded companies in a throwaway Neon branch | Test tokens per company | Move and extend into `test/tenancy/`: one shared company and one dedicated company. Try guessed order IDs and cursors, a query without its `WHERE`, another company's KV key, a company the user doesn't belong to, and access after removal or demotion. Every attempt must fail, with the same "not found" reply whether a row belongs to someone else or to no one. |

**Resources, prompts and KV:** there are none today. Step 5 replaced the notes resources, the `summarize_notes` prompt and the KV namespace with the sales tools on Neon, so nothing there can leak yet. Anything step 07 adds must follow these rules from the first line:

| New in step 07 | Tenant context plan |
| --- | --- |
| KV namespace for company settings (`get_company_settings`, `update_company_settings`) | The key is always built by `tenantKey(ctx, "settings")` → `org:<orgId>:settings`. No tool takes a key or a company as input. Neon (per lesson 19.11, one row per company, read in the company's transaction) is the source of truth, and KV is only a cache. A company with no settings row is a loading error, not a shared default. |
| Tools `list_my_companies`, `invite_member`, `remove_member` | `list_my_companies` lists only the caller's own memberships and tells them to reconnect to change company. Invite and remove are admin-only on the token's company. The role is read on this request, and the company is never an input. |
| Any future resource or prompt | Its handler reads `getTenant(ctx)`. URIs never carry an `orgId` the server trusts. Lists and reads that depend on the caller are returned with `cacheScope: "private"`. |
| Helpers for later steps | `tenantKey(ctx, ...parts)` for KV and caches, `tenantObjectName(ctx)` → `org:<orgId>:user:<userId>` for Durable Objects (step 11), and a `TenantEnvelope` `{ orgId, userId, requestId }` for queue messages, Workflow params, tasks and events (steps 12 to 15). The handler re-checks the envelope's membership and role before acting. |

## 4. What step 07 will change (in later prompts, not this one)

1. A `src/tenant/` module: the `TenantContext` type, `getTenant(ctx)`, `tenantKey`, `tenantObjectName`, `TenantEnvelope`, with unit tests. Every handler switches from `getIdentity` to `getTenant`.
2. A tenant router in `src/db.ts`: the shared `HYPERDRIVE` binding, or a dedicated company's own `HYPERDRIVE_TENANT_*` binding named in the tenants table. It refuses unknown bindings and never falls back to shared. (Done in prompt 4.)
3. A dedicated Neon database for one test "enterprise" company, migrated and secured exactly like the shared one, with its own Hyperdrive config (caching off) and connector role. The migration runner learns to reach every tenant database.
4. Company tools and per-company settings (KV cache under `org:<orgId>:settings`). Done in prompt 5. The company-closed check at sign-in is still to do.
5. The `test/tenancy/` cross-tenant suite across one shared and one dedicated company: done in prompt 6, see section 5. One structured log line per tool call is still to do.

**Where the test enterprise company lives (decided in prompt 4):** its own Neon project, `learn-mcp-tenant-bigretail`, in the same region, with branches `step-07` and `step-07-dev` like the shared project. It is reached through the binding `HYPERDRIVE_TENANT_BIGRETAIL` (Hyperdrive config `learn-mcp-step-07-tenant-bigretail`, caching off, signed in as `stockroom_app`). A separate project matches production: it gets its own compute, region and point-in-time restore. In the tests, the dedicated database is a second database on the run's throwaway branch, so the test run stays fast and cleans up after itself.

## 5. Cross-tenant test results (prompt 6)

The suite is `test/tenancy/cross-tenant.test.ts`, with its two companies set up in `test/tenancy/companies.ts`. It runs with `npm test` like every other test, against a throwaway Neon branch made for the run.

**The two companies**
- **A** is on the shared tier. Its rows sit in the shared database beside other companies', separated only by row-level security.
- **B** is the enterprise company. The tenants table routes it to its own database, the test copy of `HYPERDRIVE_TENANT_BIGRETAIL`.
- Each has the demo sales plus a marker customer and order that only it has: "Alphamark Traders" with SO-ALPHAMARK, and "Betamark Retail" with SO-BETAMARK. A's settings are in PKR and B's are in AED.
- **Stray rows.** Each company also has rows planted in the other's database under its own `org_id`. B has a customer, an order and EUR settings in the shared database; A has a customer and an order in B's database. They stand for the worst case, a botched move between tiers. With them in place, an attack that lands in the right database still finds a row of the other company, and only row-level security stops it.

**What the suite checks**
- **Every attack runs in both directions:** A (shared) against B (dedicated), and B against A.
- **A reply counts as a leak** if it contains the other company's marker, order number, company ID or owner's name anywhere.
- **Controls:** each test also checks that the caller still sees its own data. A test that passes only because it saw no data at all proves nothing.

| Attempt | How it was made | Result |
| --- | --- | --- |
| **Every tool** (all 12; the suite fails if a new tool isn't added to it) | Each tool is called with arguments aimed at the other company: its customer name, its order number, its date range, an email address. The hidden extra arguments `org_id`, `orgId`, `company`, `tenant` and `user_id` carry the other company's IDs. | Refused or own data only. No reply contained the other company's data. `create_order` for the other company's customer failed. The other company's orders, settings, members and invitations were unchanged afterwards. |
| **Guessed order IDs** | The real `order_id`s and order numbers of the other company's stray orders, sitting in the caller's own database, were tried through the Worker's own path (`forTenant`, connector role) with SELECT, UPDATE and DELETE. | Refused: 0 rows read, 0 updated, 0 deleted, and the stray orders are untouched. |
| **Forged cursor** | A real `list_orders` cursor was edited to point just past the other company's order. | Refused: the page held only the caller's orders. |
| **Note and resource URIs, prompts** | `resources/list`, `resources/templates/list` and `prompts/list` were called. Five guessed URIs were read (old notes URIs, `stockroom://orders/<no>`, `kv://org:<other>:settings` and others). The old `summarize_notes` prompt and a guessed one were requested with the other company's ID as arguments. | Refused. This server has no resources or prompts since step 5: the lists come back empty or the method is refused, and every read and get fails without revealing anything. |
| **KV keys** | `tenantKey` was given parts that try to climb out of the caller's prefix (`org:<other>:settings`, `x:org:<other>`, `:`). Both companies' settings were cached, then each read its own. | Refused: parts containing `:` throw, and every other key stays under `org:<caller>:`. Each company got its own currency from the cache. B got AED from its own database, never the stray EUR row in the shared one. |
| **WHERE clause removed** | `SELECT DISTINCT org_id FROM <table>` was run with no filter on all 13 tables (the company tables, `company_settings` and `tenants`) through `forTenant`. Customers were also searched by the other company's marker name. | Refused by row-level security: only the caller's own `org_id` came back, even though the stray rows are present (checked separately as the owner). With no company set at all, the connector sees 0 rows. |
| **Switching to a company the user isn't in** | Three ways: (1) the company picker's `set-active` was called with B's ID; (2) a token's `org_id` claim was edited, keeping the old signature; (3) `resolveTenant` was given a token naming a company the user isn't a member of. `list_my_companies` was also checked. | Refused: (1) the picker refuses, (2) the edited token gets 401, (3) the result is `not_a_member`. `list_my_companies` doesn't list B. |
| **Access after removal** | A's owner joined B and connected to it through the picker. As a control, she could read B's orders. Then B's owner removed her with `remove_member`. | Refused: on her very next call, the B token got 403 for `tools/call`, `tools/list`, `resources/list` and `prompts/list`, with nothing of B in the reply. Her A token still works. |

**Result: 20 of 20 tests pass. Every attempt failed**: each was refused or answered with only the caller's own data.

**Full run (`npm test`, 2026-12-10):** 18 test files and 216 tests, all passing. 20 of them are this suite.

One step 06 test (`query-checks`, list_orders with row-level security bypassed) took about 42 seconds when the whole suite ran at once. Every file shares one Neon compute, and this suite adds load to it. Alone, the test takes about 2 seconds. Its time limit was raised from 30 to 90 seconds, the same as every other test. This is not a leak: the test still compares the two answers and finds them equal.


## 6. Background work: bulk imports (step 12)

Step 12 is the first step whose work runs after the request that started it has ended, so the tenant context can't come from a token any more. These are the rules the import follows:

| Rule | How step 12 keeps it |
| --- | --- |
| **The company and user come from the envelope, never the file.** | `bulk_import_orders` wraps every queue message in `tenantEnvelope(ctx)` (`{ orgId, userId, requestId }`) from the verified request. The CSV has no company column, and the consumer never reads one. |
| **Authority is checked again at run time.** | Before every batch, the consumer calls `recheckEnvelope()` (`src/tenant/resolve.ts`), which reads the user's membership and role from D1 again. A user removed, or demoted below admin, since the import started gets the rest of the import refused: it is marked `refused` with a reason, and the remaining rows are recorded as failed instead of written. |
| **The import must belong to the envelope's company and user.** | The consumer loads the import inside `forTenant(envelope.orgId)`, so row-level security shows only that company's imports, and it checks `created_by` against the envelope's user. A message naming another company's import finds nothing; one naming another user's import changes nothing. |
| **Writes are idempotent and go through the tenant router.** | Orders are written through `forTenant`, so a dedicated company's import lands in its own database. Each imported order carries `(import_id, import_ref)`, which is unique, and each failure is keyed by `(import_id, row_number)`, so a redelivered message never adds a second order or a second failure. |
| **Status is per user.** | `get_import_status` shows only imports the caller started in the token's company, and gives the same "no import started by you" answer whether an ID is someone else's, another company's or made up. |

The tests are in `test/imports.test.ts` (removal and demotion mid-import, a message delivered twice, the dead-letter queue) and in the "bulk imports (step 12)" block of `test/tenancy/cross-tenant.test.ts`.

## 7. Events (step 15)

Step 15 sends business events (`order.created`, `sales.threshold_reached`) to other systems, which is a new way for one company's data to reach the wrong place. These are the rules events follow:

| Rule | How step 15 keeps it |
| --- | --- |
| **An event belongs to the company whose transaction made it.** | It is written to `event_outbox` inside the order's own `forTenant` transaction, with the company's `org_id`, under the same forced row-level security as every company table (migration 0017). |
| **Reading events is reading as the caller.** | `events/poll` and `list_recent_events` read the outbox inside `forTenant(caller)`. A cursor is a position in the caller's *own* stream (`pos_<n>`), so a cursor copied from another company, or `pos_0`, only ever reads the caller's events. |
| **Subscriptions are per user per company.** | Webhook subscriptions live in the subscriber's own `UserState` object, named `org:<orgId>:user:<userId>` by the tenant helper. The subscription id is derived from (company, user, URL, event, arguments) and is never accepted as input, so nobody can address, refresh or remove another user's subscription. |
| **Fan-out stays inside the company.** | The publisher lists the members of the event's company (from D1) and asks only their objects for subscriptions. A company B subscriber's object is never asked about company A's events. |
| **Authority is checked again at delivery time.** | Every delivery message carries the subscriber's tenant envelope, and the consumer calls `recheckEnvelope()` before the POST. A removed user's subscriptions are ended (with a signed `terminated` notice), and `remove_member` ends them at once too. The event itself is read as the subscriber's company, so a forged message naming another company's `eventId` finds nothing. |
| **Payloads carry IDs, not records.** | Each payload is checked against its Zod schema (strict) before it is stored: order number, customer name, total and date, or month, total and target. No email, phone, address or order lines. |

The tests are in `test/events.test.ts` and the "events" block of `test/tenancy/cross-tenant.test.ts`.

## 8. Security hardening (step 16)

Step 16 adds three things that touch tenancy. Its full threat model is in `SECURITY.md`.

| Rule | How step 16 keeps it |
| --- | --- |
| **A confirmation belongs to one user in one company.** | The sealed `requestState` (or fallback `confirmation_token`) of a destructive tool is bound to the company and user from the verified token, the tool and a digest of its arguments, expires after 5 minutes, and is spent once in the user's own `UserState` object. A user of another company replaying it is refused (`test/hardening.test.ts`). |
| **Scopes never widen a role.** | A token's scopes say what the app may do; the role from D1 still says what the person may do in that company. Both must allow a call. |
| **The audit log names the company.** | Every `tool_call` line carries `org_id`, `user_id` and `role`, never arguments or results. Work with no person behind it logs a `service_action` line under its own service identity, scoped to one company. |
| **Limits are per user per company.** | The new Workers AI limit lives in the same `org:<orgId>:user:<userId>` object as the write limit, so one company's heavy user can't use up another's. |
