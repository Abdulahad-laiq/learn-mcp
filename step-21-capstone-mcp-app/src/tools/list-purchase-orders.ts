import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { listPurchaseOrders } from "../inventory/queries";
import { getTenant } from "../tenant";
import { withStorageErrors } from "./errors";
import { PO_STATUSES } from "./purchase-order-shared";

const PAGE = 25;

const ListPurchaseOrdersInput = z.object({
  status: z.enum(PO_STATUSES).optional().describe("Only orders with this status."),
  page: z.number().int().min(1).max(100).default(1).describe(`Page number, ${PAGE} orders per page, newest first.`),
});

const ListPurchaseOrdersOutput = z.object({
  orders: z.array(z.object({ po_no: z.string(), supplier: z.string(), status: z.enum(PO_STATUSES), created_at: z.string(), total: z.number() })),
  page: z.number(),
  more: z.boolean(),
});

export function registerListPurchaseOrders(server: McpServer): void {
  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List the user's company's purchase orders, newest first, optionally by status (draft, approved, sent, received, " +
        "cancelled). Use it to FIND an order ('which orders are still drafts?', 'our order to Indus'); then show the one the " +
        "user means with get_purchase_order, which opens its card.",
      inputSchema: ListPurchaseOrdersInput,
      outputSchema: ListPurchaseOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ status, page }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("list_purchase_orders", "It only reads, so it is safe to try again.", async () => {
        const rows = await forTenant(caller, (db) => listPurchaseOrders(db, caller.orgId, { status, limit: PAGE + 1, offset: (page - 1) * PAGE }));
        const more = rows.length > PAGE;
        const orders = rows.slice(0, PAGE);
        const lines = orders.map((o) => `- ${o.po_no} ${o.supplier}: ${o.status}, total ${o.total}`);
        return {
          content: [{ type: "text" as const, text: orders.length ? `Purchase orders, page ${page}:\n${lines.join("\n")}${more ? "\nMore on the next page." : ""}` : "No purchase orders match." }],
          structuredContent: { orders, page, more },
        };
      });
    },
  );
}
