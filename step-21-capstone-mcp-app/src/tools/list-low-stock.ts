import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { stockLevels } from "../inventory/queries";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { LowStockSchema } from "../widgets/views";
import { withStorageErrors } from "./errors";

const ListLowStockInput = z.object({
  limit: z.number().int().min(1).max(100).default(50).describe("At most this many products."),
});

export function registerListLowStock(server: McpServer): void {
  registerAppTool(
    server,
    "list_low_stock",
    {
      title: "List low stock",
      description:
        "List the products at or below their reorder point, with how many to order and from which supplier. Use it when " +
        "the user ASKS what is low: 'what is running out?', 'what should we reorder?'. When they want to go ahead and " +
        "order ('let's reorder', 'restock the rice'), use open_reorder_form instead." +
        shows("stockTable"),
      inputSchema: ListLowStockInput,
      outputSchema: LowStockSchema,
      _meta: widgetMeta("stockTable"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("list_low_stock", "It only reads, so it is safe to try again.", async () => {
        const rows = await forTenant(caller, (db) => stockLevels(db, caller.orgId, { lowOnly: true, limit, offset: 0 }));
        const items = rows.map((r) => ({ ...r, suggested_qty: r.reorder_qty }));
        const lines = items.map((r) => `- ${r.sku} ${r.name} @ ${r.location}: ${r.on_hand} left (reorder point ${r.reorder_point}); order ${r.suggested_qty} from ${r.supplier ?? "no supplier set"}`);
        return {
          content: [{ type: "text" as const, text: items.length ? `${items.length} product(s) need reordering:\n${lines.join("\n")}` : "Nothing is at or below its reorder point." }],
          structuredContent: { items },
        };
      });
    },
  );
}
