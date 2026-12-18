import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type { PurchaseOrderView, ReorderForm as ReorderFormData } from "../../src/widgets/views";
import { formatValue } from "./lib/format";
import { Header } from "./lib/Header";
import { PoLines, PoStatus, readPurchaseOrder } from "./lib/PurchaseOrder";
import { StatusView } from "./lib/StatusView";
import { asRecord, callTool, useBusy, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// The reorder form, shown with open_reorder_form. It opens on one supplier's
// low items with the suggested quantities; the user ticks what to order and
// changes the numbers. "Create draft" asks the HOST to call
// create_purchase_order, the same tool the model can call, as the signed-in
// user: the server checks the supplier and every SKU again and prices each
// line from the catalog. The estimate shown here is only a guide.

function readForm(structured: unknown): ReorderFormData | null {
  const c = asRecord(structured);
  return c && Array.isArray(c.suppliers) && typeof c.location === "string" ? (c as unknown as ReorderFormData) : null;
}

/** What the user chose for one line. */
interface Choice {
  include: boolean;
  qty: number;
}

const MAX_QTY = 100000;

function ReorderForm() {
  const { app, state, connectError } = useToolWidget("ReorderForm", readForm);
  const { busy, setBusy, error, setError } = useBusy();
  const form = state.status === "ready" ? state.data : null;
  const [supplier, setSupplier] = useState("");
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [note, setNote] = useState("");
  const [created, setCreated] = useState<PurchaseOrderView | null>(null);

  // Start on the supplier the server picked (the one the user named, or the
  // one with the most low items), with every suggested line ticked.
  useEffect(() => {
    if (!form) return;
    const first = form.selected_supplier ?? form.suppliers[0]?.name ?? "";
    setSupplier(first);
    const all: Record<string, Choice> = {};
    for (const s of form.suppliers) for (const l of s.lines) all[l.sku] = { include: true, qty: l.suggested_qty };
    setChoices(all);
  }, [form]);

  const current = form?.suppliers.find((s) => s.name === supplier) ?? null;
  const chosen = useMemo(
    () => (current?.lines ?? []).filter((l) => choices[l.sku]?.include && (choices[l.sku]?.qty ?? 0) >= 1),
    [current, choices],
  );
  const estimate = chosen.reduce((sum, l) => sum + l.unit_cost * (choices[l.sku]?.qty ?? 0), 0);

  if (connectError) return <p className="notice error">This form couldn't connect to the chat: {connectError.message}</p>;
  if (!form) return <StatusView state={state} waiting="Opening the reorder form…" />;

  if (created) {
    return (
      <main>
        <Header title={`Draft ${created.po_no} created`} action={<PoStatus status={created.status} />} />
        <p className="notice success">
          A draft purchase order to {created.supplier} for {created.location}. Nothing has been sent: a manager approves it first. Ask
          in the chat to approve {created.po_no}.
        </p>
        <PoLines order={created} currency={form.currency} />
      </main>
    );
  }

  function setChoice(sku: string, change: Partial<Choice>) {
    setChoices((all) => ({ ...all, [sku]: { include: true, qty: 1, ...all[sku], ...change } }));
  }

  async function submit() {
    if (!app || !current || chosen.length === 0) return;
    setBusy("create");
    setError(null);
    const lines = chosen.map((l) => ({ sku: l.sku, qty: choices[l.sku]!.qty }));
    const next = await callTool(
      app,
      "create_purchase_order",
      { supplier: current.name, location: form!.location, lines, ...(note.trim() ? { note: note.trim() } : {}) },
      readPurchaseOrder,
    );
    if (next.status === "ready") setCreated(next.data);
    // A draft may or may not exist after a network error, so don't invite a blind retry.
    else setError(next.status === "error" ? next.message : "It didn't finish. Check the open orders in the chat before trying again.");
    setBusy(null);
  }

  const belowMinimum = current !== null && chosen.length > 0 && estimate < current.min_order_value;
  return (
    <main>
      <Header title="Reorder stock" note={`Delivering to ${form.location}`} />
      <form
        className="form-grid"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="field">
          <label htmlFor="supplier">Supplier</label>
          <select id="supplier" value={supplier} onChange={(e) => setSupplier(e.target.value)} disabled={busy !== null}>
            {form.suppliers.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name} ({s.lines.length} low)
              </option>
            ))}
          </select>
          {current && (
            <span className="muted small">
              Delivers in about {current.lead_time_days} days · minimum order {formatValue(current.min_order_value, "money", form.currency)}
            </span>
          )}
        </div>

        {current && current.lines.length === 0 ? (
          <p className="notice info">Nothing from {current.name} is low at {form.location}. Pick another supplier, or ask in the chat to order something else.</p>
        ) : (
          <fieldset>
            <legend className="legend">Items to order</legend>
            <div className="scroll-x">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Product</th>
                    <th scope="col" className="num">On hand</th>
                    <th scope="col" className="num">Quantity</th>
                    <th scope="col" className="num">Est. cost</th>
                  </tr>
                </thead>
                <tbody>
                  {current?.lines.map((l) => {
                    const choice = choices[l.sku] ?? { include: false, qty: l.suggested_qty };
                    return (
                      <tr key={l.sku}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Order ${l.name}`}
                            checked={choice.include}
                            onChange={(e) => setChoice(l.sku, { include: e.target.checked })}
                            disabled={busy !== null}
                          />
                        </td>
                        <th scope="row">
                          {l.name}
                          <div className="muted small">
                            {l.sku} · reorder at {formatValue(l.reorder_point, "count")}
                          </div>
                        </th>
                        <td className="num">
                          {formatValue(l.on_hand, "count")} <span className="muted small">{l.unit}</span>
                        </td>
                        <td className="num">
                          <input
                            type="number"
                            className="qty"
                            aria-label={`Quantity of ${l.name}`}
                            min={1}
                            max={MAX_QTY}
                            step={1}
                            value={choice.qty}
                            onChange={(e) => setChoice(l.sku, { qty: Math.max(0, Math.min(MAX_QTY, Math.floor(Number(e.target.value) || 0))) })}
                            disabled={busy !== null || !choice.include}
                          />
                        </td>
                        <td className="num">{choice.include ? formatValue(l.unit_cost * choice.qty, "money", form.currency) : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </fieldset>
        )}

        {form.no_supplier.length > 0 && (
          <p className="muted small">
            {form.no_supplier.length} low product{form.no_supplier.length === 1 ? " has" : "s have"} no supplier set ({form.no_supplier.map((l) => l.name).join(", ")}).
            Set one in the chat to order {form.no_supplier.length === 1 ? "it" : "them"}.
          </p>
        )}

        <div className="field">
          <label htmlFor="note">Note for the order (optional)</label>
          <input id="note" type="text" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} disabled={busy !== null} />
        </div>

        <div className="row spread">
          <span>
            Estimated total <strong>{formatValue(estimate, "money", form.currency)}</strong>
            <span className="muted small"> · final prices come from the catalog</span>
          </span>
          <button type="submit" className="primary" disabled={busy !== null || chosen.length === 0}>
            {busy === "create" ? "Creating…" : `Create draft (${chosen.length} item${chosen.length === 1 ? "" : "s"})`}
          </button>
        </div>
        {belowMinimum && (
          <p className="notice info">
            This is below {current!.name}'s minimum order of {formatValue(current!.min_order_value, "money", form.currency)}. You can still create the draft.
          </p>
        )}
        {error && (
          <p className="notice error pre-line" role="alert">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
