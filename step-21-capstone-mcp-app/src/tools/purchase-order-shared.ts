import { z } from "zod";
import type { PurchaseOrder } from "../inventory/queries";
export { PO_STATUSES, PurchaseOrderSchema } from "../widgets/views";

// The purchase-order shape every purchase-order tool returns, and its text summary.

export const PoNumber = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^PO-[0-9]{4,}$/, { error: "a purchase order number looks like PO-1001 (list_purchase_orders gives them)." })
  .describe("The purchase order's number, such as PO-1001.");

export function describeOrder(order: PurchaseOrder): string {
  const lines = order.lines.map((l) => `  - ${l.qty} x ${l.sku} ${l.name} at ${l.unit_cost} = ${l.line_total}`);
  return `${order.po_no} to ${order.supplier} (${order.status}), for ${order.location}, total ${order.total}:\n${lines.join("\n")}`;
}
