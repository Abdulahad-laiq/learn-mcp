import type { TenantContext } from "../tenant/context";
import { currentTraceId } from "./trace";

// Instruction 7: one structured line per business event that changes stock or
// money, beside the audit line every tool call already writes. The audit line
// says a tool ran; this line says what it did to the business, so "who
// received stock at the Main stockroom on Monday?" or "how many orders were
// approved this week?" is one log search.
//
// Only IDs and fixed labels, like every other line (OBSERVABILITY.md): never a
// product name, a supplier name, a note, a cost or a quantity a person typed.

type InventoryEvent =
  | { event: "stock_movement"; reason: "received" | "sold" | "returned" | "adjusted"; outcome: "recorded" | "already_recorded" | "not_enough_stock" }
  | { event: "purchase_order"; action: "created" | "approved" | "cancelled"; outcome: "changed" | "already" | "wrong_status"; po_no: string };

export function logInventoryEvent(caller: Pick<TenantContext, "orgId" | "userId" | "requestId">, details: InventoryEvent): void {
  console.log(
    JSON.stringify({
      ...details,
      at: new Date().toISOString(),
      org_id: caller.orgId,
      user_id: caller.userId,
      request_id: caller.requestId,
      trace_id: currentTraceId(),
    }),
  );
}
