import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { companyCurrency, inventoryKpis, stockLevels } from "../inventory/queries";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { InventoryDashboardSchema } from "../widgets/views";
import { withStorageErrors } from "./errors";

export function registerGetInventoryKpis(server: McpServer): void {
  registerAppTool(
    server,
    "get_inventory_kpis",
    {
      title: "Get inventory KPIs",
      description:
        "The headline numbers for the user's company's stockroom: stock value, products low or out of stock, open " +
        "purchase orders, and the five items running lowest. Use it FIRST for broad questions: 'how are we doing?', " +
        "'give me an overview', 'anything I should worry about?'. For the full list of stock use get_stock_levels." +
        shows("dashboard"),
      inputSchema: z.object({}),
      outputSchema: InventoryDashboardSchema,
      _meta: widgetMeta("dashboard"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("get_inventory_kpis", "It only reads, so it is safe to try again.", async () => {
        const { k, currency, low } = await forTenant(caller, async (db) => ({
          k: await inventoryKpis(db, caller.orgId),
          currency: await companyCurrency(db, caller.orgId),
          // Low items come first in stockLevels, so the first five are the ones to watch.
          low: await stockLevels(db, caller.orgId, { lowOnly: true, limit: 5, offset: 0 }),
        }));
        const money = (n: number) => (currency ? `${currency} ${n}` : String(n));
        const lowText = low.length ? ` Running lowest: ${low.map((r) => `${r.name} (${r.on_hand} ${r.unit})`).join(", ")}.` : "";
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Stock value ${money(k.stock_value)} across ${k.products} products; ${k.low_stock} low and ${k.out_of_stock} out of stock; ` +
                `${k.open_purchase_orders} open purchase order(s) worth ${money(k.open_purchase_value)}.${lowText}`,
            },
          ],
          structuredContent: { ...k, currency, running_low: low },
        };
      });
    },
  );
}
