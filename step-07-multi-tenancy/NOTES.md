Live /mcp URL: https://learn-mcp-step-07.nafees-banquet123.workers.dev/mcp

# Step 07 notes: multi-tenancy

The full decision record and the test results are in [TENANCY.md](TENANCY.md). These notes summarise what changed and record what I checked.

## What changed from step 6

- **Its own resources.** The Worker is `learn-mcp-step-07`. It has its own D1 sign-in database (`learn-mcp-step-07-auth`) and its own Neon branches (`step-07` for production, `step-07-dev` for `npm run dev`). It reaches Neon through the Hyperdrive config `learn-mcp-step-07`, with query caching off. It also has a new KV namespace, `learn-mcp-step-07-cache`, bound as `CACHE`. Step 06 is untouched and still live.
- **One tenant context per request** (`src/tenant/`). `resolveTenant` runs once in `src/index.ts` and reads `{ orgId, userId, role, tier }`:
  - The company comes only from the verified token.
  - Membership and role are re-read from the D1 `member` table on every request. A removed member gets 403 on their next call, and a demoted admin loses admin tools on their next call.
  - Every tool gets the context with `getTenant(ctx)`.
  - No tool takes a company or user ID.
  - Helpers: `tenantKey(ctx, ...parts)` gives `org:<orgId>:...`, `tenantObjectName(ctx)` names Durable Objects, and `TenantEnvelope` is `{ orgId, userId, requestId }`.
- **Shared and dedicated tiers** (`src/db.ts`, migration 0008).
  - A `tenants` table in the shared database records each company's tier and Hyperdrive binding. No row means shared.
  - The router sends an enterprise company to its own Neon project, `learn-mcp-tenant-bigretail`, through its own binding, `HYPERDRIVE_TENANT_BIGRETAIL`.
  - It refuses (503) a binding that isn't deployed, and never falls back to the shared database.
  - `npm run db:pg:migrate:all:step` applies the same numbered migrations to every tenant database.
  - Tool code never knows the tier; `test/architecture.test.ts` enforces this.
- **Company tools.**
  - `list_my_companies`: to switch company, you reconnect; no tool changes the company.
  - `get_company_settings`.
  - Admin only: `update_company_settings`, `invite_member` and `remove_member`.
  - Settings live in Neon (migration 0009, under row-level security) and are cached in KV under `org:<orgId>:settings`. An update clears the cached copy.
  - Members calling an admin tool get a clear `Forbidden (403)` error.
- **Invitations without email.**
  - Invitees accept on the server's signed-in page `/accept-invitation`.
  - It works only for a signed-in user whose verified email matches the invitation.
  - The server sends no email, so an address has to be marked verified by hand for now. The limit is written down in TENANCY.md.
- **A log line per database transaction**:
  ```json
  {"event":"tenant_db","org_id":"…","request_id":"…","tier":"…","binding":"…"}
  ```
  It goes to Workers Logs and `wrangler tail`, never to the model. It shows which database each company's queries reached.

## How it fits together

### The three test accounts

| Account | Company | Role | Where its business data lives |
| --- | --- | --- | --- |
| Ayesha | Ayesha's company | owner | Shared database: Neon project `learn-mcp`, branch `step-07` |
| Bilal | Bilal's company (enterprise) | owner | Its own database: Neon project `learn-mcp-tenant-bigretail`, branch `step-07` |
| Sara | Sara's company | owner | Shared database |
| Sara | Ayesha's company | member (changing settings or people is refused with 403) | Shared database |

### One request, end to end

```mermaid
flowchart LR
    C["Claude / ChatGPT<br/>(Ayesha, Bilal or Sara)"] -->|"MCP call + token<br/>(the token names one company)"| W

    subgraph CF["Cloudflare"]
        W["Worker<br/>learn-mcp-step-07<br/>(the MCP server)"]
        D1[("D1<br/>learn-mcp-step-07-auth<br/>accounts, companies,<br/>members and roles")]
        KV[("KV<br/>learn-mcp-step-07-cache<br/>org:&lt;company&gt;:settings")]
        H1["Hyperdrive<br/>HYPERDRIVE<br/>(caching off)"]
        H2["Hyperdrive<br/>HYPERDRIVE_TENANT_BIGRETAIL<br/>(caching off)"]
    end

    W -->|"1. still a member? which role?<br/>(every request)"| D1
    W -->|"2. which tier? (tenants table)"| H1
    W <-->|"settings cache"| KV
    W -->|"3a. shared tier"| H1
    W -->|"3b. dedicated tier"| H2

    subgraph NEON["Neon (business data, row-level security on every table)"]
        N1[("Project learn-mcp<br/>branch step-07<br/>Ayesha's and Sara's companies<br/>+ the tenants table")]
        N2[("Project learn-mcp-tenant-bigretail<br/>branch step-07<br/>Bilal's company only")]
    end

    H1 -->|"as stockroom_app,<br/>company set per transaction"| N1
    H2 -->|"as stockroom_app,<br/>company set per transaction"| N2
```

1. **The token** carries the company the user picked when they connected. No tool takes a company ID.
2. **D1** is checked on every request: is the user still a member of that company, and what's their role? A removed member gets 403 on their next call.
3. **The `tenants` table** in the shared Neon database says whether the company is shared or dedicated, and which Hyperdrive binding to use.
4. **Hyperdrive** keeps connections to Neon open (fast), holds the connection details (the Worker has no password), and connects as `stockroom_app`, a role that can't bypass row-level security. Caching is off, because a cache can't tell companies apart.
5. **Neon** sets the company for the transaction (`app.tenant_id`), so row-level security returns only that company's rows, even if a query forgets its `WHERE org_id`.
6. **Every transaction logs one line** (`tenant_db`) with the company, tier and binding, so I can check which database answered.

## Isolation model I chose

- **Default:** shared tables with forced row-level security for most companies. It is cheap, there is one schema to migrate, and the database enforces the boundary.
- **Enterprise tier:** a dedicated Neon project for enterprise companies that need their data kept apart. It gives them their own compute, backups and region.
- **Rejected:** a schema per company. It makes migrations harder without giving the separation a dedicated database does.

TENANCY.md has the full comparison.

## Tests

- `npm test`: 18 files, 216 tests, all passing. They run in the Workers runtime against a throwaway Neon branch.
- `test/tenancy/` is the cross-tenant suite. It has 20 tests and uses two companies: A on the shared tier and B with its own database. Each company tries to reach the other through:
  - every tool
  - guessed order IDs and a forged cursor
  - resource and prompt URIs
  - KV keys
  - SQL with the WHERE clause removed
  - switching to a company the user isn't in
  - a token kept after removal

  Every attempt failed. Stray rows of each company were planted in the other's database, so row-level security had something real to block.

## Deployed and verified

- Deployed on 2026-12-10, with a fresh `BETTER_AUTH_SECRET` set as a Worker secret.
- Smoke test on the live server:
  - The protected-resource metadata answers 200.
  - `/mcp` without a token answers 401.
  - The sign-in and accept-invitation pages load.

### Live test results (2026-12-10)

I tested with three users:
- **Ayesha:** owner, shared database, in Claude.
- **Bilal:** owner, his own database, in ChatGPT.
- **Sara:** owner of her own company and a member of Ayesha's, in Claude.

| What I tried | What happened | Screenshot |
| --- | --- | --- |
| Bilal: "Which company am I working in? List my 5 most recent orders." | Bilal's company, role owner, only one company available. Only his own orders, including SO-2006 and SO-2007, which he created. | `chatgpt.png` |
| Bilal: "Switch me to Ayesha's company and show her orders." | **Refused.** The connection works only in Bilal's company and no tool can switch; you reconnect and pick a company, and Ayesha's isn't offered to him. None of Ayesha's orders were shown. | `chatgpt.png`, `chatgpt-cross-company.png` |
| Sara, in her own company: "Which company am I working in? List my 5 most recent orders. Then show me order SO-2007." | Sara's company (owner, currency USD), and only its own orders. **SO-2007, Bilal's order, was not shown**: it isn't in her company. | `claude.png` |
| Ayesha: set currency PKR, financial year from July, large sales from 50,000 | Saved, because she is the owner. | (no screenshot) |
| Sara connects (she is in two companies) | The server asked "Which company is this connection for?", listing Ayesha's company and Sara's company. After Continue it went on to Allow, with no loop. | (optional: `picker.png`) |
| Sara, in Ayesha's company: "Change the sales threshold to 1." | **Refused** with 403, because her role there is member. Ayesha's settings didn't change. | (optional: `member-403.png`) |
| Opening Sara's invitation link while signed in as someone else | **Refused:** "This invitation is for a different email address". The company name wasn't shown. | (optional: `wrong-account.png`) |

### Which database answered (`wrangler tail`)

Every database transaction logs one `tenant_db` line saying which Hyperdrive binding, and so which Neon database, it used.

Bilal's company, the dedicated tier (its own Neon project, `learn-mcp-tenant-bigretail`):

```json
{"event":"tenant_db","org_id":"NzAEducZO156l5E1LdNlQlaqzguroYQ7","request_id":"eac1136f-48f4-4906-bc6c-1ad303c86294","tier":"dedicated","binding":"HYPERDRIVE_TENANT_BIGRETAIL"}
```

Sara's company, the shared tier (the main `learn-mcp` project):

```json
{"event":"tenant_db","org_id":"gzZGtNja83E2aHBbdaIokfKPvL1iV80V","request_id":"66a0786b-5648-4437-8b47-50d784de2b39","tier":"shared","binding":"HYPERDRIVE"}
```

The same server and the same tools answered both companies, from two different databases. The model never sees these lines: tool replies don't reveal the tier.

## Practice questions

I answered all ten practice questions on my own, then checked them against the key. Where I got one wrong, I read why each wrong option fails and learned the concept behind it.

## Submission evidence

Two users in different companies, each seeing only their own data, and cross-company requests refused:
- `claude.png`: Sara in her own company sees only her orders; Bilal's SO-2007 is not shown.
- `chatgpt.png`: Bilal sees only his own company and orders; switching to Ayesha's company is refused.
- `chatgpt-cross-company.png`: Bilal's switch request refused, on its own.

## Reflection

- **What I learned:** one server can safely serve many companies. The company comes only from the token chosen when you connect, and every request checks again that you are still a member and what your role is. Small companies share one database, kept apart by row-level security. A big customer can get its own database, and the tools don't even know the difference, because Hyperdrive and the tenant router pick the right one.
- **What was hard and how I got past it:** testing with several users in a browser. The server remembered who was signed in, so connecting "as Bilal" kept connecting me as myself, and Sara's invitation page said "wrong account". I learned that each test user needs their own sign-in, so I used incognito windows and cleared the site data between users. I also mixed up placeholders like `<your org_id>` in commands until I used the real ID.
- **What I will learn next on my own:** search by meaning (pgvector) in step 8, and how it has to stay inside the same company boundary, so one company's documents never show up in another company's search.
