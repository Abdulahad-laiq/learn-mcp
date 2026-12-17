---
name: monthly-sales-review
description: Prepare a monthly sales review of the user's company with Stockroom's tools, with the headline numbers, a sales chart, the month's notable orders and a short written summary with recommendations. Use it when the user asks for a monthly sales review, a month-end report, "how did we do last month", or how a month compares with the months before it.
metadata:
  version: "1.1.0"
  tools: get_company_settings get_sales_kpis get_sales_summary list_orders answer_business_question get_sales_forecast search_sales_policy
---

# Monthly sales review

A review answers three questions for one calendar month: how much did we sell,
what drove it, and what should we do next. Every number comes from a tool:
never add up, average or estimate figures yourself. If a tool fails or returns
nothing, say so in the review instead of filling the gap.

## Steps

1. **Settle the month.** If the user didn't name one, use the last full
   calendar month and say which month you chose. Work out its first and last
   day as `from` and `to` (YYYY-MM-DD). If the user names a month with no sales,
   say so and offer the latest month that has sales.

2. **Read the company's settings** with `get_company_settings`: the currency
   (write every amount in it), the month the financial year starts, and the
   large-sale threshold. If none are saved, say amounts are in the company's
   unset currency and skip the large-sale step.

3. **Check for the company's own playbook.** If a skill called
   `company-playbook` is available, load it: it holds this company's monthly
   target, product terms and sign-off steps. Use its target in step 8 and its
   sign-off steps in step 9. If there is none, review without a target.

4. **Show the headline** with `get_sales_kpis` for the review month (`from` its
   first day, `to` its last). This shows the KPI card: revenue, orders and
   average order, each against the month before. Take the month's numbers from
   its result.

   Then **show the trend** with `get_sales_summary`, `group_by` month, from the
   first day of the month two months before the review month to the last day
   of the review month. This shows the sales chart in the chat: show it once,
   and don't call it again for the same months. Compare the month with the two
   before it.

5. **Find what drove the month** with `answer_business_question` for the review
   month only, once with `top_products` and once with `best_customers`, each with
   `limit` 5. Each shows a short table; a second chart would repeat step 4's. If
   the user only wants the headline, skip this step.

6. **Show the notable orders** with `list_orders` for the review month, `limit`
   10, which shows the orders table. Point out any order at or above the
   large-sale threshold. Don't page through every order: the totals in step 4
   already cover them all. Use `answer_business_question` with `inactive_customers`
   only if the user asks who stopped buying.

7. **Look ahead only if asked.** If the user asks where next month is heading,
   call `get_sales_forecast` and call it an estimate, saying how many months it
   used. Never present a forecast as booked sales.

8. **Compare with the target**, if the playbook has one: the month's revenue from
   step 4 against the target, as the difference in money and in percent. Say
   which tool each number came from if the user asks.

9. **Write the review** in the shape of [the report template](references/report-template.md):
   a headline, three to five findings, and two or three recommendations. Each
   recommendation names what to do, for whom (a product or customer from step 5),
   and why (a number from the tools). If a recommendation touches a discount,
   a return or credit, check it first with `search_sales_policy` and cite the
   rule; if the policy abstains, say the company's policies don't cover it.
   If the playbook lists sign-off steps that apply, end with them as a
   checklist for the user.

## Don'ts

- Don't create orders, change settings or change the playbook during a review:
  a review only reads. If the user wants a change, finish the review first and
  then use the right tool, which will ask them to confirm.
- Don't show the same widget twice, and don't paste a whole table of rows into
  the summary: the KPI card, the chart and the tables already show them.

## The screens a review shows, in order

1. KPI card (`get_sales_kpis`): the month's headline.
2. Chart (`get_sales_summary`, by month): the month against the two before.
3. Tables (`answer_business_question`): top products and best customers, if
   the user wants more than the headline.
4. Table (`list_orders`): the month's notable orders, large sales highlighted.

Then the written review, in text. Four screens at most: more is a dashboard
nobody reads.
- Don't compare with another company or with "typical" businesses. You only
  have this company's data.
