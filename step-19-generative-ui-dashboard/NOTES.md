Live /mcp URL: https://learn-mcp-step-19.dev-abdulahad123.workers.dev/mcp

# Step 19: Generative UI dashboard

## Summary

Stockroom's sales assistant is now an intent-driven dashboard. The manager asks in plain words ("How did we do last quarter?"), and the model picks and fills the right screens with live Neon data for the manager's own company.

- **Five widgets in one small library:** KPI card, chart, table, form and report. They share props, formatting and theming (`widgets/lib/`), and every tool result carries a typed `view` (Zod, `src/widgets/views.ts`) that says what to draw.
- **Ten intents** are mapped to tools, skills and widgets in [DASHBOARD.md](DASHBOARD.md).
- **Two new tools:** `get_sales_kpis` (KPI card, with a comparison to the previous period) and `get_sales_forecast` (chart with a dashed straight-line estimate). `answer_business_question` now shows a table and `get_import_status` shows the report widget.
- **The `monthly-sales-review` skill (1.1.0)** now shows its screens in a fixed order: KPI card, chart, tables, orders. It shows four screens at most.
- **Production only.** I deployed this step without a staging Worker, because my second Cloudflare account is at its 10-Hyperdrive limit. The CI workflow is check, then build, then a production deploy that waits for my approval.

## Deployment

| | Value |
| --- | --- |
| Worker | `learn-mcp-step-19` |
| Version | `ad5e5724-dbb5-45ae-948c-e5003652d007` (the first deploy was `f2b7f995…`; this one fixes empty tables) |
| D1 sign-in database | `learn-mcp-step-19-auth` |
| Neon branch | `step-19` (shared project and BigRetail project) |
| Hyperdrive | 2 new configs, caching off |
| First deploy | From my own terminal with `--secrets-file .dev.vars.production`, then I deleted that file |

Two test owners, each with their own company, demo sales (475 order lines) and policies: Claude (Company A policies) and ChatGPT (Company B policies).

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass |
| `npm run check:architecture` | pass (widgets import nothing from tools, db or tenant) |
| `npm test`, full suite | 445 of 447. The 2 failures were the same bug: a question with no rows (no inactive customers) gave an error, because a table needed at least one column. I fixed it, and the affected files then passed 26 of 26 |
| Cross-tenant tests | pass, including the two new tools and the five widget URIs |
| Live `/mcp` without a token | `401` |

## Evaluation

The eval set is `evals/dashboard.json`: 20 realistic prompts, two for each of the ten intents. Each has the expected first tool, its widget and the full set of screens the answer should show. One prompt ("Can I give Madina Traders 15% off?") checks that a policy question gets text and **no** screen.

**Automated run** (`npm run evals:dashboard`, Claude Haiku 5.5, about $0.06, full table in [evals/dashboard-results.md](evals/dashboard-results.md)):

| Measure | Result |
| --- | --- |
| Right tool chosen | 20 of 20 (17 the expected tool, 3 a fair alternative) |
| Right widget for that tool | 15 of 16 |
| Real calls through the MCP connector | 10 of 10 without an error |
| Whole answer showed every expected screen | 8 of 10. "How did we do last quarter?" and the monthly review showed the KPI card (and tables) but skipped the chart |

**Manual run** (one intent in each client):

| Client | Prompt | Result |
| --- | --- | --- |
| Claude (claude.ai) | "How did we do last quarter?" | pass: the KPI card (Q3 2026 against Q2) and then the chart by month (`claude.png`) |
| ChatGPT | "What's our sales forecast for the next three months?" | pass: the chart with a dashed 3-month estimate and the method stated (`chatgpt.png`) |

Two different intents gave two different widgets, in two clients.

## Where generative UI worked, and where a fixed UI is better

**Worked well**

- **Open questions.** "How did we do?" or "Where are sales heading?" are asked in many ways. The model turned each one into the right screen (KPI card, chart or table) without a menu.
- **Combining screens.** One question can need two screens, such as the KPI card and then the chart. The model chained them, and the skill kept the order the same each time.
- **Safety stays on the server.** The model only chooses from five approved widgets and fills them with data from tools. It never writes page code, and every number comes from the caller's company.

**A fixed UI would be better**

- **Repeated jobs.** Entering an order or checking an import is the same every time. A fixed form or status page is faster and never surprises you, which is why those intents always open the same widget.
- **When every screen must appear.** The model sometimes skipped the chart (2 of 10). A fixed monthly report always shows every part.
- **Exact layout.** A printed report or a board pack needs the same layout every month. That is a job for a fixed report, not a screen chosen at run time.

## Practice questions

I answered all 15 practice questions, then checked the key and studied the concept behind each one I got wrong.

## Reflection

- **What I learned:** Generative UI is not the model drawing new pages. It means the model picks from a small set of safe, well-described widgets and fills them with real data, so the screen follows what the user asks. Good widget descriptions and a skill for the order of screens matter as much as the code.
- **What was hard and how I got past it:** At first Claude answered from my step 18 connector, so I turned off every Stockroom connector except step 19. A full test run also found a bug (an empty answer had no table columns), which I fixed and redeployed. Running 20 prompts by hand was too slow, so I ran the automated eval for all 20 and checked one intent by hand in each client.
- **What I will learn next on my own:** I want to find out why the chart was skipped in 2 of the 10 real runs, improve the tool and skill wording, and run the eval again to see if it gets to 10 of 10.
