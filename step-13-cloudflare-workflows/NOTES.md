Live /mcp URL: https://learn-mcp-step-13.nafees-banquet123.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows

## Summary

Stockroom wants year-end sales reports that may take minutes to build and must wait for a manager's approval before they are published. A single tool call can't do that: a long request is cut off, and nothing kept in memory survives a crash or a redeploy. Step 13 builds the report as a Cloudflare Workflow inside the same Worker that serves `/mcp`:

- **`start_sales_report`** records the report in Neon, starts a Workflow run and returns the report ID straight away.
- **The `SalesReportWorkflow`** reads the year's orders in pages, adds them up, saves the report, then waits for an admin's decision and publishes or rejects it.
- **`get_report_status`** shows the step the report is on, any error and, once built, a short summary.
- **`approve_report`** (admins and owners only) sends the decision the run is waiting for.

## Architecture

| Concern | Where it lives | Why |
| --- | --- | --- |
| Reports (status, step, totals, who decided) | Neon table `sales_reports` (row-level security) | The source of truth. Cloudflare keeps a finished run for only 3 days on the free plan, while a report is kept |
| The job itself, its saved steps and its wait | Workflow `learn-mcp-step-13-sales-report` (class `SalesReportWorkflow`) | One job with ordered steps, retries and a wait for an outside event |
| Bulk imports, draft orders, rate limits | Queues (step 12), `UserState` Durable Object (step 11) | Unchanged |

The Workflow is declared with `exports.workflow({ name: "learn-mcp-step-13-sales-report" })` and bound as `SALES_REPORTS` with `bindings.workflow()` in `cloudflare.config.ts`. The class is exported from `src/index.ts`. The step number is part of the name, so step 14's copy gets runs of its own. The report ID is also the Workflow instance ID, so one key finds both.

## The Workflow's steps

The run's params are the step 7 tenant envelope (`orgId`, `userId`, `requestId`), the report ID and the year, all checked with Zod before anything is trusted. Every step reaches Neon through the tenant router (`forTenant`), so row-level security applies and a dedicated-tier company uses its own database.

| Step | What it does | Why it is safe to retry |
| --- | --- | --- |
| `check access` | Reads the starter's membership again | Only reads |
| `start building` | Records the report (if needed) and moves it from queued to building | `ON CONFLICT DO NOTHING`, and the move only happens *from* queued |
| `read orders page N` | Reads up to 500 orders after the last order ID of the previous page and adds them up in SQL by month, product and customer | A fixed slice of orders, taken from the previous step's saved result. `pages_read` is set, never added to |
| `compute totals` | Merges the pages: 12 months, top 10 products and customers, in whole cents | Pure arithmetic on saved results, no database |
| `save report` | Re-checks the starter, then saves the totals with status ready | Writes only `WHERE status = 'building'` |
| `wait for approval` | `step.waitForEvent("report-approval")`, with a 3-day timeout | Workflows keeps the event it received, so a resumed run gets the same decision back |
| `publish report` | Re-checks the approver and the starter, then marks the report published or rejected | Writes only `WHERE status = 'ready'` |
| `refuse` / `expire` / `mark failed` | End the report with a clear reason | Each moves the row only from the statuses it expects |

The adding up is done in SQL because a free-plan step gets only 10 ms of CPU, and waiting for the database doesn't count against it. Paging by order ID (rather than `OFFSET`) pins each page to the orders it covers, so an order added during the run can't be counted twice.

**While the run waits for approval**, the instance shows as waiting. It isn't running anywhere, uses no CPU and doesn't count toward the concurrent-run limit. When the event arrives, or the 3 days pass, `run()` starts again from the top. Every finished step hands back its saved result without touching Neon, and the run carries on at the publish step. An approval sent before the run reaches the wait is held for it.

## Tools added

| Tool | Behaviour | Annotations |
| --- | --- | --- |
| `start_sales_report` | Any member, behind the write rate limit. Takes a year (default: last year) and refuses a year that hasn't started. Records the report, starts the run and returns the report ID at once | write, non-destructive, not idempotent |
| `get_report_status` | The status, current step, pages read, Cloudflare's run status, any error and, once built, a summary (revenue, best month, top 3 products and customers). Without an ID, the 5 most recent reports | read-only, idempotent |
| `approve_report` | Admins and owners only, behind the write rate limit. The report must be in the caller's company and ready. Sends the approve or reject event. A decision is final | write, non-destructive, idempotent |

## Tenant isolation and authority at run time

- Every run carries the tenant envelope from the verified sign-in token. No tool takes a company or user ID.
- `get_report_status` and `approve_report` look the report up in Neon first, as the caller. Another company's report is never found, so no event can reach its run. A member sees only their own reports, while an admin or owner sees every report in the company. A made-up ID, another company's ID and a colleague's ID all get the same "not found" reply.
- Right before publishing, the run reads the database again. The approver must still be an admin or owner of the company, and the starter must still be a member. If either has lost the right, the report is refused with a clear reason, for example "The person who approved this report is now a member, and only company admins and owners may approve reports, so it was not published."
- Migration `0014_sales_reports.sql` gives the table the same forced row-level security as every other company table, and the RLS matrix test now covers it.

## Testing

- **`test/reports.test.ts`** (19 tests), run in the local Workflows engine against a real Neon branch:
  - adding up pages exactly, in any order, and the top-10 limit
  - a report whose totals match a plain SQL count
  - a page read that fails twice is retried and finishes with the same totals
  - a step that fails on every retry marks the report failed, without leaking the error text
  - a starter removed before the run, and bad params (which fail at once, without retrying)
  - approve, reject and timeout (expired, totals kept)
  - **an approver demoted after approving, before publishing: the report is refused, not published**
  - a starter removed while the report waited, and an invalid approval event
  - the tool annotations, a future year, member and admin visibility, and a member who may not approve
- **`test/tenancy/cross-tenant.test.ts`** also attacks the three report tools with smuggled `org_id` and `user_id` arguments, and each company tries to read and approve the other's report. Nothing leaks and nothing changes.
- **Result:** the typecheck is clean and all 336 tests pass.
- **Retries:** `npm test -- test/reports.test.ts -t "retries a page read"` shows a failed step being retried. On the live server, `npx cf workflows instances get <id> --workflow-name learn-mcp-step-13-sales-report` lists every step with its attempts.

## Deployment

- **Worker:** `learn-mcp-step-13`. Without a token, `/mcp` returns 401 with the OAuth discovery document.
- **Dedicated resources:**
  - D1 `learn-mcp-step-13-auth`
  - KV `learn-mcp-step-13-cache`
  - queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`
  - Workflow `learn-mcp-step-13-sales-report`
  - Neon branch `step-13` in the shared and the dedicated-tenant projects, with migration `0014_sales_reports.sql`
  - Hyperdrive configs `learn-mcp-step-13` and `learn-mcp-step-13-tenant-bigretail`, with caching disabled
- **Free-plan limits:** Hyperdrive was at its 10-config limit, so the step 08 configs were deleted. The shared Neon project was at its 10-branch limit, and every branch there has a child, so none could be removed. The tests now make their throwaway branch in the dedicated-tenant project instead (`TEST_NEON_PROJECT=BIGRETAIL`). Step 13 uses one `step-13` branch for both local development and the deployed server.
- **First deploy:** `BETTER_AUTH_SECRET` was supplied through a temporary secrets file (`cf deploy --secrets-file`), deleted straight afterwards.

## Client verification

The demo sales were copied into each account's company. In each client I started a 2026 report, checked it until it was built, approved it, and checked that it was published.

| Client | Account | Orders | Units | Revenue | Best month | Result |
| --- | --- | --- | --- | --- | --- | --- |
| Claude | bitscalebot@gmail.com | 225 | 5,314 | 6,954,240.00 | July (889,510.00) | Published |
| ChatGPT | umer.laiq123@gmail.com | 225 | 5,314 | 6,954,240.00 | July (889,510.00) | Published |

The top products were Cooking Oil 5L, Basmati Rice 5kg and Mango Juice 1L x12, and the top customers were Blue Area Provisions, Saddar Mini Mart and Rehman Cash & Carry. `npx cf workflows instances list` showed the runs moving from waiting to complete after approval.

When asked to start another 2026 report, Claude first checked the existing reports with `get_report_status` and asked before starting a duplicate, as the tool description suggests.

Screenshots: `claude.png` and `claude-2.png` (Claude), and `chatgpt.png` and `chatgpt-2.png` (ChatGPT).

## Practice questions

I answered all fifteen practice questions on my own before checking them against the answer key. For each one I got wrong, I worked out why each incorrect option fails and reread the concept behind the question.

## Reflection

- **What I learned:** A Workflow saves the result of each step, so a long job can survive a crash or wait days for an approval and then carry on where it stopped. Every step must be safe to run twice, and the job must check again that people still have the right before it publishes anything.
- **What was hard and how I got past it:** The free-plan limits again. There was no room for new Hyperdrive configs or Neon branches, so I deleted step 08's Hyperdrive configs and moved the test branch to the other Neon project. Some tests also hung at first, because the local engine reports a waiting run differently, so I changed them to wait for the save step instead.
- **What I will learn next on my own:** MCP Tasks (step 14), which put a standard status-and-result interface on top of this Workflow, and how to send a notification when a report is ready instead of having the model keep checking.
