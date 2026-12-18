# Step 21 screens: intent-driven Stockroom Inventory

The user asks in plain language, and the model picks the tool. Each tool already
links to the one screen (widget) that shows its result, through
`_meta.ui.resourceUri` (book lesson 20.10). The model never writes HTML. Every
number comes from live Neon data through the tenant module, and the company
comes from the signed-in token, never from the model or the widget.

## The four screens (instruction 5)

| Screen | `ui://` resource | Shows | Fed by |
| --- | --- | --- | --- |
| Inventory dashboard | `ui://stockroom/dashboard.html` | Stock value, low and out-of-stock counts, open purchase orders, and the five items running lowest. Buttons ask the chat for the stock table or the reorder form | `get_inventory_kpis` |
| Stock table | `ui://stockroom/stock-table.html` | Stock on hand per product and location, low items first with a Low or Out chip, Load more, and Reorder low items | `get_stock_levels`, `list_low_stock` |
| Reorder form | `ui://stockroom/reorder-form.html` | One supplier's low items with suggested quantities to tick and change, the lead time, the minimum order, an estimate, and Create draft (which calls `create_purchase_order` through the host) | `open_reorder_form` (new, read-only) |
| Purchase order card | `ui://stockroom/po-card.html` | Supplier, status, lines and total, with Approve while it is a draft (which calls `approve_purchase_order`) and Cancel, which hands the cancellation to the chat | `get_purchase_order`, `create_purchase_order`, `approve_purchase_order` |

Step 20's plan screen (`ui://stockroom/plan.html`, from `get_my_plan`) stays.

Rules every screen keeps:

- **Standard MCP Apps only.** Each screen uses `@modelcontextprotocol/ext-apps` and nothing Claude-only or ChatGPT-only, so the same file works in both.
- **Data shown as text.** Company data is never rendered as HTML (lesson 20.7).
- **Small payloads.** At most 50 rows a page, and 5 items on the dashboard.
- **Text beside every result.** Each tool returns a short text summary, so the answer still works in a client that shows no widgets.
- **The server decides.** A button calls one of our tools through the host, as the signed-in user, and the server checks the company, the role, the input and the rate limit again. So a staff member who presses Approve gets the server's 403 message. Cancelling needs a typed confirmation (step 16), so the card asks the chat rather than calling `cancel_purchase_order` itself.
- **The model stays in charge of the flow.** A widget can't swap itself for another screen. "Reorder low items" sends a chat message (`app.sendMessage`), and the model then picks `open_reorder_form`.

## Five intents (and one with no screen)

| # | The user says | First tool | Screen |
| --- | --- | --- | --- |
| 1 | "How are we doing?", "anything I should worry about?" | `get_inventory_kpis` | Dashboard |
| 2 | "How much do we have?", "show me our stock" | `get_stock_levels` | Stock table |
| 3 | "What's running out?", "what should we reorder?" | `list_low_stock` | Stock table (low only) |
| 4 | "Let's reorder", "order more from Indus Foods" | `open_reorder_form` | Reorder form |
| 5 | "Show me PO-1001", "approve PO-1001" | `get_purchase_order` / `approve_purchase_order` | Purchase order card |
| 0 | A question with a one-line answer ("who supplies our oil?", "what are Indus Foods' terms?") | `find_products`, `search_supplier_terms`, `list_suppliers` | None: text |

Intents 3 and 4 are the pair most easily confused. "What should we reorder?" is
a question, so it gets the read-only table. "Let's reorder" is an action, so it
gets the form. Both tool descriptions say so in the same words, with the other
tool's name.

## How the choice is written down

- Each screen's `use` line in `src/widgets/resources.ts` is its intent. It is the resource's description, and every tool that shows the screen ends its description with the same sentence (`shows(...)`), so the model reads the same words in both places.
- Tool descriptions start with what the tool does and then say when to use it, with the user's own words in quotes. They also say which tool to use instead for the neighbouring intent.
- `evals/dashboard.json` has two requests for each intent. `evals/prompts.json` has 24 requests across every tool. `test/evals.test.ts` checks both against the real tool list with no model: the tool exists, the arguments are in its schema, the screen is the one that tool shows, and every screen has a request that should open it. `npm run evals:dashboard` asks a real model (instruction 8).
