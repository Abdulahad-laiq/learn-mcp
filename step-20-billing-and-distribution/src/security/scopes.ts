import { requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";

// Step 16: OAuth scopes, the APP's permission (what the user let Claude or
// ChatGPT do for them when they connected). They are one of two guards:
//
//   1. The scope, checked here, before any of our code runs: does this TOKEN
//      allow this kind of call? A token without stockroom:write can't call a
//      write tool, whoever the user is.
//   2. The role, checked inside each tool from the membership table on every
//      request (src/tenant/): may this PERSON do it in this company today?
//
// Both must say yes. A member's token may carry stockroom:admin (the client
// asks for every scope the server lists), and the role check still refuses
// them; an admin who connected an app with read access only gets a 403 from
// the scope check, however powerful their role (book lesson 18.7).

// The names live in scope-names.ts, which imports nothing, so the auth
// config (also loaded by the schema CLI outside the Workers runtime) can use them.
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./scope-names";
export { ADMIN_SCOPE, READ_SCOPE, STOCKROOM_SCOPES, WRITE_SCOPE } from "./scope-names";

type Level = "read" | "write" | "admin";

/**
 * The scope level of every tool. A tool that isn't listed can't be registered
 * (src/security/harden.ts throws), so a new tool can't ship without someone
 * deciding what it needs. "read" tools need only the scope every request
 * already has.
 */
export const TOOL_SCOPES: Record<string, Level> = {
  // Read: look things up, change nothing.
  describe_schema: "read",
  answer_business_question: "read",
  compare_designs: "read",
  list_orders: "read",
  get_sales_summary: "read",
  // Step 19: the dashboard's KPI card and forecast.
  get_sales_kpis: "read",
  get_sales_forecast: "read",
  list_company_members: "read",
  list_my_companies: "read",
  get_company_settings: "read",
  search_sales_policy: "read",
  find_products: "read",
  open_order_form: "read",
  get_company_playbook: "read",
  view_draft: "read",
  get_import_status: "read",
  get_report_status: "read",
  list_recent_events: "read",
  // Step 20: the plan and this month's usage.
  get_my_plan: "read",
  // Write: the user's own work.
  create_order: "write",
  add_to_draft: "write",
  clear_draft: "write",
  submit_draft: "write",
  start_sales_report: "write",
  generate_sales_report: "write",
  // Admin: the company itself. The role check inside each tool still applies.
  invite_member: "admin",
  remove_member: "admin",
  update_company_settings: "admin",
  update_company_playbook: "admin",
  add_policy_document: "admin",
  bulk_import_orders: "admin",
  approve_report: "admin",
  // Step 20: opens Stripe Checkout for the company (owners and admins only).
  upgrade_plan: "admin",
};

/**
 * The SDK's per-tool scope check for a tool, or undefined for a read tool.
 * requireScopes() runs in the transport before the tool's handler: if the
 * token lacks a scope it answers HTTP 403 with
 * `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`, which
 * tells the client which scopes to ask the user for (step-up). It checks the
 * token's scope claim only; it knows nothing about roles or companies.
 */
export function scopeChallengeFor(tool: string): ScopeChallengeHandler | undefined {
  const level = TOOL_SCOPES[tool];
  if (level === undefined) throw new Error(`Tool ${tool} has no entry in TOOL_SCOPES (src/security/scopes.ts). Decide what it needs before registering it.`);
  if (level === "write") return requireScopes(READ_SCOPE, WRITE_SCOPE);
  if (level === "admin") return requireScopes(READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE);
  return undefined;
}
