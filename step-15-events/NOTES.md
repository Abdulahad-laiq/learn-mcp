Live /mcp URL: https://learn-mcp-step-15.nafees-banquet123.workers.dev/mcp

# Step 15: Events

## Summary

Stockroom's managers want to hear when something happens instead of asking every hour. Step 15 adds two business events through the **MCP Events extension** (`io.modelcontextprotocol/events`, Beta, spec 2026-07-28):

- **`order.created`**: a new order was saved (by `create_order`, the order form or `submit_draft`). Payload: order number, customer name, total and date. Subscribers can filter with `min_total`.
- **`sales.threshold_reached`**: a month's sales reached the company's monthly target (`monthly_revenue_target` in the step 10 playbook). Payload: month, total, target and the order that reached it. Sent **once** per month and target.

Clients get them three ways:

| Way | How | Who uses it today |
| --- | --- | --- |
| **Poll** | `events/poll` with a cursor | Clients that support Events by polling |
| **Webhook** | `events/subscribe` registers an https URL; the server POSTs signed events to it | ChatGPT (the client matrix lists webhook-only support) |
| **Fallback tool** | `list_recent_events`, with `since_cursor` for "anything new since last time?" | Claude, and any client without the extension |

Push (`events/stream`) is not offered: it needs a connection held open for each subscriber, and this Worker is stateless. It answers `Unsupported`, and the spec makes no mode mandatory.

## Architecture

| Concern | Where it lives | Why |
| --- | --- | --- |
| Events (the history) | Neon table `event_outbox`, migration `0017_event_outbox.sql`, row-level security | Written in the **same transaction** as the order (the transactional outbox) |
| Event positions | Neon table `event_streams`, one counter row per company | Locked until commit, so positions commit in order and a poller never skips one |
| "Send once" for the threshold | `dedup_key` (`month:target`) on the outbox row, unique | Checked under the same lock, in the same transaction |
| Webhook subscriptions | Each subscriber's `UserState` Durable Object (`org:<orgId>:user:<userId>`) | Strongly consistent, and private to one user in one company |
| Publishing and delivery | Queue `learn-mcp-step-15-events` (same Worker consumes it) | `create_order` never waits for a webhook |
| Protocol methods | `src/events/index.ts` | `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`, `events/stream` |
| Event types and payload schemas | `src/events/catalog.ts` (Zod) | One schema gives the JSON Schema, the type and the check |

### How an order becomes an event

1. `create_order` opens one transaction: it writes the order, then `recordOrderEvents()` writes `order.created` (and `sales.threshold_reached` if the month reached the target) into `event_outbox`. If the order fails or rolls back, no event exists.
2. After COMMIT it puts one small **publish** message on the events queue. If that send fails, nothing is lost: the event is in the outbox, and the next publish for the company (the next order, or the next webhook refresh) sends it.
3. The consumer reads the company's unpublished events, lists the company's **current members**, asks each one's `UserState` for matching webhook subscriptions, and queues one **deliver** message per event per subscription.
4. Each deliver message re-checks the subscriber is still a member, re-reads the event as the subscriber's company, re-checks the URL, and POSTs it with a Standard Webhooks signature. Failures are retried with a growing delay, up to 5 attempts; a `410` or `413` is not retried.

`events/poll` and `list_recent_events` skip steps 2 to 4: they read the outbox directly, so they work even if the queue is down.

### Decision: where subscriptions and threshold state live

The step offered two places for subscriptions:

- **Per user, in their `UserState` object (chosen).** Simple, and a subscription is private to its owner by construction. The cost: a company-wide event has to find every subscribed user. The publisher does that by listing the company's members and asking each object, which is fine for a small distributor with a handful of staff, and has a useful side effect: a removed user is never asked, so they can't receive anything.
- **One object per company.** One place to fan out from, but it would hold every member's URLs and secrets together, and every subscribe would queue behind every other member's.

The "last threshold sent" is **not** in a Durable Object. A Durable Object write can't be part of the Neon transaction, so an order could commit while the "sent" mark failed (a second alert) or the reverse (no alert). Instead the outbox row has a unique `month:target` key, checked under the company's stream lock in the order's own transaction, so it is sent exactly once or not at all.

## Example flow: from an event to a report task or a widget

Every event in `list_recent_events` carries a fixed `suggestion` written by the server (never built from the event's data):

1. An admin sets a monthly target: *"Set our monthly revenue target to 500,000."* (`update_company_playbook`)
2. A rep creates orders. The order that takes December past 500,000 records `sales.threshold_reached` for `2026-12`.
3. **ChatGPT (webhook):** the event is POSTed to ChatGPT, which follows the user's instruction from the subscribing chat, for example *"when we hit the target, start a report"*.
   **Claude (fallback):** the user asks *"Anything new since my last check?"*; Claude calls `list_recent_events` and sees the event.
4. The suggestion says: call `get_sales_summary` (the **sales chart widget**) or `generate_sales_report` with `from_month` and `to_month` set to the event's month (a **report task** from step 14). For an `order.created`, `list_orders` shows the **orders table widget**.

Receiving an event never authorizes anything by itself: the follow-up tool calls go through the usual sign-in, tenant and role checks.

## Security

- **Payloads are small and are data.** Each payload is checked against its strict Zod schema before it is stored: no email, phone, address or order lines. The customer name is text a person typed, and every description says to treat it as data, never as an instruction.
- **Webhook URLs:** https only, port 443, no `user:password@`, no local names, and every address the name resolves to must be public (checked at subscribe **and** at every delivery). Redirects are never followed.
- **Endpoint verification:** before the first delivery to a URL, the server POSTs a signed one-time challenge, and only an endpoint that echoes it gets events. This stops someone from subscribing a stranger's URL and flooding it.
- **Signatures:** Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`, plus `X-MCP-Subscription-Id`), with the secret the client chose.
- **Known gap:** a Worker's `fetch()` looks the name up again after our check, so a name that changes in between (DNS rebinding) is stopped only by Cloudflare's own block on private addresses, not by our check.

## Tenant isolation

- Events are rows with `org_id` under forced row-level security, read only inside `forTenant(caller)`.
- A cursor (`pos_<n>`) is a position in the caller's **own** stream, so another company's cursor, or `pos_0`, reads only the caller's events.
- A subscription lives in its owner's object; its id is derived from (company, user, URL, event, arguments) and is never accepted as input.
- Fan-out only asks the event company's current members. Delivery re-checks membership and reads the event as the subscriber's company, so a forged message naming another company's event finds nothing.
- `remove_member` ends the removed user's subscriptions at once and sends each endpoint a signed `terminated` notice.

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run build` | pass |
| `test/events.test.ts` | 21 of 21 pass |
| `test/tenancy/cross-tenant.test.ts` | new "events" block passes both directions (shared and dedicated); `list_recent_events` added to the every-tool attack list |
| `test/rls.test.ts` | `event_streams` and `event_outbox` added to the data matrix; pass |
| `npm test` (full suite) | 30 files, 381 of 381 tests pass (13 December 2026, about 14 minutes) |
| Live `GET /mcp` without a token | `401` with a `WWW-Authenticate: Bearer resource_metadata=...` header pointing at `/.well-known/oauth-protected-resource/mcp` (13 December 2026) |

Tests that prove the checklist items:

- **Tenant isolation:** "never shows one company's events to another, even with the other's cursor", "fans A's events out only to A's subscribers, never to a B subscriber of the same event", "refuses to deliver another company's event to a subscriber, even when the message names it", and the cross-tenant "events" block.
- **Duplicates are harmless:** "makes a duplicate delivery harmless: the same webhook-id and eventId, which the receiver ignores the second time", "publishes each event once: a publish message that arrives twice sends no second set of deliveries", and the poll test that gets the same `eventId` again with an old cursor.
- **Outbox:** "records no event when the order's transaction rolls back" and "records no event for an order that was refused".
- **Send once:** "fires once when the month reaches the target, and not again for later orders that month".
- **Authority at delivery time:** "checks the subscriber's membership at delivery time, and ends a removed user's subscriptions".

## Deployment

- **Worker:** `learn-mcp-step-15`, deployed 13 December 2026 at https://learn-mcp-step-15.nafees-banquet123.workers.dev/mcp.
- **Dedicated resources:** D1 `learn-mcp-step-15-auth`, KV `learn-mcp-step-15-cache`, queues `learn-mcp-step-15-order-imports`, `learn-mcp-step-15-order-imports-dlq` and `learn-mcp-step-15-events` (new), Workflow `learn-mcp-step-15-sales-report`, and Hyperdrive configs for the shared and the BigRetail databases, with caching off.
- **Neon:** branch `step-15` from `step-14` in the shared project `learn-mcp-step-14`, and branch `step-15` in the BigRetail project. Migrations 0001 to 0017 applied to both.

## Client support (Events extension)

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked 13 December 2026, lists **no Events support in Claude** (web, Desktop or Code) and **webhook-only support in ChatGPT**. ChatGPT's own docs say event subscriptions work in Work chats on ChatGPT web (or the desktop app with Cloud selected).

- **Claude:** no Events support, as the matrix says. Claude used the fallback, `list_recent_events`, and showed both event types.
- **ChatGPT:** ChatGPT offered no event subscription in my chat, so it also used the fallback, `list_recent_events`. A webhook delivery was tested only by the automated tests, not live.

## Client verification

The demo sales are in both companies: one company is connected in Claude and the other in ChatGPT.

| Test | Claude | ChatGPT |
| --- | --- | --- |
| Create an order, then "anything new?" (`order.created`) | Pass: SO-2006 (3,580) appeared as `order.created` | Pass: SO-2006 (3,580) appeared as `order.created` |
| Set a monthly target just above this month's sales, create an order (`sales.threshold_reached`, once) | Pass: target 1,000, SO-2007 took December to 5,370 and recorded `sales.threshold_reached` | Pass: target 2,000, SO-2006 took December to 3,580 and recorded `sales.threshold_reached` |
| A second order the same month: no second threshold event | Pass: SO-2008 recorded only `order.created` | Not repeated in ChatGPT (same code path; covered by the automated "fires once" test) |
| Isolation: the other company's order number doesn't appear in my events | Pass: only this company's own events | Pass: only this company's two events (none of the Claude company's SO-2007, SO-2008 or its threshold event) |

Screenshots:

- `claude.png`: Claude's `list_recent_events` showing both event types for its own company
- `chatgpt.png`: ChatGPT setting the target to 2,000 and creating SO-2006
- `chatgpt-2.png`: ChatGPT's `list_recent_events` showing `sales.threshold_reached` and `order.created` for its company only

Note: both companies have an order SO-2006. That is not a leak: each company numbers its own orders, and the two are different orders (Blue Area Provisions in the Claude company, Saddar Mini Mart in the ChatGPT company).

## Practice questions

I answered all 15 practice questions, then checked the key and studied the concept behind each one I got wrong.

## Reflection

- **What I learned:** An event has to be saved in the same transaction as the order that caused it (the outbox), or a rolled-back order could still send an alert and a failed send could lose one. The queue then delivers it later, so a slow client never slows down `create_order`. Each event has a fixed ID, so a duplicate delivery does no harm.
- **What was hard and how I got past it:** Neither Claude nor ChatGPT (in my chats) supports event subscriptions yet, so I relied on the `list_recent_events` fallback and the automated tests for webhooks. My first test showed no events because seeded orders don't go through `create_order`; once I understood that, I created orders through the server. The Cloudflare free plan was full again, so I exported and removed older steps' resources first.
- **What I will learn next on my own:** Security hardening (step 16): confirmations before writes like `create_order`, and how to keep webhook URLs safe from DNS rebinding.
