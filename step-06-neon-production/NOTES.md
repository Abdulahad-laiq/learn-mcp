Live /mcp URL: https://learn-mcp-step-06.nafees-banquet123.workers.dev/mcp

# Step 06 notes: production data tools on Neon

## What changed from step 5

- **Hyperdrive in front of Neon.** The Worker has a `HYPERDRIVE` binding and no connection string. `src/db.ts` connects to `env.HYPERDRIVE.connectionString`. The config `learn-mcp-step-06` was created with `npm run db:app-role:step`, with **query caching off**.
- **Two roles.** The owner (`neondb_owner`) runs migrations and seeding from my machine. The Worker signs in as `stockroom_app` (migration 0006): `LOGIN NOBYPASSRLS`, read and write on the five business tables, read only on the staging tables, no DDL, no TRUNCATE, no access to `schema_migrations`. It was created in SQL because a role made in the Neon console joins `neon_superuser` and gets `BYPASSRLS`.
- **Two branches.** `step-06` is production (Hyperdrive points at it). `step-06-dev` is for `npm run dev`, through `.env`.
- **Three new tools.** `list_orders` (filters, keyset cursor), `get_sales_summary` (reuses the question queries), `create_order` (one transaction, price copied from the catalog).
- **Row-level security** on ten tables (migration 0007), set per transaction by `forTenant()`.

## Pooling, and why caching is off

Opening a Postgres connection from a Worker takes several round trips, and every request is a new Worker, so many requests mean many connections, which Postgres limits. Hyperdrive keeps connections to Neon open and lends one to us only for the length of a transaction. So anything that must stay set (the company) has to be set inside the transaction with `set_config(..., true)`.

Hyperdrive's cache is keyed on the query text and parameters. It cannot see `app.tenant_id`. Two companies running the same `SELECT` would get the first company's cached answer, and a cached read never reaches Postgres, so row-level security never runs on it. Caching is therefore disabled on this config (`wrangler hyperdrive get` shows `caching.disabled: true`).

## Row-level security: how it is wired

- Every table that holds company rows has `ENABLE` and `FORCE ROW LEVEL SECURITY` and one policy for all roles: `USING` and `WITH CHECK` both say `org_id = current_setting('app.tenant_id', true)`. No company set means no rows, and no writes.
- `forTenant(ctx, fn)` in `src/db.ts` is the only way to a connection. It runs `BEGIN`, `set_config('app.tenant_id', $1, true)` with the company from the verified token, the tool's queries, then `COMMIT`. Every tool uses it. `test/architecture.test.ts` fails if any other file opens a connection.
- **The owner bypasses RLS on Neon.** `neondb_owner` is a member of `neon_superuser`, which has `BYPASSRLS`, and that skips even a forced policy. So FORCE changes nothing for the owner here. The connector role is what matters. The seed script and `copy_demo_sales` set the company anyway (the function reads the demo company and writes the target in two phases, restoring the caller's setting), so they behave the same on a plain Postgres.
- Gaps from lesson 19.10: "not found" is identical for a missing row and another company's row (tested for `create_order` and `list_orders`); no SECURITY DEFINER function, non-security_invoker view or materialized view is reachable by the connector (a catalog test); TRUNCATE is revoked from both roles; database errors are logged as code, table and constraint only (`src/safe-error.ts`), never message or detail.

## Which check catches which bug

| Bug | Caught by | Why |
| --- | --- | --- |
| A policy whose `WITH CHECK` is `true` | Data matrix (`test/rls.test.ts`, "PLANTED BUG 1") | Reads stay safe, so only an attempt to **write** into another company shows it. The matrix tries to insert and move a row into the other company in every table. |
| A policy whose `USING` is `true`, or a table with RLS switched off | Data matrix | It counts rows of other companies visible to company A. |
| A query run outside `forTenant` | Data matrix (queries, "PLANTED BUG 2") and the architecture test | With no company set the database returns nothing, so the company's own marker row is missing. `test/architecture.test.ts` also fails if a tool opens its own connection. |
| A tool query with **no `org_id` in its WHERE clause**, inside `forTenant` | **Not** the matrix ("PLANTED BUG 3" proves it passes). Caught by `test/query-checks.test.ts`: check 1 reads every query for `org_id = $n`; check 2 runs each query with RLS bypassed and compares with the same query under RLS | RLS still hides the other company's rows, so every answer looks right. Only reading the query, or taking RLS away, reveals the missing filter. |

The three checks cover different failures and none replaces another: the matrix proves the database refuses, the query checks prove the code asks correctly, the architecture test proves the code can only ask through `forTenant`.

## What I did not do

- `ENABLE`/`FORCE` leave foreign-key checks unaffected: a foreign key is checked without row-level security, so it can in principle reveal that an ID exists elsewhere. All keys here include `org_id`, so a row can never point at another company's row.
- The data matrix on the staging tables is refused by plain privileges (the connector can only read them), so the `WITH CHECK` bug is only detectable on the five business tables.

## The tools

Six data tools plus the company-members tool. Every one runs inside `forTenant`, takes no SQL, table, company or user ID, and is scoped to the company in the verified token.

| Tool | Reads or writes | What it does |
| --- | --- | --- |
| `describe_schema`, `answer_business_question`, `compare_designs` | read | Unchanged from step 5, now inside `forTenant`. |
| `list_orders` | read | Orders newest first, filtered by date range, customer (part of a name) and product (part of a name). Keyset cursor on `(order_date, order_id)`, page size 1 to 50 (default 20). A cursor made for other filters, or a malformed one, returns a recoverable error. |
| `get_sales_summary` | read | Headline totals plus revenue by month, product or customer. It reuses the reviewed question queries, so it cannot disagree with `answer_business_question`. |
| `create_order` | write | Customer, optional date (not in the future), 1 to 50 items. One transaction: lookups, next `SO-` number, the order, all lines in one `INSERT`, with `unit_price` copied from `products.list_price` in the same statement. Annotations: not read-only, not destructive, not idempotent. A validation failure lists every problem at once and saves nothing; a storage failure tells the model to check `list_orders` before retrying. |

## Verified in production

- Deployed as `learn-mcp-step-06` with migrations 0001 to 0007 on the `step-06` branch. The demo sales were copied into my company with `npm run db:seed:step`.
- Neon's `pg_stat_activity` on `step-06` shows the Worker's connections as the role `stockroom_app` with `application_name` `Cloudflare Hyperdrive`, from several Cloudflare addresses. The only `neondb_owner` session is my own SQL Editor.
- `npm test`: 13 files, 137 tests, in the Workers runtime against a throwaway Neon branch. They include the `rolbypassrls` test, the data matrix, the three planted bugs and the query checks.

## Practice questions

I answered all ten practice questions on my own, then checked them against the key. For every question I got wrong, I read why each wrong option fails and learned the concept behind it.

## Submission evidence

- `claude.png` and `chatgpt.png` in this folder show paging through orders and creating an order in Claude and in ChatGPT.
- Neon's `pg_stat_activity` on the `step-06` branch shows the Worker's connections as `stockroom_app` with `application_name` `Cloudflare Hyperdrive`.

## Reflection

- **What I learned:** the company has to be set inside each transaction, because a pooled connection is shared by many requests and a session-level setting would carry one company's rows into the next request. Row-level security with FORCE, one policy for every role, and `forTenant` as the only way to a connection made isolation something the database enforces, not something each query has to remember. Hyperdrive caching has to be off for the same reason: its cache can't see the company, so it could hand one company another's answer and skip the policy entirely. The planted bugs taught me that no single check is enough. The data matrix caught the `WITH CHECK (true)` policy and the query outside `forTenant`, but it could not see a query with no `org_id` in its WHERE clause, because RLS still hid the other company's rows. Only reading the queries, or running them with RLS bypassed, shows that.
- **What was hard and how I got past it:** on Neon the owner role has BYPASSRLS, so FORCE did not bind it the way the lesson says, and I had to work out that the connector role is the one that matters. Tests also dropped connections under load, and the Workers runtime cannot read the filesystem for the query check. I fixed the first by checking `rolbypassrls` in a test and setting the company in the scripts anyway, the second with longer timeouts, and the third by reading the source with `import.meta.glob`. ChatGPT showed zero orders because it was signed in to a second company with no data. That was the isolation working, and seeding that company fixed it.
- **What I will learn next on my own:** before trusting this with a real client's data I want to check what happens when a user is removed or demoted while a request is running, and how the tenant context is built from the token. Step 7 (multi-tenancy) covers that, so I will read its lessons on tenant context and dedicated databases first.
