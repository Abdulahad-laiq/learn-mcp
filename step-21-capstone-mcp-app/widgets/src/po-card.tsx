import { createRoot } from "react-dom/client";
import { Header } from "./lib/Header";
import { PoLines, PoStatus, readPurchaseOrder } from "./lib/PurchaseOrder";
import { StatusView } from "./lib/StatusView";
import { askChat, callTool, useBusy, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// The purchase order card, shown with get_purchase_order, create_purchase_order
// and approve_purchase_order. While the order is a draft it offers Approve,
// which asks the host to call approve_purchase_order as the signed-in user.
// The SERVER decides who may approve (managers only, re-read on this call), so
// a staff member who presses it gets the server's 403 message, shown as text.
// Cancelling needs a typed confirmation, so the card hands that to the chat.

function PoCard() {
  const { app, state, setState, connectError } = useToolWidget("PurchaseOrderCard", readPurchaseOrder);
  const { busy, setBusy, error, setError } = useBusy();
  if (connectError) return <p className="notice error">This card couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Opening the purchase order…" />;
  const order = state.data;

  async function approve() {
    if (!app) return;
    setBusy("approve");
    setError(null);
    const next = await callTool(app, "approve_purchase_order", { po_no: order.po_no }, readPurchaseOrder);
    if (next.status === "ready") setState(next);
    else setError(next.status === "error" ? next.message : "The approval didn't finish. Nothing changed.");
    setBusy(null);
  }

  async function cancel() {
    if (!app) return;
    setBusy("cancel");
    setError(null);
    if (!(await askChat(app, `Cancel purchase order ${order.po_no}.`))) setError("The chat didn't take the message. Ask to cancel it in the chat.");
    setBusy(null);
  }

  const open = order.status === "draft" || order.status === "approved";
  return (
    <main>
      <Header title={`Purchase order ${order.po_no}`} action={<PoStatus status={order.status} />} />
      <dl className="facts">
        <dt>Supplier</dt>
        <dd>{order.supplier}</dd>
        <dt>Deliver to</dt>
        <dd>{order.location}</dd>
        <dt>Created</dt>
        <dd>{order.created_at.slice(0, 10)}</dd>
        {order.approved_at && (
          <>
            <dt>Approved</dt>
            <dd>{order.approved_at.slice(0, 10)}</dd>
          </>
        )}
        {order.note && (
          <>
            <dt>Note</dt>
            <dd className="pre-line">{order.note}</dd>
          </>
        )}
      </dl>
      <PoLines order={order} />
      {order.status === "draft" && <p className="muted small">A draft goes nowhere until a manager approves it.</p>}
      {error && (
        <p className="notice error pre-line" role="alert">
          {error}
        </p>
      )}
      {open && (
        <div className="row actions">
          {order.status === "draft" && (
            <button type="button" className="primary" onClick={approve} disabled={busy !== null}>
              {busy === "approve" ? "Approving…" : "Approve"}
            </button>
          )}
          <button type="button" onClick={cancel} disabled={busy !== null}>
            {busy === "cancel" ? "Asking…" : "Cancel order…"}
          </button>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<PoCard />);
