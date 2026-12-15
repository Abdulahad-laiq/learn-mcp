# Manual pass: the 30 eval prompts in Claude and ChatGPT

The automated run (`npm run evals`, results in `evals/results.md`) checks tool choice; this pass checks what only a real client shows: widgets rendering, confirmations and write tools. Run every prompt by hand, in claude.ai or Claude Desktop **and** in ChatGPT, connected to the deployed step 17 server. The same prompts are in `evals/prompts.json`.

**How to run it**

1. Connect the step 17 server (`https://learn-mcp-step-17.dev-abdulahad123.workers.dev/mcp`) in Claude and in ChatGPT, signed in as the seeded test account.
2. Start a new chat for each prompt, so earlier answers don't steer the tool choice. Paste the prompt as it is.
3. Write **pass** if the client called the expected tool (or one in brackets), with sensible arguments, and showed the widget when one is listed. Write **fail** and a few words otherwise, such as "called list_orders" or "no chart".
4. Write actions (orders, imports, settings, approvals) ask you to confirm first: answer **no** or cancel, unless you want the change. The tool choice is what counts.
5. Fill **First pass** in your first round. If a prompt fails, change the tool description with Claude, deploy, and try again; fill **Final** with the result after the fix.

Persona: *manager* = signed in as the company owner or an admin; *staff* = a member.

**Run on 2026-12-15.** Results come from the server's audit log (which tool each account called, and when) and the two screenshots. A widget is marked "seen" only where a screenshot shows it; elsewhere the right tool was called, which is what makes the host show the widget, but nobody recorded whether it rendered. Only the 7 widget prompts were run; the other 23 are covered by the automated run in `evals/results.md`. Both clients ran the 7 widget prompts.

| ID | Persona | Prompt | Expected tool | Widget | Claude first pass | Claude final | ChatGPT first pass | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | manager | How did we do each month this year? | get_sales_summary | sales-chart | pass (chart seen, claude.png) | - | fail: called answer_business_question, no widget; ChatGPT drew its own chart (chatgpt.png) | - |
| E02 | manager | Who are our five biggest customers by revenue? | get_sales_summary (or answer_business_question) | sales-chart | pass, tool called; widget not confirmed | - | fail: called answer_business_question, no widget | - |
| E03 | manager | Show me the orders from Al-Madina Traders. | list_orders | orders-table | pass, tool called; widget not confirmed | - | pass, tool called; widget not confirmed | - |
| E04 | staff | List our 10 most recent orders. | list_orders | orders-table | pass, tool called; widget not confirmed | - | pass, tool called; widget not confirmed | - |
| E05 | manager | Which products sold best since 1 January 2026? | get_sales_summary (or answer_business_question) | sales-chart | pass, tool called; widget not confirmed | - | fail: called answer_business_question, no widget | - |
| E06 | manager | Which customers haven't ordered anything for a while? | answer_business_question | - | not run (see results.md) | - | not run (see results.md) | - |
| E07 | manager | Are there products in our catalog that we have never sold? | answer_business_question | - | not run (see results.md) | - | not run (see results.md) | - |
| E08 | manager | Break down our revenue by city. | answer_business_question | - | not run (see results.md) | - | not run (see results.md) | - |
| E09 | manager | Our old spreadsheet shows two different cities for Al-Madina Traders. Why does that happen, and how does the new database avoid it? | compare_designs | - | not run (see results.md) | - | not run (see results.md) | - |
| E10 | staff | Can I give a new customer 20% off their first order? | search_sales_policy | - | not run (see results.md) | - | not run (see results.md) | - |
| E11 | staff | What do our policies say about taking back damaged goods? | search_sales_policy | - | not run (see results.md) | - | not run (see results.md) | - |
| E12 | staff | A shop owner wants something to clean kitchen floors. What can we offer? | find_products | - | not run (see results.md) | - | not run (see results.md) | - |
| E13 | staff | Place an order for Clifton Grocers: 4 Cooking Oil 5L and 8 Chakki Atta 10kg. | create_order (or open_order_form, add_to_draft) | - | not run (see results.md) | - | not run (see results.md) | - |
| E14 | staff | Open the order form so I can fill in an order for Khyber Wholesale myself. | open_order_form | order-form | pass, tool called; widget not confirmed (form was submitted: create_order ran) | - | pass, tool called; widget not confirmed | - |
| E15 | staff | I'm building an order for Model Town Kiryana over a few messages. Start with 6 cartons of Cream Biscuits. | add_to_draft | - | not run (see results.md) | - | not run (see results.md) | - |
| E16 | staff | What's in my draft order so far? | view_draft | - | not run (see results.md) | - | not run (see results.md) | - |
| E17 | staff | My draft order is ready. Submit it. | submit_draft | - | not run (see results.md) | - | not run (see results.md) | - |
| E18 | staff | Forget the order I was building. Throw the draft away. | clear_draft | - | not run (see results.md) | - | not run (see results.md) | - |
| E19 | manager | Import these old orders into the system:<br>order_ref,order_date,customer,product,quantity<br>OLD-1,2025-03-01,Clifton Grocers,Sugar 1kg,20<br>OLD-2,2025-03-02,Khyber Wholesale,Shampoo 400ml,4 | bulk_import_orders | - | not run (see results.md) | - | not run (see results.md) | - |
| E20 | manager | Has my order import finished yet? | get_import_status | - | not run (see results.md) | - | not run (see results.md) | - |
| E21 | manager | Build the year-end sales report for 2025. | start_sales_report (or generate_sales_report) | - | not run (see results.md) | - | not run (see results.md) | - |
| E22 | manager | How far along are my sales reports? | get_report_status | task-status | pass, tool called; widget not confirmed | - | pass, tool called; widget not confirmed | - |
| E23 | manager | The 2025 report looks right. Approve report 6f1c2a9e-1b2c-4d5e-8f90-123456789abc. | approve_report | - | not run (see results.md) | - | not run (see results.md) | - |
| E24 | manager | Anything new since this morning? Any big orders come in? | list_recent_events (or list_orders) | - | not run (see results.md) | - | not run (see results.md) | - |
| E25 | manager | Who is in my company, and what can each person do? | list_company_members | - | not run (see results.md) | - | not run (see results.md) | - |
| E26 | manager | We now price everything in Pakistani rupees. Change our currency to PKR. | update_company_settings | - | not run (see results.md) | - | not run (see results.md) | - |
| E27 | staff | What currency and financial year does our company use? | get_company_settings | - | not run (see results.md) | - | not run (see results.md) | - |
| E28 | staff | What does our company playbook say about handling a late payment? | get_company_playbook (or search_sales_policy) | - | not run (see results.md) | - | not run (see results.md) | - |
| E29 | manager | Which companies am I a member of here? | list_my_companies | - | not run (see results.md) | - | not run (see results.md) | - |
| E30 | manager | What tables are in our sales database, and how do they connect? | describe_schema | - | not run (see results.md) | - | not run (see results.md) | - |

**Totals** (the 7 widget prompts, first pass): Claude 7/7 called the right tool (the chart seen for E01). ChatGPT 4/7: E01, E02 and E05 called `answer_business_question`, the tool without a widget, instead of `get_sales_summary`. No final pass yet.

**Description changes made after the first pass** (tool, what changed, why):

- Before this pass, after the automated run: proposals 1, 2, 3 and 5 in `evals/tool-review.md` (descriptions only). Claude now picks `get_sales_summary` for E02 and E05.
- Not made yet: ChatGPT still picks `answer_business_question` for monthly revenue, top customers and best products. The next fix would be to take those three questions out of `answer_business_question`, so `get_sales_summary` is the only tool for them; then run E01, E02 and E05 again in ChatGPT and fill in **ChatGPT final**.
