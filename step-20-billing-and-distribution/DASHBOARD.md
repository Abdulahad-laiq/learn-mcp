# Step 19 dashboard design: intent-driven sales dashboard

The user asks in plain language and the model builds the screen from a small
library of **approved parts** (book lesson 20.10). The model picks the tools,
and each tool already links to the one widget that shows its result. The model
never writes HTML. Every number comes from live Neon data (or the user's
Durable Object, the import queue or the report Workflow) through the tenant
module. The company comes from the signed-in token, never from the model or
the widget.

## The widget library (built in prompt 3)

| Widget | `ui://` resource | Shows | Fed by |
| --- | --- | --- | --- |
| KPI card | `ui://stockroom/kpi-card.html` | 1 to 4 headline numbers, each with a change against the previous period | `get_sales_kpis` (new) |
| Chart | `ui://stockroom/chart.html` | A line over time, or bars by product or customer, with optional headline tiles, switch buttons and a dashed forecast series | `get_sales_summary`, `get_sales_forecast` (new) |
| Table | `ui://stockroom/table.html` | Rows with typed columns (text, money, date, count), paging, and large sales highlighted | `list_orders`, `answer_business_question` |
| Form | `ui://stockroom/form.html` | The order form: pick a customer and products, then Create order (which calls `create_order` through the host) | `open_order_form` |
| Report | `ui://stockroom/report.html` | Progress and result of background work: a report run (Workflow) or an import (Queue), with Check progress | `get_report_status`, `get_import_status` |

Shared rules for every part: one prop shape (`title`, `period`, `currency`,
`data`), host theme variables, text rendered as text (never `innerHTML`, lesson
20.7), small payloads (at most 50 rows or 24 points), and a short text summary
next to each result, so the answer still works in a client that doesn't render
widgets.

## Ten intents

| # | The user asks | Tools (in order) | Skill | Widgets on screen |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `get_sales_kpis` (quarter vs the quarter before), `get_sales_summary` group_by month | none | KPI card + chart |
| 2 | "Give me the monthly sales review for November" | `get_company_settings`, `get_sales_kpis`, `get_sales_summary` by month, `answer_business_question` (top products, best customers), `list_orders`, `search_sales_policy` | `monthly-sales-review` 1.1.0 (+ `company-playbook` if the company has one) | KPI card + chart + tables, then a written review |
| 3 | "Show me last quarter's sales forecast" | `get_sales_summary` group_by month, `get_sales_forecast` (new: a simple trend from the monthly totals, clearly labelled as an estimate) | none | Chart (actuals + dashed forecast) |
| 4 | "Which products sold best this year?" | `get_sales_summary` group_by product (or `answer_business_question` top_products for a plain table) | none | Chart (bars), or table |
| 5 | "Who are our best customers, and who stopped buying?" | `answer_business_question` best_customers, then inactive_customers | none | Two tables |
| 6 | "Show me last week's big orders" | `get_company_settings` (large-sale threshold), `list_orders` for the week | none | Table, with big orders highlighted |
| 7 | "Where does our revenue come from, by city and by category?" | `answer_business_question` revenue_by_city, revenue_by_category | none | Two tables |
| 8 | "Start an order for Acme: 10 of the blue shelving units" | `find_products`, `open_order_form` (prefilled) | none | Form; the user presses Create order |
| 9 | "How's my CSV import going?" | `get_import_status` | none | Report widget (rows done, failed rows to import again) |
| 10 | "Prepare the month-end report and send it for my approval" | `start_sales_report` (or `generate_sales_report` as a Task), `get_report_status`, then `approve_report` in the chat | `monthly-sales-review` for the content | Report widget; approval is asked in the chat with a sealed confirmation (admins only) |

A question with no data to show, for example "Can I give Acme 15% off?", gets
**no widget**. `search_sales_policy` answers in text with a citation, or says
the policies don't cover it. Choosing *not* to show a screen is part of the
design.

## What was built (prompts 3 and 4)

- **Props:** `src/widgets/views.ts` (Zod) defines the KPI, table and chart views with one base (title, period, currency, note). A table can point at rows the tool already returns (`rowsFrom`) instead of copying them.
- **Widgets:** `widgets/src/lib/` holds the shared parts (header, KPI tiles, table, chart, view buttons, formats, theme). Each screen is a small entry file.
- **New tools:**
  - `get_sales_kpis`: read-only; revenue, orders and average order against the period before (whole months against the same months before).
  - `get_sales_forecast`: read-only; a straight-line trend through 3 to 24 months, 1 to 3 months ahead, always labelled an estimate.
- **Newly linked:** `answer_business_question` shows the table; `get_import_status` shows the report.
- **Descriptions:** each screen's resource says when it fits, and every tool that shows it repeats that line.
- **Settings:** every view carries the company's currency, and `list_orders` highlights orders at or above the large-sale threshold.
- **Skill:** `monthly-sales-review` 1.1.0 opens with the KPI card, uses tables for the drivers, and allows at most four screens.
- **Kept:** widget calls go through the host as the signed-in user (lesson 20.4), read tools keep `readOnlyHint`, writes keep their confirmations, and the cross-tenant suite covers both new tools.

## Where a fixed UI is better (for the retrospective)

The order form is really a fixed screen. Entering an order is a known task
with known fields, so the model only decides *when* to open it, not what goes
on it. The same goes for the approval step. We'll test this idea in prompt 6.
