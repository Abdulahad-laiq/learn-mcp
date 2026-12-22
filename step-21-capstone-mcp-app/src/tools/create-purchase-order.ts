import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { billed } from "../billing/listing";
import { withMeter } from "../billing/meter";
import { forTenant } from "../db";
import { createPurchaseOrder } from "../inventory/queries";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { toolError, withStorageErrors } from "./errors";
import { describeOrder, PurchaseOrderSchema } from "./purchase-order-shared";
import { logInventoryEvent } from "../observability/events";
import { checkWriteLimit } from "./rate-limit";

const CreatePurchaseOrderInput = z.object({
  supplier: z.string().trim().min(1).max(120).describe("The supplier's exact name (list_suppliers or list_low_stock gives it)."),
  location: z.string().trim().min(1).max(100).default("Main stockroom").describe("Where the goods will be delivered."),
  lines: z
    .array(
      z.object({
        sku: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{0,31}$/, { error: "use the product's SKU, such as BR-5K." }),
        qty: z.number().int().min(1).max(100000),
      }),
    )
    .min(1, { error: "add at least one product." })
    .max(50, { error: "at most 50 products per order; split it into two orders." })
    .refine((lines) => new Set(lines.map((l) => l.sku)).size === lines.length, { error: "list each SKU once, with its total quantity." }),
  note: z.string().trim().max(500).optional(),
});

export function registerCreatePurchaseOrder(server: McpServer): void {
  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Create a DRAFT purchase order to one supplier for the user's company, at each product's current cost. Nothing " +
        "is sent: a manager approves it with approve_purchase_order. Check the supplier and quantities with the user first; " +
        "list_low_stock suggests both. Not idempotent: calling twice makes two drafts. When the user wants to pick the " +
        "items and quantities themselves ('let's reorder'), open_reorder_form is better: its form calls this tool." +
        shows("poCard"),
      inputSchema: CreatePurchaseOrderInput,
      outputSchema: PurchaseOrderSchema,
      _meta: widgetMeta("poCard"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ supplier, location, lines, note }, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "create_purchase_order");
      if (limited) return limited;
      // Step 21 (extra 1): each draft counts one purchase order on the plan;
      // a refused order (unknown supplier, SKU) or a failure gives it back.
      return withMeter(billed(ctx), "purchase_orders", "create_purchase_order", () => withStorageErrors("create_purchase_order", "Check list_purchase_orders before retrying, so you don't make a second draft.", async () => {
        const result = await forTenant(caller, (db) => createPurchaseOrder(db, caller.orgId, { supplier, location, lines, note, userId: caller.userId }));
        if (result.status === "unknown_supplier") return toolError(`No supplier named "${supplier}". Use list_suppliers for the exact name.`);
        if (result.status === "unknown_location") return toolError(`No location named "${location}". Use get_stock_levels to see your locations.`);
        if (result.status === "unknown_products") return toolError(`These SKUs aren't in your catalog: ${result.skus.join(", ")}. Use find_products for the right SKU. No order was made.`);
        logInventoryEvent(caller, { event: "purchase_order", action: "created", outcome: "changed", po_no: result.order.po_no });
        return {
          content: [{ type: "text" as const, text: `Draft created. ${describeOrder(result.order)}\nA manager must approve it with approve_purchase_order before it goes out.` }],
          structuredContent: result.order,
        };
      }));
    },
  );
}
