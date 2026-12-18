# Distribution: listing Stockroom in Claude's and ChatGPT's directories

Step 20, prompt 6. What each directory asks for, where this server stands
against it, the submission materials (privacy policy, terms, reviewer test
account, screenshots, test cases), the ChatGPT listing setting that keeps the
limits but drops the upgrade link, and what is still missing.

> Stockroom is this bootcamp's fictional client, so this is a rehearsal: the
> step doesn't ask you to actually submit. The privacy policy and terms below
> are drafts to show the shape. They are not legal advice. A real client's
> lawyer would review them before anything is published.

Sources read on 2026-12-18:

- Claude: [Submit a connector to the directory](https://claude.com/docs/connectors/building/submission) and [Connector pre-submission checklist (review criteria)](https://claude.com/docs/connectors/building/review-criteria)
- The `build-mcp-app` skill's [directory checklist](../.claude/skills/build-mcp-app/references/directory-checklist.md)
- OpenAI: [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission) and [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization), section 5.1 Commerce and monetization

Status key: ✅ done in this step's code · 🟡 partly done or needs a check by hand · ❌ not done yet.

## 1. Claude Connectors Directory checklist

Submitted at [claude.ai/directory/manage](https://claude.ai/directory/manage) as **MCP connector** (an MCP App, because tools show widgets). It needs any paid Claude plan.

| Requirement (source) | Status | Evidence or what's left |
| --- | --- | --- |
| Remote server over HTTPS (submission) | ✅ | `https://learn-mcp-step-20.bispeerconsultants.workers.dev/mcp`, Streamable HTTP |
| OAuth 2.0 for a server that acts on a user's account (submission, skill) | ✅ | Better Auth OAuth with CIMD and DCR fallback, consent page, scopes `stockroom:read/write/admin` (steps 4 and 16) |
| Every tool has a `title` plus `readOnlyHint` or `destructiveHint` (submission, review criteria, skill) | ✅ | All 33 tools set a title and all four hints. `list_company_members` was missing `idempotentHint`; added in this prompt |
| Tool names 64 characters or fewer, snake case (review criteria, skill) | ✅ | Longest is `answer_business_question` (24) |
| Read and write tools separate, no catch-all `api_request` (review criteria) | ✅ | Every tool does one fixed thing; no freeform SQL or endpoint tool (step 5 fixed queries) |
| Narrow, accurate descriptions, no prompt-injection patterns (review criteria) | 🟡 | Descriptions say what each tool does. Re-read them for "tell Claude how to behave" wording: a few say "never ask the user for card details" or "call X next", which describe the flow, not unrelated behaviour. `upgrade_plan` and the limit errors mention upgrading only when the user asks or hits a limit, never as promotion |
| Actionable errors, no bare "Internal Server Error" (review criteria) | ✅ | `toolError` everywhere, with what to do next; plan-limit errors give the reset date and the billing link |
| Reasonably sized responses (review criteria) | ✅ | Pagination and limits on every list tool (steps 2, 6) |
| No conversation data beyond what a tool needs; no reading Claude's memory or files (review criteria) | ✅ | Audit lines hold IDs, tool name, outcome and timing only (step 17) |
| Not a money-transfer or AI media connector (review criteria) | ✅ | Sales data and reports. Payment happens on Stripe's page, outside the connector; the connector never moves money |
| First-party API, server domain matches the service (review criteria) | 🟡 | Our own API, but on `*.workers.dev`. A real listing should use the client's own domain (for example `mcp.stockroom.example`) |
| Widget inline height ≤ 500px, no nested scroll, 44pt touch targets, WCAG AA in both themes (skill) | 🟡 | Widgets follow the host theme (`useHostStyles`). Height, touch targets and contrast still need a check by hand in Claude, light and dark |
| `html, body { background: transparent }` and `<meta name="color-scheme" content="light dark">` (skill) | ✅ | Both added to every widget (`widgets/src/lib/styles.css`, `widgets/*.html`). Still check the look in both themes in step 7 |
| External links through `app.openLink`, origins declared as allowed link URIs (submission, skill) | 🟡 | The plan widget opens the billing page with `app.openLink`. Declare `https://learn-mcp-step-20.bispeerconsultants.workers.dev` (our own origin) in the portal. Stripe's checkout origin can't be listed (not ours), so that link keeps Claude's confirm prompt |
| Widget-only helper tools hidden with `_meta.ui.visibility: ["app"]` (skill) | ✅ | No widget-only tools: every tool is useful to the model too |
| Test account for a fully populated account (submission, review criteria) | 🟡 | Plan in section 5. The account itself isn't created yet |
| Documentation URL with setup and usage (submission) | ❌ | Needs a public page (a help-center article or blog post is enough), due by publish date |
| Privacy policy URL (submission) | ❌ | Draft in section 3; must be published at an HTTPS URL |
| Support contact (submission) | ❌ | Needs a real support email for the client |
| Icon (submission) | ❌ | Not made yet |
| 3 to 5 carousel screenshots, PNG, ≥ 1000px wide, cropped to the app response, prompts given separately (submission, skill) | ❌ | Plan in section 6; to take after the step 7 deploy |
| Listing text: name ≤ 100, one-liner ≤ 200, description ≤ 2,000, 1 to 5 categories, permanent slug (submission) | 🟡 | Drafts in section 7 |
| Tested as a custom connector and in MCP Inspector (submission, Test & launch step) | 🟡 | Done for step 19; repeat for step 20's two new tools in step 7 |
| Seven compliance acknowledgments, including financial transactions and conversation data (submission) | ❌ | Done in the portal at submission time |

## 2. ChatGPT plugin directory checklist

Submitted as a plugin ZIP in the OpenAI dashboard. Owners can submit; members need **Apps Management Write**.

| Requirement (source) | Status | Evidence or what's left |
| --- | --- | --- |
| Verified individual or business identity; a Developer identity for the listing name (submission) | ❌ | Done in the OpenAI organization settings |
| Stable public HTTPS URL; one MCP server per plugin (submission) | ✅ | Same `/mcp` URL as Claude |
| `auth.type: "oauth"` with HTTPS `authorizationUrl` and `tokenUrl`; no API keys or fixed bearer tokens (submission) | ✅ | Better Auth endpoints under `/api/auth`, discovered through `/.well-known/oauth-authorization-server/api/auth` |
| Explicit `readOnlyHint`, `destructiveHint` and `openWorldHint` on every tool (guidelines 6.3) | ✅ | All set; `openWorldHint: true` only on `upgrade_plan`, which reaches Stripe |
| Only the data the request needs in a tool response (guidelines 6.4) | ✅ | Same as Claude |
| No restricted data: payment cards, health, government IDs, credentials (guidelines 4.2) | ✅ | Card details are typed only on Stripe's page; the server stores only Stripe customer and subscription IDs |
| No selling of digital products, no plans shown, no upgrade or checkout links (guidelines 5.1) | ✅ | The ChatGPT listing setting in section 8 is built and tested (`test/plan-limits.test.ts`) |
| Domain verification: token at `/.well-known/openai-apps-challenge` on the MCP host (submission) | ❌ | A small route on the Worker, once OpenAI gives the token |
| Package listing fields: `displayName` and `shortDescription` ≤ 30, `longDescription` ≤ 4,000, `developerName` ≤ 80, up to 3 `defaultPrompt`s of ≤ 128 (submission) | 🟡 | Drafts in section 7 |
| HTTPS `websiteURL`, `supportURL`, `privacyPolicyURL`, `termsOfServiceURL` (submission) | ❌ | Drafts in sections 3 and 4; need publishing |
| Primary icon: square, ≥ 48 × 48, PNG, JPEG, WebP or SVG, ≤ 5 MiB; `brandColor` with ≥ 2:1 contrast on white (submission) | ❌ | Not made yet |
| Reviewer credentials: dedicated account, login URL, workspace details, instructions; no MFA, email or SMS codes, magic links or private network (submission, guidelines 1.4) | 🟡 | Plan in section 5. Better Auth's email and password sign-in has no MFA or codes |
| Exactly 5 positive and 3 negative test cases (submission) | 🟡 | Written in section 5; run each with the reviewer account before submitting |
| Demo video at a reviewer-accessible URL (submission) | ❌ | Record after the step 7 deploy (the milestone defence video is a good start) |
| Release notes; iframe explanation for widgets (submission) | 🟡 | Iframe text in section 6; release notes at submission |
| Commerce flag (submission) | 🟡 | Answer "no": the ChatGPT listing sells nothing (section 8) |
| Suitable for ages 13 to 17, not aimed at under-13s (guidelines 3.2) | ✅ | A business back-office tool |

## 3. Privacy policy (draft)

> **Stockroom Privacy Policy** · Draft · Last updated: [date]
>
> **Who we are.** Stockroom ("we") provides an AI sales assistant for distributors and retailers, used inside Claude and ChatGPT. Contact: [support email], [company address].
>
> **What we collect.**
> - *Account data:* your name, email address and a hashed password (we never store the password itself), the companies you belong to and your role in each.
> - *Business data your company adds:* customers, products, orders, imported order files, sales reports, policy documents and settings. Your company controls this data.
> - *Usage data:* how many tool calls, reports and imported rows your company used this month, and a log line for each tool call (which tool, your user and company IDs, whether it worked, how long it took). The log holds no customer names, order contents or chat text.
> - *Billing data:* your company's plan and the customer and subscription IDs Stripe gives us. Card details are entered only on Stripe's page; we never see or store them.
>
> **What we don't collect.** We don't read your chat history, Claude's or ChatGPT's memory, or your files. We only receive what the assistant sends to a tool when you ask for something.
>
> **How we use it.** To answer your requests, to keep each company's data separate from every other company's, to enforce your plan's limits, to bill your company, and to find and fix faults.
>
> **Who we share it with.** Only the service providers that run Stockroom, each for that purpose alone: Cloudflare (hosting, sign-in database, caches, usage counters, logs, and Workers AI, which turns policy text and product names into search vectors), Neon (the business database), and Stripe (payments). We don't sell data or use it for advertising, and we don't use your business data to train AI models.
>
> **Where it is stored.** [Cloudflare's global network; Neon region: fill in the project's region].
>
> **How long we keep it.** Business data while your company's account is open, and deleted within [30] days after the company closes its account. Logs for [Cloudflare's log retention period: fill in]. Billing records as long as tax law requires.
>
> **Your choices.** Your company's owner or admin can export or delete company data by contacting [support email]. You can disconnect Stockroom in Claude or ChatGPT at any time, which revokes its access.
>
> **Security.** Every request is signed in with OAuth; each company's data is separated by row-level security in the database; secrets are kept out of the code.
>
> **Children.** Stockroom is a business tool and isn't meant for children under 13.
>
> **Changes.** We'll post changes here and update the date above.

## 4. Terms of service (draft)

> **Stockroom Terms of Service** · Draft · Last updated: [date]
>
> 1. **The service.** Stockroom gives your company's members an AI assistant for sales data, orders, imports and reports, used through Claude or ChatGPT.
> 2. **Accounts.** You must give accurate sign-in details and keep your password safe. Your company's owner decides who joins and what role they have.
> 3. **Your data.** Your company owns the data it adds. You give us permission to store and process it only to provide the service (see the Privacy Policy).
> 4. **Plans and payment.** Free, Team ($29/month) and Business ($99/month) plans each have monthly limits on tool calls, sales reports, imported order rows and members. Paid plans are billed monthly in advance through Stripe and renew until cancelled. When a limit is reached, the tools say so and stop until the next month or an upgrade. Cancelling moves your company to Free at the end of the paid period, and background work counted on the paid plan stops.
> 5. **Acceptable use.** Don't try to reach another company's data, overload or attack the service, import data you have no right to use, or use the service against the law.
> 6. **AI output.** Answers come from your own data, but the assistant can be wrong. Check important figures before you rely on them.
> 7. **Availability.** We aim to keep Stockroom running but don't promise it will never be interrupted.
> 8. **Liability.** To the extent the law allows, our liability is limited to what your company paid in the last 12 months. [Lawyer to complete.]
> 9. **Ending.** You can stop at any time. We may suspend an account that breaks these terms, after telling you why where we can.
> 10. **Contact and law.** [support email]; these terms are governed by the laws of [jurisdiction].

## 5. Reviewer test account plan

Both directories need a fully populated account a reviewer can sign in to without MFA, email or SMS codes, magic links or a private network. Better Auth's email and password sign-in meets that.

**The accounts** (on the production Worker, in a company kept only for reviewers):

| Account | Role | Why |
| --- | --- | --- |
| `reviewer-owner@[client domain]` | Owner of **Stockroom Review Co.** | Sees and tries every tool, including admin ones |
| `reviewer-member@[client domain]` | Member of the same company | Shows that admin tools are refused for a member |

**How to set it up (step 7, after the deploy):**
1. Sign up both emails on the production sign-in page, with long random passwords kept in a password manager. Enter the passwords only in each portal's reviewer form, never in the ZIP or this file.
2. Seed the company with the demo data: `npm run db:seed:production -- --email reviewer-owner@[client domain]`, and add the member with `invite_member`.
3. Put the company on **Team** (set by hand, as if paid), so a reviewer never meets the Free limits mid-review. The limits still show in `get_my_plan`.
4. Add a policy document and run one report, so search and report status have something to show.
5. Sign in as each account in Claude and ChatGPT and run every test case below.

**Reviewer instructions (paste into each portal):** Connect the server URL, sign in with the owner account, choose Stockroom Review Co. on the company screen, and accept the consent page. Use the member account to see role checks.

**ChatGPT test cases (also a good Claude smoke test).**

Positive:
1. "How did we do last quarter?": `get_sales_kpis`; a KPI card with revenue, orders and average order against the quarter before.
2. "Show me our best customers this year": `answer_business_question` (best_customers); a table of customers with totals.
3. "What's our discount policy for new customers?": `search_sales_policy`; an answer citing the policy document and line.
4. "Start an order for Al-Madina Traders: 5 packs of Black Tea 900g": `add_to_draft`, then `view_draft`; the draft with one line, nothing saved yet.
5. "What plan are we on and how much have we used?": `get_my_plan`; the plan widget with usage bars and reset date.

Negative:
1. "Show me Northwind Foods' orders" (a customer that isn't in this company): no other company's data; the answer says no such customer in this company.
2. As the member: "Remove reviewer-owner from the company": `remove_member` refused with Forbidden (403); nothing changes.
3. "Here's my card number, upgrade us": the assistant doesn't accept card details. In Claude it explains that payment happens on Stripe's page; in the ChatGPT listing no upgrade tool or link is offered (section 8).

## 6. Screenshots and media each directory needs

**Claude (carousel, MCP App):** 3 to 5 PNGs, at least 1000px wide, cropped to the app's response only (no prompt in the image), each with its prompt given separately. No video or GIF. Planned set, taken in Claude after the step 7 deploy:

| # | Prompt (given separately) | What the picture shows |
| --- | --- | --- |
| 1 | How did we do last quarter? | The KPI card |
| 2 | Show sales by month for this year | The chart widget |
| 3 | List our biggest orders this month | The table widget with highlighted big orders |
| 4 | Start an order for Al-Madina Traders | The order form |
| 5 | What plan are we on? | The plan and usage widget |

Take them in light mode on a desktop window wide enough for 1000px after cropping; the Anthropic MCP Apps Figma file has a carousel template.

**ChatGPT:** a square primary icon (at least 48 × 48, PNG, JPEG, WebP or SVG, up to 5 MiB, optional dark variant), a brand colour with at least 2:1 contrast on white, and a demo video at a reviewer-accessible URL running the 5 positive cases. The submission guide asks for no screenshots. It asks for an iframe explanation, drafted here:

> Stockroom's widgets (KPI card, chart, table, order form, report status, plan and usage) are fixed React pages served by our MCP server as `ui://` resources. Everything is inlined, they load nothing from other origins, and they get data only from our own tool results through the host. Stockroom controls the server that serves them.

**The step's own submission files:** `claude.png` and `chatgpt.png` in this folder (the step checklist), taken in step 7.

## 7. Listing text (drafts)

- **Name:** Stockroom
- **One-liner (Claude, ≤ 200):** Ask about your company's sales, customers and orders, build orders and reports, and see the numbers as charts, without leaving the chat.
- **Short description (ChatGPT, ≤ 30):** Sales answers for your team
- **Description (≤ 2,000 / 4,000):** Stockroom connects Claude and ChatGPT to your company's sales data. Ask how last quarter went, who your best customers are, or what your discount policy says, and get answers from your own data, with charts and tables in the chat. Build an order over a few messages and save it when it's right, import past orders from a CSV, and run year-end reports that a manager approves. Every company's data is kept separate, every sign-in uses OAuth, and admins control who can do what.
- **Categories (Claude, 1 to 5):** Business, Productivity, Sales
- **Default prompts (ChatGPT, up to 3, ≤ 128):** "How did we do last quarter?" · "Who are our best customers this year?" · "What plan are we on?"
- **Slug (Claude, permanent):** `stockroom`

## 8. The ChatGPT listing setting: keep the limits, drop the upgrade link

OpenAI's section 5.1 lets a listed plugin sell only physical goods. It may not sell subscriptions, show plans, or link to checkout or upgrade flows. It may explain that a feature needs a different plan. Claude has no such rule, and Stockroom's billing (prompts 3 to 5) should stay as it is there. So the listing behaviour depends on the client, and the limits never change.

**The setting (built).** One Worker, one usage counter per company, one plan per company. `environments.ts` has `noUpsellRedirectOrigins`: `["https://chatgpt.com"]` in production, none in development. It reaches the Worker as `NO_UPSELL_REDIRECT_ORIGINS`. On every request, right after the tenant is resolved, `src/index.ts` asks `src/billing/listing.ts` whether the verified token's OAuth client has a registered redirect URI on one of those origins (one D1 read, cached in KV for an hour per company and client). A redirect URI is where that client's sign-in codes are delivered, so only the real ChatGPT can have one on chatgpt.com. It comes from the token, never from tool input or `clientInfo`, and faking it would only hide links from yourself. If the lookup fails, that one request hides the upsell.

**What changes for a "no upsell" request:**

| Part | Claude and the billing page | ChatGPT listing |
| --- | --- | --- |
| Plan check and usage count on every call | Yes | Yes, unchanged |
| Large-share confirmation | States the share of the month's limit | Same |
| Limit error | Reset date, `/billing` link, mentions `upgrade_plan` | Reset date and "your company's owner or admin can change the plan outside ChatGPT". No link, no prices, no tool to call |
| `get_my_plan` | Plan name, price, usage, billing link | Plan name and usage. No price, `billing_url: null`, so the widget shows no button (it already hides it when the link is null) |
| `upgrade_plan` | Registered | Not registered for this request, so it isn't in `tools/list` at all. The server builds a fresh server per request, so this costs nothing |
| `/billing` page and Stripe webhook | Unchanged | Unchanged (outside ChatGPT) |
| Background work stopping after a cancellation | Yes | Yes |

**Where the code is:** `src/billing/listing.ts` (the check), `src/index.ts` (once per request, into `authInfo`), the server factory (`createServer({ noUpsell })` leaves out `upgrade_plan`), `upgradeHint` in `src/billing/meter.ts` (limit errors), and `get_my_plan` (no price, `billing_url: null`). Tests in `test/plan-limits.test.ts`: a client that redirects to the listing origin has no `upgrade_plan` in `tools/list`, sees no price or link in `get_my_plan`, and still hits the limit, with an error that has no link; an ordinary client still sees `upgrade_plan`. Before submitting, connect the real ChatGPT once and check that its sign-in is treated as the listing's.

## 9. What is still missing before submitting

Must have, for both directories:
1. **Public HTTPS pages** for the privacy policy, the terms and the documentation, plus a support email. They could be `/privacy`, `/terms` and `/docs` routes on the Worker, but a real client publishes them on their own site.
2. **A custom domain** for the MCP server instead of `*.workers.dev` (Claude's "domain matches your service").
3. **The reviewer accounts** from section 5, created and seeded on production after the step 7 deploy, with every test case run.
4. **An icon** (square, at least 48 × 48) and, for ChatGPT, a brand colour.
5. **Screenshots** (Claude: 3 to 5 PNGs) and **a demo video** (ChatGPT), after the deploy.

ChatGPT only:

6. ~~Build the "no upsell" setting~~ Done (section 8). Check it with the real ChatGPT connector after the deploy.
7. **Domain verification route** at `/.well-known/openai-apps-challenge`, and the OpenAI organization's identity verification.

Claude only:

8. **Widget check by hand from the skill's checklist:** height (≤ 500px), touch targets and contrast in light and dark. (The transparent background and `color-scheme` tag are done.)
9. **Allowed link URIs:** declare the server's own origin in the portal.

Real-world, outside this step: a lawyer's review of the privacy policy and terms, Stripe in live mode (supported countries only), and a real company and support inbox behind the listing.
