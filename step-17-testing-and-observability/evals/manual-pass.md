# Manual pass: the 30 eval prompts in Claude and ChatGPT

The automated run (`npm run evals`, results in `evals/results.md`) checks tool choice; this pass checks what only a real client shows: widgets rendering, confirmations and write tools. Run every prompt by hand, in claude.ai or Claude Desktop **and** in ChatGPT, connected to the deployed step 17 server. The same prompts are in `evals/prompts.json`.

**How to run it**

1. Connect the step 17 server (`https://learn-mcp-step-17.dev-abdulahad123.workers.dev/mcp`) in Claude and in ChatGPT, signed in as the seeded test account.
2. Start a new chat for each prompt, so earlier answers don't steer the tool choice. Paste the prompt as it is.
3. Write **pass** if the client called the expected tool (or one in brackets), with sensible arguments, and showed the widget when one is listed. Write **fail** and a few words otherwise, such as "called list_orders" or "no chart".
4. Write actions (orders, imports, settings, approvals) ask you to confirm first: answer **no** or cancel, unless you want the change. The tool choice is what counts.
5. Fill **First pass** in your first round. If a prompt fails, change the tool description with Claude, deploy, and try again; fill **Final** with the result after the fix.

Persona: *manager* = signed in as the company owner or an admin; *staff* = a member.

| ID | Persona | Prompt | Expected tool | Widget | Claude first pass | Claude final | ChatGPT first pass | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | manager | How did we do each month this year? | get_sales_summary | sales-chart |  |  |  |  |
| E02 | manager | Who are our five biggest customers by revenue? | get_sales_summary (or answer_business_question) | sales-chart |  |  |  |  |
| E03 | manager | Show me the orders from Al-Madina Traders. | list_orders | orders-table |  |  |  |  |
| E04 | staff | List our 10 most recent orders. | list_orders | orders-table |  |  |  |  |
| E05 | manager | Which products sold best since 1 January 2026? | get_sales_summary (or answer_business_question) | sales-chart |  |  |  |  |
| E06 | manager | Which customers haven't ordered anything for a while? | answer_business_question | - |  |  |  |  |
| E07 | manager | Are there products in our catalog that we have never sold? | answer_business_question | - |  |  |  |  |
| E08 | manager | Break down our revenue by city. | answer_business_question | - |  |  |  |  |
| E09 | manager | Our old spreadsheet shows two different cities for Al-Madina Traders. Why does that happen, and how does the new database avoid it? | compare_designs | - |  |  |  |  |
| E10 | staff | Can I give a new customer 20% off their first order? | search_sales_policy | - |  |  |  |  |
| E11 | staff | What do our policies say about taking back damaged goods? | search_sales_policy | - |  |  |  |  |
| E12 | staff | A shop owner wants something to clean kitchen floors. What can we offer? | find_products | - |  |  |  |  |
| E13 | staff | Place an order for Clifton Grocers: 4 Cooking Oil 5L and 8 Chakki Atta 10kg. | create_order (or open_order_form, add_to_draft) | - |  |  |  |  |
| E14 | staff | Open the order form so I can fill in an order for Khyber Wholesale myself. | open_order_form | order-form |  |  |  |  |
| E15 | staff | I'm building an order for Model Town Kiryana over a few messages. Start with 6 cartons of Cream Biscuits. | add_to_draft | - |  |  |  |  |
| E16 | staff | What's in my draft order so far? | view_draft | - |  |  |  |  |
| E17 | staff | My draft order is ready. Submit it. | submit_draft | - |  |  |  |  |
| E18 | staff | Forget the order I was building. Throw the draft away. | clear_draft | - |  |  |  |  |
| E19 | manager | Import these old orders into the system:<br>order_ref,order_date,customer,product,quantity<br>OLD-1,2025-03-01,Clifton Grocers,Sugar 1kg,20<br>OLD-2,2025-03-02,Khyber Wholesale,Shampoo 400ml,4 | bulk_import_orders | - |  |  |  |  |
| E20 | manager | Has my order import finished yet? | get_import_status | - |  |  |  |  |
| E21 | manager | Build the year-end sales report for 2025. | start_sales_report (or generate_sales_report) | - |  |  |  |  |
| E22 | manager | How far along are my sales reports? | get_report_status | task-status |  |  |  |  |
| E23 | manager | The 2025 report looks right. Approve report 6f1c2a9e-1b2c-4d5e-8f90-123456789abc. | approve_report | - |  |  |  |  |
| E24 | manager | Anything new since this morning? Any big orders come in? | list_recent_events (or list_orders) | - |  |  |  |  |
| E25 | manager | Who is in my company, and what can each person do? | list_company_members | - |  |  |  |  |
| E26 | manager | We now price everything in Pakistani rupees. Change our currency to PKR. | update_company_settings | - |  |  |  |  |
| E27 | staff | What currency and financial year does our company use? | get_company_settings | - |  |  |  |  |
| E28 | staff | What does our company playbook say about handling a late payment? | get_company_playbook (or search_sales_policy) | - |  |  |  |  |
| E29 | manager | Which companies am I a member of here? | list_my_companies | - |  |  |  |  |
| E30 | manager | What tables are in our sales database, and how do they connect? | describe_schema | - |  |  |  |  |

**Totals** (fill in): Claude first pass __/30, final __/30. ChatGPT first pass __/30, final __/30.

**Description changes made after the first pass** (tool, what changed, why):

- 
