import { McpServer } from "@modelcontextprotocol/server";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAddToDraft } from "./tools/add-to-draft";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerClearDraft } from "./tools/clear-draft";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetCompanyPlaybook } from "./tools/get-company-playbook";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerApproveReport } from "./tools/approve-report";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerStartSalesReport } from "./tools/start-sales-report";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerTasks } from "./tasks";
import { registerEvents } from "./events";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerGetSalesForecast } from "./tools/get-sales-forecast";
import { registerGetSalesKpis } from "./tools/get-sales-kpis";
import { registerRemoveMember } from "./tools/remove-member";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerSubmitDraft } from "./tools/submit-draft";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerViewDraft } from "./tools/view-draft";
import { registerGetMyPlan } from "./tools/get-my-plan";
import { registerUpgradePlan } from "./tools/upgrade-plan";
import { registerSkills } from "./skills";
import { registerWidgetResources } from "./widgets/resources";
import { verifyRequestState } from "./security/confirm";
import { hardenTools } from "./security/harden";

/**
 * The factory the handler calls on every request. It builds a brand-new
 * McpServer and registers the tools, so no two requests ever share a server
 * or anything that was set while answering one of them. Business data lives
 * in Neon Postgres (see db.ts) and sign-in data in D1, never in this object.
 *
 * Step 5 replaced the step 2 to 4 notes tools, resources and prompt (Workers
 * KV) with sales data on Neon, behind three read-only tools that run only
 * fixed SQL, scoped to the caller's company.
 */
export function createServer(options: { noUpsell?: boolean } = {}): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "1.0.0",
    },
    {
      // Step 16: the seal on a confirmation's requestState (src/security/confirm.ts).
      // The SDK runs this on every round that carries requestState, BEFORE the
      // tool: a changed, expired or other user's state is refused with -32602
      // and the tool never runs.
      requestState: { verify: verifyRequestState },
      // Step 16: at most this many array items and object members in one
      // tools/call's arguments, counted before the input schema is checked, so
      // a huge nested payload is refused cheaply. The biggest real input (an
      // order with 50 lines) uses about 150.
      maxToolInputElements: 2_000,
    },
  );

  // Step 16: from here on every registerTool() also gets its scope check, the
  // AI rate limit, an audit line and the untrusted-data note (src/security/harden.ts).
  hardenTools(server);

  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  registerCreateOrder(server);
  registerListCompanyMembers(server);

  // Step 07: the company itself. Which companies you're in (switching means
  // reconnecting), its settings, and its people. Admin-only ones check the
  // role from the tenant context on every call.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerInviteMember(server);
  registerRemoveMember(server);

  // Step 08: search by meaning (pgvector), inside the caller's company only.
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  registerAddPolicyDocument(server);

  // Step 09: screens in the chat (MCP Apps). list_orders shows the orders
  // table, get_sales_summary the sales chart, and open_order_form the order
  // form, whose Create order button calls create_order through the host.
  registerOpenOrderForm(server);
  registerWidgetResources(server);

  // Step 19: the intent-driven dashboard. Two more read tools for the widget
  // library: the KPI card and the forecast chart (DASHBOARD.md).
  registerGetSalesKpis(server);
  registerGetSalesForecast(server);

  // Step 10: Skills over MCP. A shared monthly-sales-review skill for every
  // company, plus a company-playbook skill built from each company's own
  // playbook (src/skills/). Admins edit the playbook with
  // update_company_playbook; get_company_playbook reads it in clients that
  // don't support the skills extension.
  registerGetCompanyPlaybook(server);
  registerUpdateCompanyPlaybook(server);
  registerSkills(server);

  // Step 11: a draft order built over several messages, kept in the user's own
  // UserState Durable Object (src/state/) and submitted to Neon with the
  // create_order logic. Every write tool also checks the user's rate limit
  // there first (src/tools/rate-limit.ts).
  registerAddToDraft(server);
  registerViewDraft(server);
  registerClearDraft(server);
  registerSubmitDraft(server);

  // Step 12: bulk imports in the background. bulk_import_orders puts the CSV's
  // rows on a queue and answers at once; this same Worker's queue() handler
  // writes them (src/imports/), and get_import_status reports progress.
  registerBulkImportOrders(server);
  registerGetImportStatus(server);

  // Step 13: year-end sales reports, built by a Workflow (src/reports/) in
  // the background. start_sales_report answers at once with a report ID, and
  // get_report_status shows the step it is on and, when built, a summary.
  // approve_report (admins only) sends the decision the run's last step waits for.
  registerStartSalesReport(server);
  registerGetReportStatus(server);
  registerApproveReport(server);

  // Step 14: the same reports as MCP tasks. generate_sales_report answers a
  // client that supports the Tasks extension with a task handle, which it
  // follows with tasks/get (src/tasks/); any other client gets a report_id to
  // follow with get_report_status above, the fallback.
  registerGenerateSalesReport(server);
  registerTasks(server);

  // Step 15: business events (the MCP Events extension, src/events/).
  // create_order records order.created, and sales.threshold_reached when a
  // month reaches the company's target, in an outbox table in the order's own
  // transaction. Clients poll them (events/poll) or get them POSTed to a
  // webhook through the events queue (events/subscribe). list_recent_events
  // returns the same events to clients that don't support the extension.
  registerEvents(server);
  registerListRecentEvents(server);

  // Step 20: plans and billing. Every tool call above is checked against the
  // company's plan and counted (src/security/harden.ts, src/billing/meter.ts);
  // these two are never counted. get_my_plan shows the plan and usage;
  // upgrade_plan opens Stripe Checkout in the browser (URL elicitation). The
  // plan changes only through Stripe's webhook (src/billing/webhook.ts).
  registerGetMyPlan(server);
  // Not for the ChatGPT listing: a listed plugin may not offer upgrade flows
  // (OpenAI's guidelines, section 5.1). Its limits still apply.
  if (!options.noUpsell) registerUpgradePlan(server);

  return server;
}
