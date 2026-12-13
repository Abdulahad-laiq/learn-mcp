import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// The built widgets (npm run build:widgets): each is one self-contained HTML
// file with React, the MCP Apps client and the CSS inlined. Vite puts the
// file's text into the Worker bundle, so nothing is read from disk at run time.
import orderFormHtml from "../../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../../widgets/dist/task-status.html?raw";

// The screens, as MCP Apps UI resources (book lesson 20.3). A tool points to
// one with _meta.ui.resourceUri; the host reads the resource, shows it in a
// sandboxed frame, and hands it the tool's result.
//
// These are FIXED screens the model chooses between (book lesson 20.10). The
// model picks the tool, and so the screen, and fills it with data; it never
// writes the screen's code.

export const WIDGETS = {
  ordersTable: { uri: "ui://stockroom/orders-table.html", name: "Orders table", html: ordersTableHtml },
  salesChart: { uri: "ui://stockroom/sales-chart.html", name: "Sales chart", html: salesChartHtml },
  orderForm: { uri: "ui://stockroom/order-form.html", name: "Order form", html: orderFormHtml },
  taskStatus: { uri: "ui://stockroom/task-status.html", name: "Report status", html: taskStatusHtml },
} as const;

export type WidgetName = keyof typeof WIDGETS;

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
        description: `The ${widget.name.toLowerCase()} screen that Stockroom's tools show in the chat.`,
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
