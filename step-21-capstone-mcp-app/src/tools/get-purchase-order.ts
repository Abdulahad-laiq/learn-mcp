import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { getPurchaseOrder } from "../inventory/queries";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { toolError, withStorageErrors } from "./errors";
import { describeOrder, PoNumber, PurchaseOrderSchema } from "./purchase-order-shared";

export function registerGetPurchaseOrder(server: McpServer): void {
  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get a purchase order",
      description:
        "Show one of the user's company's purchase orders by its number: supplier, status, lines and total. Use it when " +
        "the user names an order ('show me PO-1001', 'what's in the Indus order?') and before approving or cancelling one. " +
        "To find the number, use list_purchase_orders." +
        shows("poCard"),
      inputSchema: z.object({ po_no: PoNumber }),
      outputSchema: PurchaseOrderSchema,
      _meta: widgetMeta("poCard"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_no }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("get_purchase_order", "It only reads, so it is safe to try again.", async () => {
        const order = await forTenant(caller, (db) => getPurchaseOrder(db, caller.orgId, po_no));
        if (!order) return toolError(`No purchase order ${po_no} found in your company. Use list_purchase_orders to find it.`);
        return { content: [{ type: "text" as const, text: describeOrder(order) }], structuredContent: order };
      });
    },
  );
}
