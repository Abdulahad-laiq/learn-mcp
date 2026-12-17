# Eval results (automated run)

The newest run is first; earlier runs are kept below it. When two runs used different models, a difference can come from the model as well as from a change to the tools.

## Run 2026-12-17 with `claude-haiku-5-5`

Run 2026-12-17T16:04:02.684Z with `npm run evals -- --set evals/dashboard.json`, model `claude-haiku-5-5`, against https://<your-server>/mcp.

- **Choice only:** 20 of 20 chose a right tool (17 the expected one); widgets right in 15 of 16 that need one.
- **MCP connector run:** 10 of 10 called the expected tool without an error.
- **Screens (whole answer):** 8 of 10 showed every expected screen.
- **Tokens:** 552913 in, 11574 out, about $0.06.

### Part 1: choice only

| ID | Persona | Expected | Chosen | Verdict | Argument problems | Widget |
| --- | --- | --- | --- | --- | --- | --- |
| D01 | manager | get_sales_kpis | get_sales_kpis | pass | - | ok |
| D02 | manager | get_sales_kpis | get_sales_kpis | pass | - | ok |
| D03 | manager | get_company_settings | get_sales_kpis | pass_alternative | - | - |
| D04 | manager | get_company_settings | get_sales_kpis | pass_alternative | - | - |
| D05 | manager | get_sales_forecast | get_sales_forecast | pass | - | ok |
| D06 | manager | get_sales_forecast | get_sales_forecast | pass | - | ok |
| D07 | manager | get_sales_summary | get_sales_summary | pass | - | ok |
| D08 | staff | answer_business_question | answer_business_question | pass | - | ok |
| D09 | manager | answer_business_question | answer_business_question | pass | - | ok |
| D10 | manager | answer_business_question | answer_business_question | pass | - | ok |
| D11 | manager | list_orders | get_company_settings | pass_alternative | - | wrong |
| D12 | staff | search_sales_policy | search_sales_policy | pass | - | - |
| D13 | manager | answer_business_question | answer_business_question | pass | - | ok |
| D14 | manager | answer_business_question | answer_business_question | pass | - | ok |
| D15 | staff | open_order_form | open_order_form | pass | - | ok |
| D16 | staff | open_order_form | open_order_form | pass | - | ok |
| D17 | staff | get_import_status | get_import_status | pass | - | ok |
| D18 | staff | get_import_status | get_import_status | pass | - | ok |
| D19 | manager | generate_sales_report | generate_sales_report | pass | - | - |
| D20 | manager | get_report_status | get_report_status | pass | - | ok |

### Part 2: MCP connector (read-only tools only)

| ID | Expected | Called | Result | Screens expected | Screens check |
| --- | --- | --- | --- | --- | --- |
| D01 | get_sales_kpis | get_sales_kpis, get_company_settings | pass | kpi-card, chart | missing chart |
| D02 | get_sales_kpis | get_sales_kpis, get_company_settings | pass | kpi-card | ok |
| D03 | get_company_settings | get_sales_kpis, get_company_settings, answer_business_question, answer_business_question | pass | kpi-card, chart, table | missing chart; extra table |
| D05 | get_sales_forecast | get_sales_forecast, get_company_settings | pass | chart | ok |
| D07 | get_sales_summary | get_sales_summary, get_company_settings | pass | chart | ok |
| D09 | answer_business_question | answer_business_question, answer_business_question, get_company_settings | pass | table, table | ok |
| D11 | list_orders | get_company_settings, list_orders | pass | table | ok |
| D13 | answer_business_question | answer_business_question, get_company_settings | pass | table | ok |
| D17 | get_import_status | get_import_status | pass | report | ok |
| D20 | get_report_status | get_report_status | pass | report | ok |
