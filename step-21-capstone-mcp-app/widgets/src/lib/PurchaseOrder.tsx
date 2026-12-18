import type { PurchaseOrderView } from "../../../src/widgets/views";
import { formatValue } from "./format";
import { asRecord } from "./use-tool-widget";

/** A purchase order from a tool's structured content, or null when it isn't one. */
export function readPurchaseOrder(structured: unknown): PurchaseOrderView | null {
  const c = asRecord(structured);
  return c && typeof c.po_no === "string" && Array.isArray(c.lines) ? (c as unknown as PurchaseOrderView) : null;
}

const STATUS_CHIP: Record<PurchaseOrderView["status"], string> = {
  draft: "warn",
  approved: "ok",
  sent: "run",
  received: "ok",
  cancelled: "bad",
};

/** The status in words, on a chip. */
export function PoStatus({ status }: { status: PurchaseOrderView["status"] }) {
  return <span className={`chip ${STATUS_CHIP[status]}`}>{status[0]!.toUpperCase() + status.slice(1)}</span>;
}

/** The order's lines and total: used by the purchase order card and the reorder form's result. */
export function PoLines({ order, currency = null }: { order: PurchaseOrderView; currency?: string | null }) {
  return (
    <div className="scroll-x">
      <table>
        <caption className="sr-only">Lines of {order.po_no}</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">Qty</th>
            <th scope="col" className="num">Unit cost</th>
            <th scope="col" className="num">Line total</th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((l) => (
            <tr key={l.sku}>
              <th scope="row">
                {l.name}
                <div className="muted small">{l.sku}</div>
              </th>
              <td className="num">{formatValue(l.qty, "count")}</td>
              <td className="num">{formatValue(l.unit_cost, "money", currency)}</td>
              <td className="num">{formatValue(l.line_total, "money", currency)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={3} className="num">
              Total
            </th>
            <td className="num strong">{formatValue(order.total, "money", currency)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
