Live /mcp URL: https://learn-mcp-step-20.bispeerconsultants.workers.dev/mcp                       
(cloudflare # 3 Account) E-mail:bispeerconsultants@gmail.com

# Step 20: Billing and distribution

## Summary

Stockroom's sales assistant now has paid plans. Each company is on Free, Team or Business, every tool call counts against the company's monthly limits, and an owner or admin upgrades by paying on Stripe's own Checkout page, outside the chat. The plan changes only when Stripe's signed webhook says so.

| Plan | Price | Tool calls | Sales reports | Imported order rows | Members |
| --- | --- | --- | --- | --- | --- |
| Free | $0 | 500 | 2 | 500 | 3 |
| Team | $29/month | 5,000 | 20 | 10,000 | 10 |
| Business | $99/month | 25,000 | 100 | 100,000 | 50 |

- **Usage counter per company.** A `CompanyUsage` Durable Object named `org:<orgId>` counts calls, reports and import rows one at a time, so twenty calls at once can't pass a limit. One company's usage never counts against another's.
- **Limits in every tool call.** The step 16 hardening wrapper reserves one call before a tool runs, and gives it back if the tool fails. At a limit the user gets a clear message ("Plan limit reached…") with the billing link, never an opaque error.
- **Two new tools.** `get_my_plan` shows the plan and usage widget (bars, reset date, a billing button only for an owner or admin). `upgrade_plan` (owner or admin only) returns `input_required` with a URL-mode elicitation that opens Stripe Checkout, with a plain link as the fallback. Card details never enter the chat.
- **Big actions ask first.** An action that uses 20% or more of a monthly limit (one report on Free is 50%) asks for confirmation through a form-mode elicitation, using the sealed `requestState` from step 16.
- **Stripe webhook.** It checks Stripe's signature, finds the company only from the Checkout session we recorded (never from metadata), processes each event once and ignores an event older than the last change. It then updates Neon and clears the plan copy in the Durable Object.
- **Plan re-checked at run time.** A queued import batch or a report Workflow step stops if the company's plan went down after the work started ("The company's plan changed from Team to Free after this report started…").
- **ChatGPT listing setting.** OpenAI's guidelines (section 5.1) don't let a listed ChatGPT plugin show plans or link to checkout. So a sign-in from ChatGPT keeps every limit but gets no prices, no billing link and no `upgrade_plan` tool. The owner changes the plan at `/billing` in a browser instead. See [DISTRIBUTION.md](DISTRIBUTION.md), section 8.
- **Directory listing.** [DISTRIBUTION.md](DISTRIBUTION.md) has the Claude and ChatGPT checklists, a privacy policy and terms draft, reviewer accounts and test cases, the screenshots each directory needs, and what is still missing before a real submission. How billing works is in [BILLING.md](BILLING.md).

## Deployment

| | Value |
| --- | --- |
| Worker | `learn-mcp-step-20` on my third free Cloudflare account (bispeerconsultants@gmail.com, `bispeerconsultants.workers.dev`), because the second one has no Hyperdrive slots left |
| Version | `0a6d52f4-26bb-4344-9d03-597f359c6480` |
| D1 sign-in database | `learn-mcp-step-20-auth` |
| Neon branch | `step-20` (shared project and BigRetail project) |
| Hyperdrive | 2 new configs, caching off |
| Queues and Workflow | `learn-mcp-step-20-order-imports` (with its dead-letter queue), `learn-mcp-step-20-events`, `learn-mcp-step-20-sales-report` |
| Stripe | Test mode only (sandbox). Account email: nafees.banquet123@gmail.com. Test checkouts used bitscalebot@gmail.com (Claude company) and umer.laiq123@gmail.com (ChatGPT company). Products made with `npm run stripe:setup`, webhook at `/stripe/webhook` for `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted` |
| First deploy | From my own terminal with `--secrets-file .dev.vars.production` (new `BETTER_AUTH_SECRET` and `CONFIRMATION_SECRET`, the Stripe test key and the webhook signing secret), then the file was deleted |

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run check:architecture` | pass |
| `npm run check:secrets` | pass (it now also looks for Stripe keys) |
| `npm test`, full suite | First run: 438 of 472. The real failures were 2 architecture rules and 2 missing tools in the cross-tenant tests, which I fixed; the rest were Neon connection blips (503 "Tenant lookup failed"). The failed files then passed: 200 of 201, then 58 of 58 after the last fix |
| Billing tests (prompt 5) | 74 of 74: a member can't upgrade, a session for company A can't change company B's plan, a duplicate event changes the plan once, an older event can't undo a newer one, 20 calls at once can't pass the limit, and a cancellation stops a queued import and report at the next run-time check |
| ChatGPT setting and widgets | 78 of 78 (plan limits, widgets, cross-tenant and auth tests) |

## Manual test (test mode)

| Client | What I did | Result |
| --- | --- | --- |
| Claude (claude.ai) | "What plan are we on?" | pass: the plan widget shows Free, 0 of 500 calls, 0 of 2 reports, and an **Open the billing page** button (`claude.png`) |
| Claude | Two sales reports, then a third | pass: the third was refused, because Free allows 2 reports a month, with the billing link and nothing charged (`claude-upgrade.png`) |
| Browser | `/billing`, **Choose Team**, Stripe Checkout with test card 4242 4242 4242 4242 | pass: the plans page (`stripe-plan.png`), Stripe's sandbox checkout (`stripe-paid.png`) and the thank-you page (`strip-acknowledgment.png`) |
| Claude | "What plan are we on now?" | pass: Team, $29/month, 2 of 20 reports used (`claude-upgrade.png`) |
| ChatGPT (separate company, signed in as umer.laiq123@gmail.com) | "What plan are we on?" | pass: Free with usage bars, and **no price and no billing button**, because this is the ChatGPT listing setting (`chatgpt.png`) |
| ChatGPT | Upgraded at `/billing` in the browser, then asked again | pass: Team, 0 of 20 reports (`chatgpt-upgrade.png`) |

## Practice questions

I answered all 15 practice questions myself, then checked the answer key and studied the concept behind each one I got wrong.

## Reflection

- **What I learned:** Billing in an MCP server is more about trust than payment. The chat never sees a card. The plan changes only when Stripe's signed webhook says so, the company comes from our own record and never from metadata, and the usage counter must count one call at a time, or twenty calls at once slip past the limit. I also learned that a listing has rules: ChatGPT can't show upgrades, so the same server needs a setting that keeps the limits but hides the prices.
- **What was hard and how I got past it:** My second Cloudflare account had no Hyperdrive slots left and Neon was at its 10-branch limit. I didn't want to delete earlier steps that are still being graded, so I made a third Cloudflare account and ran the tests on the BigRetail project. The full test suite also had many failures at first. Reading them, most were Neon connection blips, and only a few were real (the architecture rules and the cross-tenant list), so I fixed those and re-ran only the failed files. Stripe signup and the webhook screens were new to me, and I went through them one screen at a time.
- **What I will learn next on my own:** I want to learn how a real Stripe account goes live (business verification, taxes, refunds and failed payments) and how to handle a failed renewal, so a company drops to Free cleanly. I also want to read the Claude and ChatGPT directory reviews in more detail and fill the gaps listed in DISTRIBUTION.md.
