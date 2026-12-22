import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { changePurchaseOrderStatus } from "../inventory/queries";
import { ConfirmationTokenField, confirmFirst } from "../security/confirm";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { describeOrder, PoNumber, PurchaseOrderSchema } from "./purchase-order-shared";
import { logInventoryEvent } from "../observability/events";
import { checkWriteLimit } from "./rate-limit";

const CancelPurchaseOrderInput = z.object({
  po_no: PoNumber,
  confirmation_token: ConfirmationTokenField,
});

export function registerCancelPurchaseOrder(server: McpServer): void {
  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancel a draft or approved purchase order of the user's company. It can't be undone: a cancelled order can't be " +
        "approved again (make a new one instead). Managers only. The user is asked to confirm by typing the order number.",
      inputSchema: CancelPurchaseOrderInput,
      outputSchema: PurchaseOrderSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { po_no } = args;
      const caller = getTenant(ctx);
      if (!isAdmin(caller)) return forbidden("cancel_purchase_order", caller.role, "managers (company admins and owners)");
      // Step 16: the person confirms by typing the order number (src/security/confirm.ts).
      const confirm = await confirmFirst(ctx, {
        tool: "cancel_purchase_order",
        args,
        summary: `Cancel purchase order ${po_no}. This can't be undone: a cancelled order can't be approved again.`,
        word: po_no,
      });
      if (confirm) return confirm;
      const limited = await checkWriteLimit(caller, "cancel_purchase_order");
      if (limited) return limited;
      return withStorageErrors("cancel_purchase_order", "Check get_purchase_order before retrying.", async () => {
        const result = await forTenant(caller, (db) => changePurchaseOrderStatus(db, caller.orgId, po_no, "cancelled", caller.userId));
        if (result.status === "not_found") return toolError(`No purchase order ${po_no} found in your company. Use list_purchase_orders to find it.`);
        logInventoryEvent(caller, { event: "purchase_order", action: "cancelled", outcome: result.status, po_no });
        if (result.status === "wrong_status") return toolError(`${po_no} is ${result.current}, so it can't be cancelled here. Nothing changed.`);
        return { content: [{ type: "text" as const, text: `${result.status === "already" ? "Already cancelled; nothing changed." : "Cancelled."} ${describeOrder(result.order)}` }], structuredContent: result.order };
      });
    },
  );
}
