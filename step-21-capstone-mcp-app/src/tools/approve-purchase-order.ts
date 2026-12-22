import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { changePurchaseOrderStatus } from "../inventory/queries";
import { getTenant, isAdmin } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { describeOrder, PoNumber, PurchaseOrderSchema } from "./purchase-order-shared";
import { logInventoryEvent } from "../observability/events";
import { checkWriteLimit } from "./rate-limit";

export function registerApprovePurchaseOrder(server: McpServer): void {
  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approve a DRAFT purchase order of the user's company, so it can go to the supplier. Managers only (company " +
        "admins and owners); a staff member gets a permission error. Show the order (get_purchase_order) and get the " +
        "manager's go-ahead before calling. Approving an order that is already approved changes nothing." +
        shows("poCard"),
      inputSchema: z.object({ po_no: PoNumber }),
      outputSchema: PurchaseOrderSchema,
      _meta: widgetMeta("poCard"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ po_no }, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "approve_purchase_order");
      if (limited) return limited;
      // The role is read from the membership table on THIS request (step 7), so a
      // manager demoted a minute ago can no longer approve.
      if (!isAdmin(caller)) return forbidden("approve_purchase_order", caller.role, "managers (company admins and owners)");
      return withStorageErrors("approve_purchase_order", "It is safe to retry: approving twice changes nothing.", async () => {
        const result = await forTenant(caller, (db) => changePurchaseOrderStatus(db, caller.orgId, po_no, "approved", caller.userId));
        if (result.status === "not_found") return toolError(`No purchase order ${po_no} found in your company. Use list_purchase_orders to find it.`);
        logInventoryEvent(caller, { event: "purchase_order", action: "approved", outcome: result.status, po_no });
        if (result.status === "wrong_status") return toolError(`${po_no} is ${result.current}, so it can't be approved: only a draft can. Nothing changed.`);
        return { content: [{ type: "text" as const, text: `${result.status === "already" ? "Already approved; nothing changed." : "Approved."} ${describeOrder(result.order)}` }], structuredContent: result.order };
      });
    },
  );
}
