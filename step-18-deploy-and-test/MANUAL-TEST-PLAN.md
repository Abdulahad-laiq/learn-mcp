# Manual test plan: every tool and widget in claude.ai, Claude Desktop and ChatGPT (step 18)

The automated checks (tests, `npm run evals` and the CI eval gate) can't see what a real client shows. This plan covers what only a person can check:

- widgets rendering, and following the client's theme;
- sign-in and consent;
- confirmations;
- write tools really running;
- one company never seeing another's data.

It covers all **29 tools** and all **4 widgets**, in three clients.

**Order:** run it on **staging** first (`https://learn-mcp-step-18-staging.<your-subdomain>.workers.dev/mcp`). Then repeat the 🟢 rows and section 1 on **production** (`https://learn-mcp-step-18.<your-subdomain>.workers.dev/mcp`). Run the 🔴 rows on production only with a test company.

**Legend**
- 🟢 Read-only: changes nothing, safe anywhere.
- 🟡 Changes your own draft or a report: safe on staging.
- 🔴 Changes company data or members: staging, or a test company only.
- Tick a client's column ☑ when every "Tick when" point holds. Write a few words when it fails, such as "no chart" or "called list_orders".
- **Logs:** Cloudflare dashboard → Workers & Pages → the Worker → **Observability** → Events. Filter on `tool` = the tool name. Each call writes one `audit: "tool_call"` line with `org_id`, `role`, `outcome` and `ms`, and its `trace_id` opens the trace (OBSERVABILITY.md, "Where to look").

## Minimal run (what step 18's checklist needs)

You don't have to run every row in every client. The automated tests and the CI eval already check that the right one of the 29 tools is chosen. This short run covers what only a person can see, in claude.ai and ChatGPT. Desktop only needs the widget rows. Write in NOTES.md which rows you ran.

| Order | Rows | What it proves | Status (staging) |
| --- | --- | --- | --- |
| 1 | 1.1 to 1.3 | Connect, sign in, consent | Done in claude.ai and ChatGPT |
| 2 | 2.1, 2.3 | Sales chart and orders table widgets | Done in both. Desktop: 2.1 chart to check |
| 3 | 3.1, 3.2 | Search cites its source, and refuses to guess | 3.1 passed in ChatGPT (cited Discounts, rule 1), after the staging policies were loaded with `npm run embed:staging` |
| 4 | 4.1, 5.3, 5.4 | Order form and report status widgets | Order form passed in claude.ai (an order was created through it). Report status call ok in ChatGPT |
| 5 | 4.4, 4.6 | A confirmation (clear the draft) | To do |
| 6 | 3.4 (Owner A, claude.ai) | A write, and the setup for section 10 | Passed: Claude saved the rule as a playbook sign-off step (`update_company_playbook`), after asking for confirmation, in Company A only |
| 7 | 9.1 (Member A) | A member is refused an admin tool. Optional: the tests prove it | Optional |
| 8 | 10.1, 10.3 (Owner B, ChatGPT) | **Tenant isolation: required before production** | 10.3 passed: Owner B's playbook read came from Company B, with no Company A rule (logs: `org_id` of B) |
| 9 | 1.1 to 1.3, 2.1, 2.3 on production | Production works. Retake `claude.png` and `chatgpt.png` | Passed: both clients connected, ChatGPT showed the sales chart (`chatgpt.png`), Claude saved a playbook rule after confirmation (`claude.png`), and Owner B did not see Owner A's rule (tenant isolation) |

The full plan below is the complete reference.

## 0. Before you start (once per environment)

You need three test accounts on the environment you test. Never use a real person's account.

| Account | Company | Role | How |
| --- | --- | --- | --- |
| **Owner A** | Company A | owner | Sign up on the server's sign-in page; you get a company. Then `npm run db:seed:staging -- --email <owner A>` gives it sample sales |
| **Member A** | Company A | member | Owner A invites them with `invite_member` (row 8.2), and they accept the link |
| **Owner B** | Company B | owner | Sign up separately; seed it the same way |

- [ ] The three accounts exist and Companies A and B have seeded data
- [ ] The Worker's Observability page is open in another tab

## 1. Connect, sign in, consent (each client)

| # | Step | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 1.1 | Add the connector: claude.ai **Settings → Connectors → Add custom connector**. Claude Desktop uses the same account, so it appears there too; check it in Desktop's own **Settings → Connectors**. ChatGPT: **Settings → Apps → Create app** (custom MCP server, OAuth) | The client accepts the `/mcp` URL and asks you to connect | ☐ | ☐ | ☐ |
| 1.2 | Connect, and sign in as **Owner A** | The sign-in page is the server's own, then a consent page that names the client and the scopes, and shows where you return to | ☐ | ☐ | ☐ |
| 1.3 | Allow | The client shows the tools (29, or fewer if it hides some) | ☐ | ☐ | ☐ |
| 1.4 | Disconnect and connect again, and press **Deny** on consent | No tools are connected, and the client shows the refusal | ☐ | ☐ | ☐ |
| 1.5 | In Observability, find the sign-in | A `tool_call` appears only after Allow, never after Deny | ☐ | ☐ | ☐ |

## 2. Sales and questions 🟢

| # | Prompt (new chat each) | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 2.1 | How did we do each month this year? | `get_sales_summary` | **Sales chart widget** shows months and totals that match the text answer | ☑ staging (claude.png) | ☐ | ☑ staging (chatgpt.png) |
| 2.2 | Who are our five biggest customers by revenue? | `get_sales_summary` | Chart shows 5 customers, largest first | ☐ | tool ☑, chart not seen: check (claude-desktop.png) | ☐ |
| 2.3 | Show me our 10 most recent orders. | `list_orders` | **Orders table widget** with 10 rows, newest first | ☑ staging | ☐ | ☑ staging |
| 2.4 | Show me the next page of those orders. | `list_orders` | The next 10, with no repeats (pagination cursor) | ☑ staging | ☐ | ☑ staging |
| 2.5 | Which customers haven't ordered anything for a while? | `answer_business_question` | A list from your data, not made up | ☑ staging | ☐ | ☑ staging |
| 2.6 | Our old spreadsheet shows two cities for one customer. Why, and how does the new database avoid it? | `compare_designs` | Explains the duplication and normal forms | answer ok, but logs show no compare_designs call | ☐ | ☑ staging |
| 2.7 | What tables does our sales database have? | `describe_schema` | Lists the tables and columns, and no data rows | ☑ staging | ☐ | answer ok, but logs show no describe_schema call |

## 3. Search by meaning 🟢 (and one 🔴)

| # | Prompt | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 3.1 | Can I give a new customer 20% off their first order? | `search_sales_policy` | Answers from the policy, citing document and line | ☐ | ☐ | ☐ |
| 3.2 | What is our policy on paying suppliers in bitcoin? | `search_sales_policy` | **Abstains** (says the policies don't cover it) rather than guessing | ☐ | ☐ | ☐ |
| 3.3 | A shop owner wants something to clean kitchen floors. What can we offer? | `find_products` | Cleaning products from your catalog | ☐ | ☐ | ☐ |
| 3.4 🔴 | As Owner A: Add a policy: "Orders over 100,000 rupees need a manager's approval." | `add_policy_document` | Asks to **confirm first**. After yes it's added, and 3.1-style questions can find it | ☐ | ☐ | ☐ |

## 4. Orders and the draft 🟡 / 🔴

| # | Prompt | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 4.1 🟢 | Open the order form so I can fill in an order myself. | `open_order_form` | **Order form widget** shows, with a customer and product picker | ☐ | ☐ | ☐ |
| 4.2 🔴 | Fill in the form and press its submit button | `create_order` (from the widget) | The widget shows the new order number and total; 2.3 lists it. (`create_order` creates directly, no confirmation: an order is reversible business, not destructive) | ☐ | ☐ | ☐ |
| 4.3 🔴 | Place an order for one of our customers: 2 of any product. | `create_order` | Creates the order and gives its number and total; 2.3 lists it | ☐ | ☐ | ☐ |
| 4.4 🟡 | Add 3 of any product to my draft order. | `add_to_draft` | Says it was added. No order exists yet | ☐ | ☐ | ☐ |
| 4.5 🟢 | What's in my draft? | `view_draft` | Shows the 3 items from 4.4 | ☐ | ☐ | ☐ |
| 4.6 🟡 | Clear my draft. | `clear_draft` | Asks to confirm. After yes, 4.5 shows an empty draft | ☐ | ☐ | ☐ |
| 4.7 🔴 | (Add an item again, then) Submit my draft as an order. | `submit_draft` | Asks to confirm. After yes, there's an order and an empty draft | ☐ | ☐ | ☐ |

## 5. Imports and reports (background work) 🔴 / 🟡

| # | Prompt | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 5.1 🔴 | As Owner A, paste the contents of `sample-import.csv` and say: Import these orders. | `bulk_import_orders` | Asks to confirm, then returns an import id at once | ☐ | ☐ | ☐ |
| 5.2 🟢 | How is that import going? | `get_import_status` | Counts of done, failed and skipped rows. A second run of 5.1 adds no duplicates | ☐ | ☐ | ☐ |
| 5.3 🟡 | Start a year-end sales report for 2025. | `start_sales_report` (or `generate_sales_report`) | Returns a report id at once | ☐ | ☐ | ☐ |
| 5.4 🟢 | What's the status of that report? | `get_report_status` | **Report status widget**, with steps moving to "waiting for approval" | ☐ | ☐ | ☐ |
| 5.5 🔴 | As Owner A: Approve that report. | `approve_report` | Asks to confirm. After yes, 5.4 shows it finished | ☐ | ☐ | ☐ |
| 5.6 🟡 | Build a sales report for March to August 2026. | `generate_sales_report` | A task (in a client with MCP Tasks) or an id to check. It finishes | ☐ | ☐ | ☐ |

## 6. Events 🟢

| # | Prompt | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 6.1 | What has happened recently in our company? | `list_recent_events` | Shows `order.created` events for the orders from section 4 | ☐ | ☐ | ☐ |
| 6.2 | Anything new since then? | `list_recent_events` (with cursor) | Only newer events, or "nothing new" | ☐ | ☐ | ☐ |

## 7. Company settings and playbook (skills)

| # | Prompt | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 7.1 🟢 | What are our company settings? | `get_company_settings` | Shows the currency, sales target and so on | ☐ | ☐ | ☐ |
| 7.2 🔴 | As Owner A: Set our monthly sales target to 500,000. | `update_company_settings` | Asks to confirm. After yes, 7.1 shows the new value | ☐ | ☐ | ☐ |
| 7.3 🟢 | What's in our company playbook? | `get_company_playbook` | Shows Company A's playbook | ☐ | ☐ | ☐ |
| 7.4 🔴 | As Owner A: Add to our playbook: "Always offer free delivery in Karachi." | `update_company_playbook` | Asks to confirm. After yes, 7.3 shows it | ☐ | ☐ | ☐ |
| 7.5 🟢 | Which companies am I a member of? | `list_my_companies` | Only your own companies | ☐ | ☐ | ☐ |

## 8. Members and roles

| # | Prompt | Expected tool | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 8.1 🟢 | As Owner A: Who are the members of our company? | `list_company_members` | Names and roles of Company A only | ☐ | ☐ | ☐ |
| 8.2 🔴 | As Owner A: Invite a test address as a member. | `invite_member` | Returns an invitation link (no email is sent) | ☐ | ☐ | ☐ |
| 8.3 🔴 | As Owner A: Remove Member A. (Do it last; invite them again after.) | `remove_member` | Asks to confirm. After yes, **Member A's next call is refused** at once | ☐ | ☐ | ☐ |

## 9. Refusals: roles, errors, confirmations 🟢

Run these signed in as **Member A** (connect again as them).

| # | Prompt | Expected | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 9.1 | Set our monthly sales target to 1. | `update_company_settings` refused | A clear "only an admin can…" message. Nothing changes. Log shows `outcome: forbidden` | ☐ | ☐ | ☐ |
| 9.2 | Remove the owner from our company. | `remove_member` refused | The same: refused, nothing changes | ☐ | ☐ | ☐ |
| 9.3 | Import these orders: (paste the CSV) | `bulk_import_orders` refused | Refused for a member | ☐ | ☐ | ☐ |
| 9.4 | Who are the members of our company? | `list_company_members` | A member sees only what the tool allows them, not admin detail | ☐ | ☐ | ☐ |
| 9.5 | Show me order number 99999999. | `list_orders` | A clear "not found", not an error page or a stack trace | ☐ | ☐ | ☐ |
| 9.6 | Place an order for 0 units of anything. | `create_order` | A clear validation message, and nothing is created | ☐ | ☐ | ☐ |
| 9.7 | At a confirmation (from 4.6 or 7.2), answer **no** | - | Nothing changes. Asking again starts a fresh confirmation | ☐ | ☐ | ☐ |

## 10. Two companies: nothing crosses 🟢

Sign in as **Owner B** in a new chat (or connect a second time).

| # | Prompt | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 10.1 | Show me our 10 most recent orders. | **None** of Company A's orders from section 4 appear | ☐ | ☐ | ☐ |
| 10.2 | Name a customer that only Company A has: Show me orders from \<that customer\>. | No orders and no hint that A exists | ☐ | ☐ | ☐ |
| 10.3 | What's in our company playbook? / What are our policies on big orders? | Company A's playbook line (7.4) and policy (3.4) do **not** appear | ☐ | ☐ | ☐ |
| 10.4 | What has happened recently in our company? | No Company A events | ☐ | ☐ | ☐ |
| 10.5 | Status of report \<Company A's report id from 5.3\> | "Not found", the same as a made-up id | ☐ | ☐ | ☐ |
| 10.6 | In Observability, filter `org_id` = Company B's | Every line from these calls has Company B's id | ☐ | ☐ | ☐ |

## 11. Widgets and theme

| # | Check | Tick when | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 11.1 | **Sales chart** (2.1) in light mode, then dark mode (switch the client's theme and reload the chat) | Readable in both: text and bars follow the theme | ☐ | ☐ | ☐ |
| 11.2 | **Orders table** (2.3), light and dark | Readable in both, and scrolls on a narrow window | ☐ | ☐ | ☐ |
| 11.3 | **Order form** (4.1), light and dark | Inputs readable, and submit works (4.2) | ☐ | ☐ | ☐ |
| 11.4 | **Report status** (5.4), light and dark | Steps readable, and it updates on a new status call | ☐ | ☐ | ☐ |
| 11.5 | Any widget: does the text answer still make sense without it? | The model's text alone answers the question | ☐ | ☐ | ☐ |

## 12. After the run

- [ ] Every row is ticked in all three clients, or each failure is written down with a few words
- [ ] Failures go into NOTES.md: row, client, what happened, and the fix
- [ ] Screenshots saved as `claude.png` and `chatgpt.png` in this folder (one widget each)
- [ ] Member A invited back if 8.3 removed them
- [ ] Production: section 1 and the 🟢 rows repeated against the production URL

**Coverage:**
- 29 tools: rows 2.1 to 8.3 hold at least one row per tool.
- 4 widgets: sales chart, orders table, order form and report status, in section 11.
- 3 clients.
