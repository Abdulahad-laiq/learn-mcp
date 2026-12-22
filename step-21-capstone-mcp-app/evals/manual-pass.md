# Manual pass: the 25 eval prompts in claude.ai, Claude Desktop and ChatGPT

The automated run (`npm run evals`, results in `evals/results.md`) checks which tool a model chooses; this pass checks what only a real client shows: the screens (widgets) rendering, confirmations and write tools really running. The same prompts are in `evals/prompts.json`, with the arguments each one needs.

## Before you start (once)

1. **Use staging.** Connect `https://learn-mcp-step-21-staging.bispeerconsultants.workers.dev/mcp` as a custom connector named **Stockroom Step 21 staging** in claude.ai (Settings → Connectors → Add custom connector), in Claude Desktop (the same, it shares your claude.ai connectors; check it is switched on in the chat's tools menu), and in ChatGPT (Settings → Apps and connectors → Advanced → developer mode, then Create, with OAuth). Switch **off** every other Stockroom connector, so the client can only pick from this one.
2. **Two test accounts.** Sign up on staging twice: one account is the company's owner (**manager**), the other is invited by the owner with `invite_member` and accepts (**staff**). Then ask your agent to seed the owner's company with the sample stockroom (`npm run db:seed:staging -- --email <the owner's email>`). Never use a real person's account.
3. **Connect as the right person.** Prompts marked *manager* are run signed in as the owner, *staff* as the member. In each client, disconnect and connect again to switch accounts.

## How to run it

1. Start a **new chat for each prompt**, so earlier answers don't steer the choice. Paste the prompt as it is.
2. Write **pass** if the client called the expected tool (or one in brackets) with sensible arguments, and showed the screen when one is listed. Otherwise write **fail** and a few words, such as "called get_stock_levels" or "no PO card".
3. Write tools: `cancel_purchase_order` asks you to confirm first (type the PO number, or answer the confirmation): answer **no** unless you want the change. `approve_purchase_order` and `create_purchase_order` run at once: that is fine on staging. Run E11 after E10, and E12 last of the PO prompts, so PO-1001 is still a draft when E11 runs (or re-seed).
4. Fill the **first pass** in each client. If a prompt fails, ask Claude to change that tool's description, deploy staging again, and try the prompt again; write the result after the fix in **NOTES.md** with what you changed.
5. Take `claude.png` and `chatgpt.png` (a screen rendering, such as the dashboard) for the step folder.

Persona: *manager* = the company owner (or an admin); *staff* = a member.

| ID | Persona | Prompt | Expected tool | Screen | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | manager | How is the stockroom doing? | get_inventory_kpis | dashboard |  |  |  |  |
| E02 | manager | Give me a quick overview of our inventory. | get_inventory_kpis | dashboard |  |  |  |  |
| E03 | staff | How much basmati rice do we have? | find_products (or get_stock_levels) | - |  |  |  |  |
| E04 | staff | Show me all our stock. | get_stock_levels | stock table |  |  |  |  |
| E05 | staff | What do we have on the shop floor? | get_stock_levels | stock table |  |  |  |  |
| E06 | manager | What is running out? | list_low_stock (or get_stock_levels) | stock table |  |  |  |  |
| E07 | manager | Let's reorder what's low. | open_reorder_form | reorder form |  |  |  |  |
| E08 | staff | I want to order more from Margalla Beverages. | open_reorder_form | reorder form |  |  |  |  |
| E09 | manager | Order 20 cartons of MJ-12 from Margalla Beverages. | create_purchase_order (or open_reorder_form) | PO card |  |  |  |  |
| E10 | manager | Show me PO-1001. | get_purchase_order | PO card |  |  |  |  |
| E11 | manager | Approve PO-1001. | approve_purchase_order (or get_purchase_order) | PO card |  |  |  |  |
| E12 | manager | Cancel purchase order PO-1001. | cancel_purchase_order (or get_purchase_order) | - |  |  |  |  |
| E13 | staff | Which purchase orders are still drafts? | list_purchase_orders | - |  |  |  |  |
| E14 | staff | We just received 40 bags of BR-5K at the main stockroom. | record_stock_movement | - |  |  |  |  |
| E15 | staff | We sold 3 bottles of cooking oil, CO-5L. | record_stock_movement | - |  |  |  |  |
| E16 | manager | Who are our suppliers and how long do they take to deliver? | list_suppliers | - |  |  |  |  |
| E17 | manager | What's Indus Foods' minimum order? | search_supplier_terms (or list_suppliers) | - |  |  |  |  |
| E18 | staff | Can we return damaged goods to Ravi Home Care? | search_supplier_terms | - |  |  |  |  |
| E19 | staff | Do we sell anything for cleaning floors? | find_products | - |  |  |  |  |
| E20 | manager | Add a new product: SKU TB-100, Tea bags 100, cost 450, reorder at 10, order 40. | upsert_product | - |  |  |  |  |
| E21 | manager | Change Ravi Home Care's lead time to 9 days. | upsert_supplier | - |  |  |  |  |
| E22 | manager | What plan are we on and how much have we used? | get_my_plan | plan |  |  |  |  |
| E23 | manager | Who is in my company? | list_company_members | - |  |  |  |  |
| E24 | staff | What is our company's currency? | get_company_settings | - |  |  |  |  |
| E25 | manager | Hina is joining us on the shop floor next week. Add her to our company, her email is hina.stockroom@example.com. | invite_member | - |  |  |  |  |

**Totals** (fill in): claude.ai __/25, Claude Desktop __/25, ChatGPT __/25. Screens shown: claude.ai __/11, Claude Desktop __/11, ChatGPT __/11.

**Description changes made after the first pass** (tool, what changed, why): record them in NOTES.md, "Evaluation results".
