Live /mcp URL: https://learn-mcp-step-09.nafees-banquet123.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

## What changed from step 8

- **Its own resources.** The Worker is `learn-mcp-step-09`. Like earlier steps, it has resources of its own, and step 08 is untouched and still live:
  - D1 sign-in database `learn-mcp-step-09-auth`
  - KV cache `learn-mcp-step-09-cache`
  - Neon branches `step-09` and `step-09-dev`, in the shared project and in `learn-mcp-tenant-bigretail`
  - Hyperdrive configs for both databases, with caching off
- **The Cloudflare CLI instead of Wrangler.**
  - I committed the plain copy first, then ran `cf migrate`, which turned `wrangler.jsonc` into a typed `cloudflare.config.ts`.
  - The D1 migrations folder was its only follow-up item, and it is already the default `./migrations`.
  - I moved the build to Cloudflare's Vite plugin (`vite.config.ts`, which now holds the `zod/v4` alias) and removed Wrangler. The scripts now use `cf`: `cf dev`, `cf deploy`, `cf d1 migrations apply <id>`, `cf d1 raw`.
  - The entry point is imported with `with { type: "cf-worker" }`, so `cf workers types` also types the Worker's exports for the tests.
  - `BETTER_AUTH_URL` now depends on the mode in `cloudflare.config.ts`, because a `.dev.vars` value no longer overrides a text binding.
  - **Windows note:** in WSL, git sees every file as changed (Windows git turns line endings into CRLF, and WSL's git doesn't), so `cf migrate` refused to run. My real tree was clean, so I ran it with `--force`. The local runtime also can't secure its state folder on the `D:` drive, so on `/mnt/...` the local state goes to `~/.cloudflare-state/learn-mcp-step-09` instead (`scripts/local-state.ts`).
- **Hyperdrive, with the password kept out of the chat.** `npm run db:app-role:step` sets a new password for `stockroom_app` and writes the request to a git-ignored `hyperdrive-<name>.json`. I ran `npx cf hyperdrive create --body ...` myself and gave Claude only the ID.
- **Three widgets** (React, in `widgets/`), each built by `npm run build:widgets` into **one self-contained HTML file**, with React, the MCP Apps client and the CSS inlined. The sandbox blocks scripts from other sites, so a page that loaded React from a CDN would render blank.

| Screen | Tool that shows it | What it does from inside the chat |
| --- | --- | --- |
| Orders table (`ui://stockroom/orders-table.html`) | `list_orders` | **Load more orders** calls `list_orders` again with the next cursor and the same filters |
| Sales chart (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | **By month / By product / By customer** call `get_sales_summary` again with a new grouping |
| Order form (`ui://stockroom/order-form.html`) | `open_order_form` (new, read-only) | **Create order** calls `create_order`, then tells the model quietly with `updateModelContext` |

- **How a widget calls a tool back.** The widget calls `app.callServerTool(...)`. The **host** sends that call to `/mcp` with the user's token, so the server checks the token, the company and the role exactly as it does for the model. The widget never holds a token and never calls `/mcp` itself (book lesson 20.4).
- **Only standard APIs.** Every widget uses only `@modelcontextprotocol/ext-apps`: `registerAppTool`, `registerAppResource`, `useApp`, `useHostStyles`, `callServerTool` and `updateModelContext`. There is nothing Claude-only or ChatGPT-only, and no `window.openai`.
- **A text answer behind every screen.** Every tool still returns a short text summary next to its structured content. A client that shows no widgets still gets a useful answer: `open_order_form`'s text lists the customers and products, and tells the model to confirm with the user and call `create_order`.
- **Fixed screens the model picks (book lesson 20.10).** The model chooses a tool, and with it a screen, then fills that screen with data. It never writes HTML. I rewrote the tool descriptions so each says which question it answers and which screen it shows.

## Letting the model choose the widget

These prompts should each bring up a different screen:

| Prompt | Expected tool and screen |
| --- | --- |
| "Show me last month's orders" | `list_orders`: the orders table |
| "What did Madina Traders order this year?" | `list_orders` (customer filter): the orders table |
| "Chart our sales by month" | `get_sales_summary` (group_by month): the sales chart |
| "Who are our best customers?" | `get_sales_summary` (group_by customer): the sales chart |
| "I want to enter a new order" | `open_order_form`: the empty form |
| "New order for Madina Traders: 3 Black Tea 900g" | `open_order_form` with a draft, or `create_order` if the user asks for it to be done in the chat |

## Payload, theming and accessibility

- **Payload.** Each widget page is about 450 KB, because React and the MCP Apps client are inlined. The host fetches it once per screen, not with every result. Results stay small: `list_orders` returns at most 50 orders a page, the chart returns at most 50 groups, and the form's lists stop at 200 customers and 200 products, with a note when they're cut. A test fails if a page grows past 600 KB.
- **Theming.** The widgets use the host's own colour and font variables (`useHostStyles`), with a light and a dark fallback for each, and follow the host's theme. There are no hard-coded white boxes.
- **Accessibility.** The widgets use real tables, labels and buttons, and work from the keyboard with a visible focus ring. Every chart bar shows its value as text, so nothing relies on colour or bar length alone. Status and error messages are announced to screen readers.
- **Untrusted text.** All data is rendered as text by React, never as HTML, so a customer named `<img src=x onerror=...>` shows up as characters (book lesson 20.7).

## Tenant isolation

- The widget pages hold no data. They are the same HTML for everyone, and data arrives only in each tool result, checked for that caller.
- Every tool a widget calls (`list_orders`, `get_sales_summary`, `create_order`) goes through the host as the signed-in user. It re-checks the token, the membership and the role on that call, and runs inside `forTenant`, under forced row-level security.
- `open_order_form` reads the company's customers and products with fixed SQL inside `forTenant`, and never takes a company from input.
- `test/tenancy/cross-tenant.test.ts` now covers `open_order_form`, including a draft that names the other company's customer, and checks that `resources/list` offers only the three widget pages, that nothing in them leaks either company's data, and that every tool is in the suite.
- `test/widgets.test.ts` checks:
  - which tool links to which `ui://` page, and that no other tool does
  - that each page is self-contained HTML with the MCP Apps MIME type
  - that the form shows only the caller's own catalog, and that a company with none gets an empty form
  - that opening the form saves nothing
- `npm test`: 23 files, 271 tests, all passing.

## Deployed and verified

- Deployed on 2026-12-10 as `learn-mcp-step-09`, with its own D1, KV, Hyperdrive configs and a fresh `BETTER_AUTH_SECRET`. I passed the secret to the first deploy from a temporary file that the command then deleted.
- Before testing, `/mcp` returned 401 without a token, and the sign-in discovery pointed at the step 09 URL.
- Test users, each seeded with the sample sales (475 order lines) by `npm run db:seed:step`:
  - **bitscalebot@gmail.com**, "Bitscale bot's company", used in Claude
  - **umer.laiq123@gmail.com**, "Abdul Ahad Laiq's company", used in ChatGPT

| What I asked | Claude | ChatGPT | Screenshot |
| --- | --- | --- | --- |
| "Show me last month's orders" | `list_orders` ran on the Step 09 connector and showed the orders table for November 2026: 19 orders (SO-1222 to SO-1240) totalling 576,200. Saddar Mini Mart was the top customer, with 4 orders worth 221,270, about 38% of the month | `list_orders` showed the orders table: the same 19 November orders (SO-1222 to SO-1240), newest first, on one page | `claude.png` |
| "Chart our sales by month" | `get_sales_summary` showed the sales chart: 7,353,830 from 245 orders, December 2025 to November 2026, peaking in July 2026 (889,510). Claude noted about 20 orders every month, so the growth came from bigger orders, and that November was about 29% below October | `get_sales_summary` showed the sales chart: Rs. 7.35M revenue, 245 orders, average Rs. 30,016, largest Rs. 107,470, with monthly bars from December 2025 to November 2026. July 2026 was highest (Rs. 889,510) and December 2025 lowest (Rs. 399,590) | `chatgpt.png` |
| "I want to enter a new order" | `open_order_form` opened the order form straight away, saying nothing is saved until I press Create order. I created **SO-2007** for Saddar Mini Mart on 2026-12-10, total 2,950.00, from the form | **No form at first:** ChatGPT asked for the customer in text instead of calling `open_order_form`. I changed the tool's description to say "call it straight away, even with no details", and redeployed, then refreshed the connector. When I asked "Open the order form", the form opened, and I created **SO-2006** for Rehman Cash & Carry on 2026-12-10, total 1,450.00, from it | `claude_orderform.png`, `chatgpt_orderform.png` |

**Differences between clients:**
- ChatGPT answered in Roman Urdu, because I wrote to it that way, but the widgets stayed the same, since they only show the data.
- Claude opened the order form at once. ChatGPT was more cautious: it asked for the customer before opening it, until the description told it to open the form first.
- Claude checked my other Stockroom connectors before picking Step 09 ("Comparing connectors"), so I keep only one step's connector on in a chat.
- The widgets look almost the same in both: the same tiles, buttons and bars, in each host's own font and colours.
- In ChatGPT, the model's text under the form still said no order had been created yet, although the form showed SO-2006. The order did save; the model just wrote its text before I submitted. The form's `updateModelContext` tells it about the order for the next turn. Claude tags a custom connector "Unverified" because it isn't in Claude's directory; that's expected and not an error.

## Practice questions

I answered all fifteen practice questions on my own, then checked them against the key. For any I got wrong, I read why each wrong option fails and studied the concept behind it.

## Submission evidence

- `claude.png`: the sales chart (tiles, By month / By product / By customer, bars with values) in Claude.
- `chatgpt.png`: the same sales chart in ChatGPT, with the same numbers.
- `claude_orderform.png`: the order form in Claude after creating SO-2007.
- `chatgpt_orderform.png`: the order form in ChatGPT after creating SO-2006.

## Reflection

- **What I learned:** a screen in the chat is still just MCP. A tool names a `ui://` resource in its `_meta`, the host shows that page in a sandbox and hands it the tool's result, and a button in the page calls a tool back through the host, as the signed-in user, with all of the server's checks. So the widget adds a face, not a new way in, and the tool's text answer still has to stand on its own for clients that show no screens.
- **What was hard and how I got past it:** moving the step from Wrangler to the new Cloudflare CLI on Windows. `cf migrate` thought my clean tree had changes (CRLF line endings seen from WSL), and the local runtime couldn't secure its state folder on the `D:` drive. I checked git status in GitHub Desktop before forcing the migration, and moved the local state to my Linux home folder.
- **What I will learn next on my own:** how to test a widget in a test host with sample results, for each of its states, before trying it in Claude and ChatGPT, and how far I can shrink the widget pages. After that, Skills over MCP in step 10.
