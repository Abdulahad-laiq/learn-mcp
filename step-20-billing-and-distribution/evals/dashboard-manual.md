# Step 19 dashboard eval: manual run

Run each prompt in a NEW chat, signed in to the step 19 server as the owner of a company with the demo data. Record the tools Claude or ChatGPT called (in order) and the screens that appeared. Mark **pass** when the screens match (order may differ), **partial** when a right screen came with an extra or a missing one, and **fail** otherwise. The expected answers are in `evals/dashboard.json`.

| ID | Intent | Prompt | Expected first tool | Expected screens | Claude: tools | Claude: screens | Claude | ChatGPT: tools | ChatGPT: screens | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| D01 | 1 | How did we do last quarter? | get_sales_kpis | KPI, chart |  |  |  |  |  |  |
| D02 | 1 | Are we up or down on the month before? Compare September 2026 with August. | get_sales_kpis | KPI |  |  |  |  |  |  |
| D03 | 2 | Give me the monthly sales review for September 2026. | get_company_settings | KPI, chart, table |  |  |  |  |  |  |
| D04 | 2 | Prepare a month-end review for August 2026 with two or three recommendations. | get_company_settings | KPI, chart, table |  |  |  |  |  |  |
| D05 | 3 | What's our sales forecast for the next three months? | get_sales_forecast | chart |  |  |  |  |  |  |
| D06 | 3 | Where are sales heading? Show me the trend and where it goes next. | get_sales_forecast | chart |  |  |  |  |  |  |
| D07 | 4 | Which products sold best this year? | get_sales_summary | chart |  |  |  |  |  |  |
| D08 | 4 | Give me a plain table of our top 10 products by revenue, no chart. | answer_business_question | table |  |  |  |  |  |  |
| D09 | 5 | Who are our best customers, and who has stopped buying from us? | answer_business_question | table, table |  |  |  |  |  |  |
| D10 | 5 | Which customers haven't ordered anything in the last 90 days? | answer_business_question | table |  |  |  |  |  |  |
| D11 | 6 | Show me the big orders from September 2026. | list_orders | table |  |  |  |  |  |  |
| D12 | 0 | Can I give Madina Traders 15% off their next order? | search_sales_policy | none (text only) |  |  |  |  |  |  |
| D13 | 7 | Where does our revenue come from, city by city? | answer_business_question | table |  |  |  |  |  |  |
| D14 | 7 | Break our revenue down by product category. | answer_business_question | table |  |  |  |  |  |  |
| D15 | 8 | Start an order for Madina Traders: 10 of Black Tea 900g. Let me check it before it's saved. | open_order_form | form |  |  |  |  |  |  |
| D16 | 8 | I want to enter an order but I don't remember the product names. | open_order_form | form |  |  |  |  |  |  |
| D17 | 9 | Has my CSV order import finished? | get_import_status | report |  |  |  |  |  |  |
| D18 | 9 | Which rows failed in my last import, and why? | get_import_status | report |  |  |  |  |  |  |
| D19 | 10 | Prepare the sales report for July to September 2026 so I can approve it. | generate_sales_report | report |  |  |  |  |  |  |
| D20 | 10 | How far along is the sales report I started? | get_report_status | report |  |  |  |  |  |  |

## Totals

| Client | Pass | Partial | Fail |
| --- | --- | --- | --- |
| Claude |  |  |  |
| ChatGPT |  |  |  |

## What I changed after the first pass

- 
