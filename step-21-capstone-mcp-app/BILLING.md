# Step 20 billing design: plans, limits and payment outside the chat

Based on book lessons 17.9 (How do you charge for a connector?) and 20.15 (the section "Where does the check of who has paid go?"). The rules taken from them:

- The plan check lives on the server, never in a skill, a tool description or a widget, because customers can read or change those.
- It runs on every call, right after the token check. Calls from a screen (widget) take the same path, so they get the same check.
- A failed check skips the tool's work and returns a tool error (not an HTTP 403) that says what is wrong and links to the plans page.
- Payment happens on the payment provider's own page, outside the chat. The provider tells the server by webhook, and the server writes the plan to Neon. The chat, the connector and the widgets never see card details.

## What it costs to run (prices checked 2026-12-17)

| Item | Price | At our size |
| --- | --- | --- |
| Workers Paid | $5/month, 10M requests included | $5. Durable Objects, Queues, Workflows, KV and Hyperdrive stay inside the included amounts |
| Neon Launch | $0.106 per compute-hour, $0.35 per GB-month | About $5/month for a 0.25 CU database awake in business hours; about $19 if it never sleeps |
| Stripe | Roughly 3% + 30¢ per card payment (varies by country) | About $1.20 on a $29 payment |

The fixed cost is about $10 to $25 a month, and one more tool call costs a tiny fraction of a cent. So a small free plan is safe, and one paying company covers the bills. This bootcamp still runs on the free plans and Stripe test mode; the table is for pricing a real client.

## The three plans

Monthly limits, reset on the 1st of each month (UTC).

| | Free | Team | Business |
| --- | --- | --- | --- |
| Price | $0 | $29/month | $99/month |
| Tool calls | 500 | 5,000 | 25,000 |
| Draft purchase orders | 20 | 200 | 2,000 |
| Searches by meaning | 200 | 3,000 | 20,000 |
| Members | 3 | 10 | 50 |

Stockroom Inventory runs on the shared tier only (row-level security). A dedicated database for a large customer would be a separate Enterprise agreement, set up by hand and not sold through Stripe; it isn't built in step 21.

## The check on every call

1. Token (Better Auth, step 4)
2. Tenant: company, user, role, membership re-checked in the database (step 7)
3. Plan: a five-minute copy kept in the company's `CompanyUsage` Durable Object, read from Neon (the source of truth) when the copy is missing or old. Not KV: a KV copy can serve the old plan for up to a minute after an upgrade, while the Durable Object's copy is cleared by the webhook and the next call sees the new plan
4. Usage: reserve 1 call (and, for a costly tool, 1 purchase order or 1 search) in the company's Durable Object
5. Run the tool. If it fails on the server's side, the reservation is given back.

`get_my_plan` and `upgrade_plan` are never counted or blocked, so a company over its limit can always see why and upgrade. A call that only asks for a confirmation, or that fails on the server's side, is given back.

Step 21: `create_purchase_order` also counts 1 purchase order, and each search by meaning (`search_supplier_terms`, and `find_products` when no name or SKU matched) counts 1 search, because each one is a Workers AI embedding. A refused or failed action gives its unit back (`withMeter` in `src/billing/meter.ts`). Step 20's large-share confirmation was dropped: no inventory action uses more than one unit, so none can take a large share of a month in one call.

## Where usage is counted

A new Durable Object class, `CompanyUsage`, one per company, named `org:<orgId>` with the tenant helper (never from tool input). A Durable Object handles one request at a time, so twenty calls at once cannot pass the limit. Queue consumers and Workflow steps re-check the plan before their next piece of work, so a cancellation stops queued work.

## Payment outside the chat

- Neon tables: `plans`, `company_subscriptions` (row-level security), `checkout_sessions` (Stripe session ID to company, row-level security) and `stripe_events` (event IDs already processed).
- New subscriptions are sold only to a company on Free, from the page and from `upgrade_plan`, so a paying company can never end up with two subscriptions.
- `/billing`: a page on the Worker. It needs sign-in and the owner or admin role, creates the Stripe Checkout session on the server for the signed-in company, and records the session against it.
- `/stripe/webhook`: checks Stripe's signature, finds the company only through one narrow lookup by session ID (never from metadata or anything the client sent), sets the tenant with the step 6 helper, skips events already processed or older than the last change, then updates Neon and clears the plan copy in the company's Durable Object.
- At a limit, the tool error links to `/billing`. Asking to upgrade in the chat opens the same page through URL-mode elicitation. This reuses step 16's sealed `requestState`, with a plain link as the fallback for clients without elicitation.
- A ChatGPT listing setting keeps the limits but removes the upgrade link (OpenAI's guidelines, section 5.1).

Secrets, set by you in your own terminal: `STRIPE_SECRET_KEY` (test mode, `sk_test_...`) and `STRIPE_WEBHOOK_SECRET`.
