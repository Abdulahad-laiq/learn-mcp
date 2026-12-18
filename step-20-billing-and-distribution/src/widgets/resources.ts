import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// The built widgets (npm run build:widgets): each is one self-contained HTML
// file with React, the MCP Apps client and the CSS inlined. Vite puts the
// file's text into the Worker bundle, so nothing is read from disk at run time.
import chartHtml from "../../widgets/dist/chart.html?raw";
import formHtml from "../../widgets/dist/form.html?raw";
import kpiCardHtml from "../../widgets/dist/kpi-card.html?raw";
import planHtml from "../../widgets/dist/plan.html?raw";
import reportHtml from "../../widgets/dist/report.html?raw";
import tableHtml from "../../widgets/dist/table.html?raw";

// The screens, as MCP Apps UI resources (book lesson 20.3). A tool points to
// one with _meta.ui.resourceUri; the host reads the resource, shows it in a
// sandboxed frame, and hands it the tool's result.
//
// These are FIXED screens the model chooses between (book lesson 20.10). The
// model picks the tool, and so the screen, and fills it with data; it never
// writes the screen's code.

// Step 19: a small library of five screens with one prop shape
// (src/widgets/views.ts). Each `use` line says when the screen fits; it goes
// into the resource's description, and the tools that show the screen repeat
// it, so the model can choose between them.
export const WIDGETS = {
  kpiCard: {
    uri: "ui://stockroom/kpi-card.html",
    name: "KPI card",
    use: "One to four headline numbers (revenue, orders, average order) with the change against the previous period. For 'how did we do?' questions.",
    html: kpiCardHtml,
  },
  chart: {
    uri: "ui://stockroom/chart.html",
    name: "Chart",
    use: "A line over time (by month) or bars for a ranking (by product, customer, city or category), with an optional forecast drawn as an estimate. For trends and comparisons.",
    html: chartHtml,
  },
  table: {
    uri: "ui://stockroom/table.html",
    name: "Table",
    use: "Rows to read one by one: orders, customers, products, with paging and highlighted big values. For 'show me', 'list' and 'who' questions.",
    html: tableHtml,
  },
  form: {
    uri: "ui://stockroom/form.html",
    name: "Order form",
    use: "The user's draft order to fill in and submit, with a confirmation before anything is saved. Only for entering an order.",
    html: formHtml,
  },
  report: {
    uri: "ui://stockroom/report.html",
    name: "Report",
    use: "Progress and result of background work (a sales report run), with Approve for a manager. For work that takes longer than one reply.",
    html: reportHtml,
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
