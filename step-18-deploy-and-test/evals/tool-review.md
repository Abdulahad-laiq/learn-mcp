# Tool review: overlaps (proposals only)

The server has 32 tools. Where two tools answer the same request, the model has to guess, and the eval set marks those prompts with `also_ok`. Nothing here has been changed: these are proposals for you to decide on, best judged after the manual pass shows which overlaps really confuse Claude or ChatGPT.

| # | Overlap | Eval prompts | Proposal | Cost of the change |
| --- | --- | --- | --- | --- |
| 1 | `get_sales_summary` (group by month, product or customer, with a chart) and `answer_business_question` (`monthly_revenue`, `top_products`, `best_customers`, no chart) | E02, E05 | Take those three questions out of `answer_business_question`, so it keeps only what the chart tool can't answer, and say in its description "for revenue by month, product or customer, use get_sales_summary". | Low. Steps 5 to 7 taught the three questions, so keep them in `compare_designs`' teaching, or just sharpen both descriptions instead. |
| 2 | `start_sales_report` (step 13, Workflow and `report_id`) and `generate_sales_report` (step 14, the same Workflow as an MCP Task) | E21 | Keep both, since clients without Tasks need the first, but say in each description which client it is for: "If your client supports MCP Tasks, use generate_sales_report". | Very low: descriptions only. |
| 3 | `create_order` (one call), `open_order_form` (a widget) and `add_to_draft` / `submit_draft` (built over several messages) | E13, E14, E15 | Keep all three, but state the rule in each description: one message with everything means `create_order`; "let me fill it in" means the form; an order built over several messages means the draft. | Very low: descriptions only. |
| 4 | `search_sales_policy` (the policy documents) and `get_company_playbook` (targets, terms, sign-off) | E28 | Already separated by description. If the manual pass still mixes them up, have `search_sales_policy` add "see get_company_playbook" when it abstains on a question about terms or sign-off. | Low. |
| 5 | `list_recent_events` (big orders and other events since a cursor) and `list_orders` | E24 | Keep both; add to `list_recent_events` "use it for what changed since the user last looked; for orders in a date range, use list_orders". | Very low: descriptions only. |

**My recommendation:** proposals 2, 3 and 5 now (descriptions only, no risk), and decide 1 and 4 after the manual pass. Every description change is re-checked by the manual pass and, with credits, `npm run evals`.

## What was decided (2026-12-15)

The automated run backed proposal 1: E02 ("five biggest customers") and E05 ("products sold best") went to `answer_business_question`, which shows no chart. I chose **1, 2, 3 and 5**; **4** waits for the manual pass.

| # | Decision | What changed |
| --- | --- | --- |
| 1 | Done, as description changes, not by removing questions | `answer_business_question` no longer says "use it whenever the user asks about their sales figures". It now says that for revenue by month, top products or best customers, `get_sales_summary` answers the same question with a chart, and to use this tool for the other seven questions or a plain table. `get_sales_summary` adds "which products sell best" and "prefer it over answer_business_question" for those three. The three questions stay in `answer_business_question`, because `get_sales_summary` runs the same reviewed SQL through them and the tests check the two tools agree; taking them out would have changed working code for a wording problem. **Behaviour change:** a model should now call `get_sales_summary`, and show a chart, for those three kinds of question. |
| 2 | Done | `start_sales_report` says it is for one calendar year in a client without MCP Tasks; `generate_sales_report` says it is the tool when the client supports Tasks or the period isn't one calendar year. |
| 3 | Done | `create_order`, `open_order_form` and `add_to_draft` each state the same rule: the whole order in one message means `create_order`; "let me fill it in" or missing details means the form; an order built over several messages means `add_to_draft`, then `submit_draft`. `submit_draft` says it is the tool when the user says their draft is ready or asks to submit it (E17 had chosen `view_draft`). |
| 4 | Waiting for the manual pass | No change. |
| 5 | Done | `list_recent_events` says it is for what changed since the user last looked ("what's new?", "any big orders?"), and to use `list_orders` for a date range or one customer. |

No tool name, input schema, scope or annotation changed, so tests, the architecture check and the eval set's shape are unaffected. The rerun after the change is in `evals/results.md`.
