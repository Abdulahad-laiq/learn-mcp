import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { stockLevels } from "../inventory/queries";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { StockPageSchema } from "../widgets/views";
import { withStorageErrors } from "./errors";

export { StockRowSchema } from "../widgets/views";

const PAGE = 50;

const GetStockLevelsInput = z.object({
  low_only: z.boolean().default(false).describe("true for only the products at or below their reorder point."),
  location: z.string().trim().min(1).max(100).optional().describe("Only this location, by its exact name, such as 'Main stockroom'."),
  page: z.number().int().min(1).max(100).default(1).describe(`Page number, ${PAGE} rows per page.`),
});

export function registerGetStockLevels(server: McpServer): void {
  registerAppTool(
    server,
    "get_stock_levels",
    {
      title: "Get stock levels",
      description:
        "Show how much of each product the user's company has on hand, per location, low stock first. Use it when the " +
        "user wants to SEE stock: 'how much rice do we have?', 'show me our stock', 'what's in the shop floor?'. For one " +
        "named product, find_products answers faster. Not for the overall picture (get_inventory_kpis) or for ordering " +
        "(open_reorder_form)." +
        shows("stockTable"),
      inputSchema: GetStockLevelsInput,
      outputSchema: StockPageSchema,
      _meta: widgetMeta("stockTable"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ low_only, location, page }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("get_stock_levels", "It only reads, so it is safe to try again.", async () => {
        // One row more than a page tells us whether there is a next page.
        const rows = await forTenant(caller, (db) => stockLevels(db, caller.orgId, { lowOnly: low_only, location, limit: PAGE + 1, offset: (page - 1) * PAGE }));
        const more = rows.length > PAGE;
        const shown = rows.slice(0, PAGE);
        const lines = shown.map((r) => `- ${r.sku} ${r.name} @ ${r.location}: ${r.on_hand} ${r.unit}${r.low ? ` (LOW, reorder point ${r.reorder_point})` : ""}`);
        return {
          content: [{ type: "text" as const, text: shown.length ? `Stock, page ${page}:\n${lines.join("\n")}${more ? "\nMore on the next page." : ""}` : "No stock rows match." }],
          structuredContent: { rows: shown, page, more },
        };
      });
    },
  );
}
