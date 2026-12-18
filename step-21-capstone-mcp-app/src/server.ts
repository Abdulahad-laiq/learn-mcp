import { McpServer } from "@modelcontextprotocol/server";
import { registerAddSupplierDocument } from "./tools/add-supplier-document";
import { registerApprovePurchaseOrder } from "./tools/approve-purchase-order";
import { registerCancelPurchaseOrder } from "./tools/cancel-purchase-order";
import { registerCreatePurchaseOrder } from "./tools/create-purchase-order";
import { registerFindProducts } from "./tools/find-products";
import { registerGetInventoryKpis } from "./tools/get-inventory-kpis";
import { registerOpenReorderForm } from "./tools/open-reorder-form";
import { registerGetPurchaseOrder } from "./tools/get-purchase-order";
import { registerGetStockLevels } from "./tools/get-stock-levels";
import { registerListLowStock } from "./tools/list-low-stock";
import { registerListPurchaseOrders } from "./tools/list-purchase-orders";
import { registerListSuppliers } from "./tools/list-suppliers";
import { registerRecordStockMovement } from "./tools/record-stock-movement";
import { registerUpsertProduct } from "./tools/upsert-product";
import { registerUpsertSupplier } from "./tools/upsert-supplier";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerRemoveMember } from "./tools/remove-member";
import { registerSearchSupplierTerms } from "./tools/search-supplier-terms";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerGetMyPlan } from "./tools/get-my-plan";
import { registerUpgradePlan } from "./tools/upgrade-plan";
import { registerWidgetResources } from "./widgets/resources";
import { verifyRequestState } from "./security/confirm";
import { hardenTools } from "./security/harden";

/**
 * The factory the handler calls on every request. It builds a brand-new
 * McpServer and registers the tools, so no two requests ever share a server
 * or anything that was set while answering one of them. Business data lives
 * in Neon Postgres (see db.ts) and sign-in data in D1, never in this object.
 *
 * Every tool is scoped to the caller's company through the tenant context
 * (src/tenant), never through its input.
 */
export function createServer(options: { noUpsell?: boolean } = {}): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-21",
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
      // a huge nested payload is refused cheaply.
      maxToolInputElements: 2_000,
    },
  );

  // Step 16: from here on every registerTool() also gets its scope check, the
  // AI rate limit, an audit line and the untrusted-data note (src/security/harden.ts).
  hardenTools(server);

  // Step 21: Stockroom Inventory (NOTES.md). Products, stock, suppliers and
  // purchase orders, on the inventory tables of migration 0020. Staff read
  // and record stock and draft purchase orders; managers (admins and owners)
  // change the catalog and approve or cancel orders, checked on every call.
  registerFindProducts(server);
  registerGetStockLevels(server);
  registerListLowStock(server);
  registerListSuppliers(server);
  registerGetInventoryKpis(server);
  registerOpenReorderForm(server);
  registerRecordStockMovement(server);
  registerUpsertProduct(server);
  registerUpsertSupplier(server);
  registerCreatePurchaseOrder(server);
  registerGetPurchaseOrder(server);
  registerListPurchaseOrders(server);
  registerApprovePurchaseOrder(server);
  registerCancelPurchaseOrder(server);

  // The company itself. Which companies you're in (switching means
  // reconnecting), its settings, and its people. Admin-only ones (managers)
  // check the role from the tenant context on every call.
  registerListMyCompanies(server);
  registerListCompanyMembers(server);
  registerGetCompanySettings(server);
  registerUpdateCompanySettings(server);
  registerInviteMember(server);
  registerRemoveMember(server);

  // Extra 2: search by meaning (pgvector) over each company's supplier terms,
  // citing document and rule or abstaining, inside the caller's company only.
  registerSearchSupplierTerms(server);
  registerAddSupplierDocument(server);

  // The widget resources (MCP Apps). The inventory screens are added here.
  registerWidgetResources(server);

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
