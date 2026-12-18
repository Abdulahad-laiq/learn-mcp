import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// The built widgets (npm run build:widgets): each is one self-contained HTML
// file with React, the MCP Apps client and the CSS inlined. Vite puts the
// file's text into the Worker bundle, so nothing is read from disk at run time.
import dashboardHtml from "../../widgets/dist/dashboard.html?raw";
import planHtml from "../../widgets/dist/plan.html?raw";
import poCardHtml from "../../widgets/dist/po-card.html?raw";
import reorderFormHtml from "../../widgets/dist/reorder-form.html?raw";
import stockTableHtml from "../../widgets/dist/stock-table.html?raw";

// The screens, as MCP Apps UI resources (book lesson 20.3). A tool points to
// one with _meta.ui.resourceUri; the host reads the resource, shows it in a
// sandboxed frame, and hands it the tool's result.
//
// These are FIXED screens the model chooses between (book lesson 20.10). The
// model picks the tool from what the user wants, and so the screen, and fills
// it with data; it never writes the screen's code.
//
// Step 21 (Stockroom Inventory): four screens, one per intent, plus step 20's
// plan screen. Each `use` line says which intent the screen is for. It goes
// into the resource's description, and every tool that shows the screen
// repeats it (shows() below), so the model reads the same words in both places:
//   "how are we doing?"           -> dashboard      (get_inventory_kpis)
//   "how much do we have?"        -> stock table    (get_stock_levels, list_low_stock)
//   "let's reorder" / "order X"   -> reorder form   (open_reorder_form)
//   "show / approve PO-1001"      -> purchase order (get, create, approve)
export const WIDGETS = {
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Inventory dashboard",
    use: "The stockroom at a glance: stock value, products low or out of stock, open purchase orders, and the items running lowest. For 'how are we doing?', 'give me an overview' and 'anything I should worry about?'.",
    html: dashboardHtml,
  },
  stockTable: {
    uri: "ui://stockroom/stock-table.html",
    name: "Stock table",
    use: "Every product's stock on hand per location, low items flagged first, with paging. For 'how much do we have?', 'show me our stock' and 'what is running out?'. Read-only: to order, use the reorder form.",
    html: stockTableHtml,
  },
  reorderForm: {
    uri: "ui://stockroom/reorder-form.html",
    name: "Reorder form",
    use: "A form the user fills in to restock: the low items for one supplier with suggested quantities they can change, then 'Create draft' makes a draft purchase order. For 'let's reorder', 'restock' and 'order more from <supplier>'.",
    html: reorderFormHtml,
  },
  poCard: {
    uri: "ui://stockroom/po-card.html",
    name: "Purchase order card",
    use: "One purchase order: supplier, status, lines and total, with Approve for a manager while it is a draft. For 'show me PO-1001', after creating a draft, and for approving one.",
    html: poCardHtml,
  },
  // Step 20: the company's plan and this month's usage. No checkout inside:
  // its one link opens the billing page in the browser.
  plan: {
    uri: "ui://stockroom/plan.html",
    name: "Plan and usage",
    use: "The company's plan and how much of each monthly limit is used. Only for plan, usage and limit questions.",
    html: planHtml,
  },
} as const;

export type WidgetName = keyof typeof WIDGETS;

/** The sentence a tool description adds about the screen it shows. */
export function shows(name: WidgetName): string {
  return ` Shows the ${WIDGETS[name].name.toLowerCase()} screen: ${WIDGETS[name].use}`;
}

/** The _meta that links a tool to its screen. */
export function widgetMeta(name: WidgetName): { ui: { resourceUri: string } } {
  return { ui: { resourceUri: WIDGETS[name].uri } };
}

export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: `Stockroom's ${widget.name.toLowerCase()} screen. ${widget.use}`,
        _meta: {
          ui: {
            // No csp entry: the default allows no outside origins at all. The
            // page needs none, because everything is inlined and live data
            // reaches it only through tool calls via the host (lesson 20.6).
            prefersBorder: true,
          },
        },
      },
      async () => ({
        // The HTML is the same for every company and user: it holds no data.
        // Data arrives only with each tool result, checked per caller.
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
