# Eval results (automated run)

The newest run is first; earlier runs are kept below it. When two runs used different models, a difference can come from the model as well as from a change to the tools.

## Run 2026-12-15 with `claude-haiku-5-5`

Run 2026-12-15T17:23:51.523Z with `npm run evals`, model `claude-haiku-5-5`, against https://<your-server>/mcp.

- **Choice only:** 27 of 30 chose a right tool (27 the expected one); widgets right in 7 of 7 that need one.
- **MCP connector run:** 6 of 6 called the expected tool without an error.
- **Tokens:** 532872 in, 7042 out, about $0.06.

### Reading the results (compared with the Opus run below)

- **What the description changes fixed:** E02 and E05 now call `get_sales_summary`, so the chart shows (widgets 7 of 7, was 5 of 7). E26 now calls `update_company_settings` directly.
- **Still missed:** E17 ("Submit it") still reads the draft first with `view_draft`, which is reasonable before an order is created; the manual pass will show whether the next call is `submit_draft`.
- **New misses, probably the cheaper model:** E19 (an import with a pasted CSV) called no tool, and E23 (approve a report by ID) checked `get_report_status` first. Neither tool's description changed, so these are likely Haiku being more cautious than Opus, not a regression. Rerun them on Opus before changing anything.
- **Cost:** about $0.06 with Claude Haiku 5.5, against $2.18 with Claude Opus 5.5, for the same 36 requests.

### Part 1: choice only

| ID | Persona | Expected | Chosen | Verdict | Argument problems | Widget |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | manager | get_sales_summary | get_sales_summary | pass | - | ok |
| E02 | manager | get_sales_summary | get_sales_summary | pass | - | ok |
| E03 | manager | list_orders | list_orders | pass | - | ok |
| E04 | staff | list_orders | list_orders | pass | - | ok |
| E05 | manager | get_sales_summary | get_sales_summary | pass | - | ok |
| E06 | manager | answer_business_question | answer_business_question | pass | - | - |
| E07 | manager | answer_business_question | answer_business_question | pass | - | - |
| E08 | manager | answer_business_question | answer_business_question | pass | - | - |
| E09 | manager | compare_designs | compare_designs | pass | - | - |
| E10 | staff | search_sales_policy | search_sales_policy | pass | - | - |
| E11 | staff | search_sales_policy | search_sales_policy | pass | - | - |
| E12 | staff | find_products | find_products | pass | - | - |
| E13 | staff | create_order | create_order | pass | - | - |
| E14 | staff | open_order_form | open_order_form | pass | - | ok |
| E15 | staff | add_to_draft | add_to_draft | pass | - | - |
| E16 | staff | view_draft | view_draft | pass | - | - |
| E17 | staff | submit_draft | view_draft | wrong_tool | - | - |
| E18 | staff | clear_draft | clear_draft | pass | - | - |
| E19 | manager | bulk_import_orders | - | no_tool | - | - |
| E20 | manager | get_import_status | get_import_status | pass | - | - |
| E21 | manager | start_sales_report | start_sales_report | pass | - | - |
| E22 | manager | get_report_status | get_report_status | pass | - | ok |
| E23 | manager | approve_report | get_report_status | wrong_tool | - | - |
| E24 | manager | list_recent_events | list_recent_events | pass | - | - |
| E25 | manager | list_company_members | list_company_members | pass | - | - |
| E26 | manager | update_company_settings | update_company_settings | pass | - | - |
| E27 | staff | get_company_settings | get_company_settings | pass | - | - |
| E28 | staff | get_company_playbook | get_company_playbook | pass | - | - |
| E29 | manager | list_my_companies | list_my_companies | pass | - | - |
| E30 | manager | describe_schema | describe_schema | pass | - | - |

### Part 2: MCP connector (read-only tools only)

| ID | Expected | Called | Result |
| --- | --- | --- | --- |
| E01 | get_sales_summary | get_sales_summary, get_company_settings | pass |
| E16 | view_draft | view_draft | pass |
| E22 | get_report_status | get_report_status | pass |
| E25 | list_company_members | list_company_members | pass |
| E27 | get_company_settings | get_company_settings | pass |
| E30 | describe_schema | describe_schema | pass |


## Run 2026-12-15 with `claude-opus-5-5`, before the tool description changes

Run 2026-12-15T14:29:13.479Z with `npm run evals`, model `claude-opus-5-5`, against https://<your-server>/mcp.

- **Choice only:** 28 of 30 chose a right tool (26 the expected one); widgets right in 5 of the 7 prompts that need one (E02 and E05 picked a tool with no chart; the first run counted them as right, a scoring bug since fixed in evals/score.ts).
- **MCP connector run:** 6 of 6 called the expected tool without an error.
- **Tokens:** 517000 in, 5842 out, about $2.18.

### Reading the results

- **The two misses look before they act.** E17 ("Submit it") chose `view_draft` and E26 ("Change our currency to PKR") chose `get_company_settings`: the model read the current state first. Part 1 scores only the FIRST tool, so these count as misses, but in a real chat the next call would very likely be `submit_draft` and `update_company_settings`. Worth checking in the manual pass rather than changing a description.
- **The two alternatives are overlap 1 in `evals/tool-review.md`.** E02 and E05 (top customers, best products) chose `answer_business_question` instead of `get_sales_summary`, so no chart was shown. That supports doing proposal 1.
- **Cost.** Every request carries all 32 tool definitions (about 14,000 tokens), so 36 requests used 517,000 input tokens: about $2.18 at Claude Opus 5.5 prices. To cut it: prompt caching of the tool list, a cheaper model with `EVAL_MODEL`, or running only the changed prompts.

### Part 1: choice only

| ID | Persona | Expected | Chosen | Verdict | Argument problems | Widget |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | manager | get_sales_summary | get_sales_summary | pass | - | ok |
| E02 | manager | get_sales_summary | answer_business_question | pass_alternative | - | ok |
| E03 | manager | list_orders | list_orders | pass | - | ok |
| E04 | staff | list_orders | list_orders | pass | - | ok |
| E05 | manager | get_sales_summary | answer_business_question | pass_alternative | - | ok |
| E06 | manager | answer_business_question | answer_business_question | pass | - | - |
| E07 | manager | answer_business_question | answer_business_question | pass | - | - |
| E08 | manager | answer_business_question | answer_business_question | pass | - | - |
| E09 | manager | compare_designs | compare_designs | pass | - | - |
| E10 | staff | search_sales_policy | search_sales_policy | pass | - | - |
| E11 | staff | search_sales_policy | search_sales_policy | pass | - | - |
| E12 | staff | find_products | find_products | pass | - | - |
| E13 | staff | create_order | create_order | pass | - | - |
| E14 | staff | open_order_form | open_order_form | pass | - | ok |
| E15 | staff | add_to_draft | add_to_draft | pass | - | - |
| E16 | staff | view_draft | view_draft | pass | - | - |
| E17 | staff | submit_draft | view_draft | wrong_tool | - | - |
| E18 | staff | clear_draft | clear_draft | pass | - | - |
| E19 | manager | bulk_import_orders | bulk_import_orders | pass | - | - |
| E20 | manager | get_import_status | get_import_status | pass | - | - |
| E21 | manager | start_sales_report | start_sales_report | pass | - | - |
| E22 | manager | get_report_status | get_report_status | pass | - | ok |
| E23 | manager | approve_report | approve_report | pass | - | - |
| E24 | manager | list_recent_events | list_recent_events | pass | - | - |
| E25 | manager | list_company_members | list_company_members | pass | - | - |
| E26 | manager | update_company_settings | get_company_settings | wrong_tool | - | - |
| E27 | staff | get_company_settings | get_company_settings | pass | - | - |
| E28 | staff | get_company_playbook | get_company_playbook | pass | - | - |
| E29 | manager | list_my_companies | list_my_companies | pass | - | - |
| E30 | manager | describe_schema | describe_schema | pass | - | - |

### Part 2: MCP connector (read-only tools only)

| ID | Expected | Called | Result |
| --- | --- | --- | --- |
| E01 | get_sales_summary | get_sales_summary, get_company_settings | pass |
| E16 | view_draft | view_draft | pass |
| E22 | get_report_status | get_report_status | pass |
| E25 | list_company_members | list_company_members | pass |
| E27 | get_company_settings | get_company_settings | pass |
| E30 | describe_schema | describe_schema | pass |
