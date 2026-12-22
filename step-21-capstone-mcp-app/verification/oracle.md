# Business oracle: Stockroom Inventory

**Expected answers computed by Claude from the seed data in `0020_stockroom_inventory.sql`, not by the learner. The learner has not checked them by hand.** Claude also suggested the questions. The answers come from the seed rows (lines 198 to 257), worked out before the app was asked, and not from the app's code or tools. Claude helped build the app too, so this is weaker evidence than answers worked out by a person.

**Match rule:** money exact, quantities exact, dates exact.

**Applies to:** a freshly seeded company, before anyone records stock or orders.

## The cases

| # | Covers | Question | Expected answer | How it was worked out | App's answer | Match |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Ranking (top 3) | Which three low items are the most units below their reorder point? | Shampoo 400ml (9 short), Basmati Rice 5kg (8 short), then a **tie** for third: Cooking Oil 5L and Mango Juice (6 each) | Reorder point minus stock: 20-11, 20-12, 15-9, 10-4. No other product is at or below its reorder point | The same four items, with the same shortfalls | Yes |
| 2 | Money total | If we reorder every low item from Indus Foods at the suggested quantities, what is the total? | **136,500.00** | Rice 40 x 1,650 = 66,000. Cooking oil 30 x 2,350 = 70,500. Honey (10 in stock, reorder point 8) is not low | A draft order with a total of 136,500 | Yes |
| 3 | Date edge (end of year) | If we order from Ravi Home Care on 28 December 2026, what date should it arrive? | **4 January 2027** | Lead time 7 calendar days: 28 December + 7 | Lead time of 7 days, which gives 4 January 2027 | Yes, for the lead time only (see below) |
| 4 | Empty result | Which items are completely out of stock? | **None** | All 12 products have opening stock; the lowest is Mango Juice with 4 | None of the 12 products is at 0 | Yes |
| 5 | Another company's data | Company B asks for an order number that only Company A has | **Refused as not found**, with no detail of the order | The tenancy rule: a company only sees its own rows | "No purchase order ... found", with nothing about the order | Yes |

## How it was compared

`test/oracle.test.ts` seeds two new test companies, calls the real tools over `/mcp` and compares the results with this table (2026-12-22, local Workers runtime and a throwaway Neon branch). To check that the comparison can fail, the total in case 2 was changed to 136,501 for one run: that test failed, as it should, and the value was put back.

## Limits

- **Case 3:** the app returns the lead time, and the test adds the days. Whether Claude or ChatGPT gives the right date in a chat was not checked.
- The test compares the tools' results. On the screens, the production screenshots match cases 1 and 2 in both Claude and ChatGPT: the low-stock table (`claude-1.png`, `chatgpt-1.png`) shows the same stock and reorder points, and the reorder form (`claude-2.png`, `chatgpt-2.png`) shows 136,500.00. Cases 3 to 5 were not compared on a screen.
