Live /mcp URL: https://learn-mcp-step-14.nafees-banquet123.workers.dev/mcp

# Step 14: Long-Running Work with Tasks

## Summary

Stockroom's managers want reports over any range of months, not only one calendar year, and they want the chat to show how far a long report has got instead of the model guessing. Step 13 already builds a report as a Cloudflare Workflow. Step 14 puts that same Workflow behind the **MCP Tasks extension** (`io.modelcontextprotocol/tasks`, spec 2026-07-28):

- **`generate_sales_report`** takes `from_month` and `to_month` (whole months, up to 36), records the report in Neon, starts one Workflow run and answers at once. A client that supports Tasks gets a **task handle**; any other client gets a `report_id` to follow with `get_report_status`.
- **`tasks/get`, `tasks/update` and `tasks/cancel`** are served by the same Worker (`src/tasks/`), and the server announces the extension in its capabilities.
- **A report over 12 months asks first.** With Tasks, the task waits in `input_required` with a form stating its months and orders. Without Tasks, the first call starts nothing and states the size, and the model calls again with `confirm_large: true` after the user says yes.
- **Progress:** the Workflow counts the orders first, so the status can say "page X of Y (N of M orders)".
- **TaskStatus widget:** `get_report_status` now shows a Report status screen with a **Check progress** button, then the finished report.

## Architecture

| Concern | Where it lives | Why |
| --- | --- | --- |
| Reports: period, status, progress, order count, totals | Neon table `sales_reports` (row-level security), migrations `0015_report_periods_and_tasks.sql` and `0016_report_size.sql` | The source of truth. A task ID is the report ID, so `tasks/get` reads this row as the caller |
| The job, its saved steps and its two waits | Workflow `learn-mcp-step-14-sales-report` (class `SalesReportWorkflow`) | Ordered steps, retries, and waits for the user's confirmation and the admin's approval |
| The Tasks protocol | `src/tasks/index.ts`, `protocol.ts`, `report-task.ts` | Turns a report row into a task: `working`, `input_required`, `completed`, `failed` or `cancelled` |
| The status screen | `widgets/src/task-status.tsx`, resource `ui://stockroom/task-status.html` | A fixed MCP Apps screen the model shows through `get_report_status` |
| Imports, drafts, rate limits | Queues (step 12), `UserState` Durable Object (step 11) | Unchanged |

One UUID is the report ID, the task ID and the Workflow instance ID, so one key finds all three.

### How a report maps to a task

| Report status | Task status | What the client sees |
| --- | --- | --- |
| `queued`, `building` | `working` | Progress in `statusMessage`, poll every 5 seconds |
| `awaiting_confirmation` | `input_required` | The confirmation form (only for the user who started it) |
| `ready`, `published`, `rejected` | `completed` | The report as the task's result |
| `failed`, `refused` | `failed` | A clear reason, never the raw error |
| `cancelled` | `cancelled` | Who cancelled it, or why |

## The Workflow's steps (new in step 14 marked)

| Step | What it does | Why it is safe to retry |
| --- | --- | --- |
| `check access` | Reads the starter's membership again | Only reads |
| `count orders` (new) | Records the report if needed, counts the period's orders and sets `orders_in_period` | Sets the count, never adds to it |
| `ask for confirmation` (new) | Over 12 months only: moves the row from queued to `awaiting_confirmation` | Moves only *from* queued |
| `wait for confirmation` (new) | `step.waitForEvent`, timeout 1 day, then cancelled | Workflows keeps the event, so a resumed run gets the same answer |
| `check confirmation` (new) | The answer must come from the starter, in the same company, who is still a member right now | Only reads |
| `start building` | Moves the row to building | `ON CONFLICT DO NOTHING`, moves only from expected statuses |
| `read orders page N` | Up to 500 orders after the previous page's last ID, totals in SQL, sets `pages_read` | A fixed slice; progress is set, never added to |
| `compute totals` | Merges the pages | Pure arithmetic, no database |
| `save report` | Re-checks the starter, saves the totals | Writes only `WHERE status = 'building'` |
| `wait for approval` / `publish report` | Same as step 13: an admin approves, the run re-checks both users and publishes | Writes only `WHERE status = 'ready'` |

**Cancel** (`tasks/cancel`) terminates the Workflow instance first, so no later step can run, and only then marks the row `cancelled`. A report that already finished is left as it is.

## Tools added or changed

| Tool | Behaviour | Annotations |
| --- | --- | --- |
| `generate_sales_report` (new) | Any member, behind the write rate limit. Refuses a month that hasn't started, a backwards range and more than 36 months, each with what to do instead. Over 12 months it needs the user's yes | write, non-destructive, not idempotent |
| `get_report_status` (changed) | Now an MCP Apps tool that shows the TaskStatus screen | read-only, idempotent |
| `start_sales_report`, `approve_report` | Unchanged from step 13, kept so the step 13 flow still works | as in step 13 |

## Tenant isolation and authority at run time

- The company and user come only from the verified token. No tool or task method takes a company or user ID.
- `tasks/get`, `tasks/update` and `tasks/cancel` read the report **as the caller**. Another company's task gets `-32602 Task not found`, exactly the same as a task ID that never existed, so it can't even tell that the report exists.
- Only the user who started a long report can answer its confirmation. When the answer arrives, the run checks in the database that this user is still a member. If they were removed while it waited, the report is cancelled with "removed from the company while it waited".
- The Workflow run carries the tenant envelope (`orgId`, `userId`, `requestId`) and re-checks it before every write.

## Testing

| Check | Result |
| --- | --- |
| `npm run typecheck` | pass (`cf workers types` and three `tsc` projects) |
| `npm run build:widgets` | pass (orders-table, sales-chart, order-form, task-status) |
| `test/tasks.test.ts` | 21 of 21 pass |
| `test/reports.test.ts` | 19 of 19 pass |
| `test/tenancy/cross-tenant.test.ts` | now also attacks `generate_sales_report` with smuggled `org_id` and `user_id` |
| `npm test` (full suite) | still to do after the Neon test-branch cleanup; the last full run before the confirmation work was 346 of 349, and the 3 were timeouts that passed on rerun |
| Live `GET /mcp` without a token | `401` with `WWW-Authenticate: Bearer resource_metadata=...` |

Tests that prove the checklist items:

- **Tenant isolation:** "refuses another company's task with the very same answer as a task that doesn't exist" (`tasks/get`), "won't let another company cancel a task" (`tasks/cancel`), and the `tasks/update` part of "takes the answer only from the user who started it, in the same company".
- **Cancel stops the run:** "terminates the Workflow run on tasks/cancel, and the task reads cancelled" checks that the instance is `terminated` and the row is `cancelled`.
- **Authority at run time:** "cancels with a clear reason when the starter was removed from the company while it waited".
- **Confirmation:** a report over a year moves to `input_required` with a form stating its size and is built after a yes, is cancelled after a no, and the two-call fallback works.

## Deployment

- **Worker:** `learn-mcp-step-14`, deployed 12 December 2026.
- **Dedicated resources:** D1 `learn-mcp-step-14-auth`, KV `learn-mcp-step-14-cache`, queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`, Workflow `learn-mcp-step-14-sales-report`, and Hyperdrive configs for the shared and the BigRetail databases, with caching off.
- **Neon:** the shared Neon project had no room for another branch, so step 14 has a new project `learn-mcp-step-14` (branch `step-14`) for the shared tier, plus branch `step-14` of the BigRetail project for the dedicated tier. Migrations 0001 to 0016 are applied to both.

## Client support (Tasks extension)

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked 13 December 2026, didn't list Claude or ChatGPT as supporting Tasks. In my live tests:

- **Claude:** for the 23-month report, Claude asked me to confirm before building. After yes, the report was built and published; after no, it was cancelled with "You chose not to build this report", and nothing was built.
- **ChatGPT** took the **fallback path**: `generate_sales_report` returned a `report_id`, and `get_report_status` followed it with the TaskStatus screen.

Cancelling from the client needs `tasks/cancel`, so it is proved by the automated test.

## Client verification

The demo sales are in both companies: one company is connected in Claude and the other in ChatGPT. Each has 245 orders from December 2025 to November 2026.

| Test | Claude | ChatGPT |
| --- | --- | --- |
| Report Dec 2025 to Nov 2026 | Built: 245 orders, 5,725 units, revenue 7,353,830.00, best month Jul 2026; then approved and **published** | Built with the same totals, **Ready for approval** |
| Report Jan 2025 to Nov 2026 (23 months) | Asked first. After yes: built and **published**. After no: **cancelled**, nothing built | Tested in Claude only |
| Month that hasn't started (Dec 2026 to Mar 2027) | Refused, no report created | Tested in Claude only |
| Isolation: the other company's report ID | "No report with that ID in your company" | "Report not found" |

Top products: Cooking Oil 5L, Basmati Rice 5kg and Mango Juice 1L x12. Top customers: Blue Area Provisions, Saddar Mini Mart and Rehman Cash & Carry.

Screenshots:

- `claude.png`: the report started in Claude, and the Report status screen showing it ready for approval.
- `claude-2.png`: my recent reports with their IDs and statuses, and the ChatGPT company's report ID refused as not found in Claude.
- `chatgpt.png`: the same report in ChatGPT with the Report status screen and the sales summary.
- `chatgpt-2.png`: the Claude company's report ID refused as "Report not found" in ChatGPT.

## Practice questions

I answered all fifteen practice questions on my own before checking them against the answer key. For each one I got wrong, I worked out why each incorrect option fails and reread the concept behind the question.

## Reflection

- **What I learned:** A task gives the client an ID straight away, and the client checks it until the work is done, so a long report never holds a tool call open. The same Workflow from step 13 does the work; Tasks only adds a standard way to follow it, ask the user a question and cancel it.
- **What was hard and how I got past it:** Free-plan limits again. The Neon project had no room for another branch, so I made a new Neon project for step 14. It was also hard to keep a report safe while it waits for a yes, so I made sure only the person who started it can answer, and tested what happens if they are removed while it waits.
- **What I will learn next on my own:** Events (step 15), so the server can tell the client when a report is ready instead of the client checking again and again.
