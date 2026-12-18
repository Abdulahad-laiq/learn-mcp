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
  list_company_members: "read",
  list_my_companies: "read",
  get_company_settings: "read",
  search_supplier_terms: "read",
  find_products: "read",
  get_stock_levels: "read",
  list_low_stock: "read",
  list_suppliers: "read",
  get_inventory_kpis: "read",
  open_reorder_form: "read",
  get_purchase_order: "read",
  list_purchase_orders: "read",
  // Step 20: the plan and this month's usage.
  get_my_plan: "read",
  // Write: the user's own work (staff and managers).
  record_stock_movement: "write",
  create_purchase_order: "write",
  // Admin: the company itself (managers). The role check inside each tool still applies.
  invite_member: "admin",
  remove_member: "admin",
  update_company_settings: "admin",
  add_supplier_document: "admin",
  upsert_product: "admin",
  upsert_supplier: "admin",
  approve_purchase_order: "admin",
  cancel_purchase_order: "admin",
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
