# CLIENT.md: Stockroom Inventory with a client

> ⚠️ **Client: simulated.** Claude role-played the owner of a small distributor, a fictional person and business, because no real client interview has been done yet. The interview answers, the demo feedback and the acceptance tests below are **not a real person's words**. Replace them with a real interview before using this file as client validation.
>
> The **proposal and the price** are real: they are my offer, based on the design in NOTES.md. Each **result** in section 5 says what was actually checked, and by whom.

**The client (simulated):** "Rehman Traders", a fictional wholesale grocery distributor in Lahore, run by its owner, "Mr. Rehman", with two staff.
Interview: 2026-12-21, simulated. Demo: 2026-12-21, simulated, on staging.

## 1. Discovery notes (30-minute interview, simulated)

1. **What do you sell, how many products, and how many locations?**
   *(simulated)* "Rice, flour, cooking oil, sugar, tea, juices and some cleaning products. About 150 items. A small godown behind the shop, and the shop floor."
2. **How do you track stock today?**
   *(simulated)* "A register for deliveries, and an Excel file my nephew updates when he has time. It's usually a week behind."
3. **Who counts stock, and how often? How long does a count take?**
   *(simulated)* "My staff count the godown every Saturday. It takes about three hours, and the numbers never match the register."
4. **How do you decide what to reorder, and when? Who places the order, and how?**
   *(simulated)* "I walk through the godown and see what looks low. Then I call or WhatsApp the supplier's salesman."
5. **When did you last run out of something that sells well? What did it cost you?**
   *(simulated)* "Last month we ran out of 5 kg basmati for four days before Eid. Customers went to the next shop."
6. **Who approves spending on stock? Does anyone else order without asking?**
   *(simulated)* "Only me. Once a staff member ordered oil twice because nobody wrote it down."
7. **Which suppliers matter most? Do you know their rules without looking them up?**
   *(simulated)* "Three main ones. I remember the payment days, but not the return rules. The papers are in a drawer."
8. **Do your staff use ChatGPT or Claude on their phone?**
   *(simulated)* "My nephew uses ChatGPT. The others use WhatsApp, so typing a sentence is fine for them."
9. **What would make this worth paying for each month? What would you pay?**
   *(simulated)* "If I stop running out of my top items and stop the Saturday counting fights. Maybe 3,000 to 5,000 rupees a month."
10. **What worries you about putting your stock data online?**
    *(simulated)* "Other traders seeing my prices and suppliers. And that it stops working when the internet is slow."

**What I learned (summary, simulated):** The pain is stock-outs of fast sellers, and records that run a week behind. The owner would use the low-stock list and reorder first. Staff would record deliveries in plain words. Two worries matter: competitors seeing their data, and double orders. The owner doesn't need accounting or point-of-sale.

## 2. Proposal (one page)

**The problem** (from the simulated interview). Stock is kept in a register and a spreadsheet that runs a week behind. Counts take three hours every Saturday, and fast sellers run out before anyone notices. Orders are placed by phone with no record, so the same item sometimes gets ordered twice.

**What we will deliver.** Stockroom Inventory, used from Claude or ChatGPT on a phone or computer:
- A dashboard: stock value, items low or out of stock, and open orders.
- A stock list by location (godown and shop floor), with low items marked.
- A reorder form that groups low items by supplier and suggests quantities, and turns them into a draft purchase order.
- Purchase orders that staff draft and only the owner approves or cancels, so nothing gets ordered twice without a record.
- Deliveries, sales, returns and count corrections recorded in plain words, which can never be counted twice.
- Questions answered from your supplier terms, with the rule quoted, or "not in the terms".
- Staff accounts with roles (owner as manager, staff), and your data kept apart from every other company's.
- Setup: we load your products, suppliers, opening stock and supplier terms, and show your team how to use it (one session).

**Out of scope** (not in this price):
- Sending purchase orders to suppliers (you still send them by WhatsApp or phone).
- Point-of-sale or till integration, and barcode scanning.
- Accounting, invoices, tax and payments to suppliers.
- A bulk import tool (we load your first catalog for you; later products are added one at a time).
- Moving stock between the godown and the shop floor as one step (it is recorded as two movements).
- Working offline (it needs an internet connection).
- A separate, dedicated database (your data is on the shared database, kept apart by row-level security).

**Timeline.** Setup and training within 7 days of sign-off. Then a 30-day pilot on the Team plan.

**Acceptance.** The five tests in section 5 must pass, in your own hands, before you pay for the first month.

## 3. Price and the costs behind it

**Price: Team plan, $29 a month per company** (about 8,000 rupees; up to 10 people, 5,000 tool calls, 200 purchase orders and 3,000 supplier-terms searches a month). There is a one-time setup fee of $50 for loading the catalog and training, waived for the pilot.

| Cost | Monthly | Where it comes from |
| --- | --- | --- |
| Cloudflare Workers Paid | $5 | Fixed. Covers the server, Durable Objects, KV and Hyperdrive for many companies |
| Neon Postgres | about $5 to $19 | Fixed. Depends on how long the database stays awake |
| Workers AI (search by meaning) | under $1 | Per use: a tiny fraction of a cent per search |
| Stripe fees | about $1.20 | Per payment, on a $29 card payment |
| **Total to run** | **about $10 to $25** | Shared across all customers |

One paying company covers the running cost, so each extra company is mostly margin. The real cost is setup and support time, which the setup fee covers. Details are in `BILLING.md` and the "Suggested monthly price" section of `NOTES.md`.

**Their reaction to the price (simulated):** "8,000 is more than I said, but less than one lost week of basmati before Eid. Start with the pilot, and if the Saturday counting goes away, I'll pay." To check with a real client: a lower local-currency plan, around 5,000 rupees with fewer people, may fit small shops better.

## 4. Live demo notes (simulated)

I followed the three-minute demo script in `NOTES.md`, on staging, with the sample stockroom.

| What I showed | What they said or did (simulated) | What it means for the product |
| --- | --- | --- |
| Dashboard ("How is the stockroom doing?") | "This is the first time I see the godown's value in one place." | None |
| Low stock and the reorder form | "Good. It groups by supplier, that's how I call them." | None |
| Purchase order: draft, then approve | "So my staff can't order oil twice without me seeing it?" | Matches the scope. The approval rule is already in place |
| Recording a delivery in plain words | "My staff can type this. Can it also take a photo of the bill?" | Out of scope for now. Note as a later idea |
| Supplier terms question | "It found the return rule I never remember." | None |
| ChatGPT, and the plan screen | "My nephew can use it in ChatGPT. Good." | None |

**What they liked most (simulated):** the low-stock list and the reorder form.
**What confused them (simulated):** "PO" as a word. They call it a "parchi" (order slip).
**What they asked for that we don't have (simulated):** reading a supplier's bill from a photo, and sending the order on WhatsApp. Both are added to "Out of scope" as later ideas.

## 5. Acceptance tests (simulated client's words)

The wording of each test is simulated. The results say exactly what was checked: **no real client has tried the app yet**. "Passed (my check)" means I ran the matching prompt myself on staging in claude.ai, Claude Desktop and ChatGPT on 2026-12-21, and it worked in all three (NOTES.md, Evaluation results).

| # | The test, in their words (simulated) | How it was tried | Result |
| --- | --- | --- | --- |
| 1 | "When I ask what is running out, I see every item that's below its level." | Prompt 3, "What is running out?" (list_low_stock, stock table) | Passed (my check). Not yet tried by a client |
| 2 | "I can make one order for a supplier from the low items, see the total, and approve it myself." | Prompts 4, 5 and 7: the reorder form, create_purchase_order, approve_purchase_order (PO card) | Passed (my check). Not yet tried by a client |
| 3 | "When a delivery comes, my staff write it in one line and the stock goes up." | Prompt 8, "We just received 40 bags of BR-5K…" (record_stock_movement) | Passed (my check). Not yet tried by a client |
| 4 | "If the same delivery is written twice by mistake, the stock goes up only once." | Not tried by hand. The automated test "records a delivery once, even when the same movement is retried" passes (`test/inventory-tools.test.ts`) | Not yet tried by hand |
| 5 | "My staff can't approve an order. Only I can." | Not tried by hand: the manual eval was run as the owner only. The automated test "refuses staff who try to approve, with a 403 that says why" passes | Not yet tried by hand |

**For any test that failed:** none failed. Tests 4 and 5 still need a hand check with a staff account on staging.

**Sign-off:** none. This is a simulated client, so no one has accepted it. Replace this file's simulated parts with a real interview, demo and sign-off.
