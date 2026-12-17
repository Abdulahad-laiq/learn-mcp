import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./lib/Header";
import { StatusView } from "./lib/StatusView";
import { asRecord, formatMoney, textOf, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// The order form, shown with open_order_form. It arrives with the company's
// customers and products (and any draft the model filled in from the chat).
// "Create order" asks the HOST to call create_order: the same tool the model
// can call, run as the signed-in user, so the server validates the input,
// re-checks the company and prices each line from the catalog. Nothing the
// form shows (a price, a total) is trusted by the server.

interface Catalog {
  customers: { name: string; city: string }[];
  products: { name: string; category: string; list_price: number }[];
  draft: { customer: string | null; items: { product: string; quantity: number }[] };
  truncated: boolean;
}

interface Line {
  /** A stable key for React, so removing a row doesn't confuse the others. */
  key: number;
  product: string;
  quantity: number;
}

interface Created {
  order_no: string;
  order_date: string;
  customer: string;
  total: number;
}

function readCatalog(structured: unknown): Catalog | null {
  const c = asRecord(structured);
  if (!c || !Array.isArray(c.customers) || !Array.isArray(c.products)) return null;
  const draft = asRecord(c.draft);
  return {
    customers: c.customers as Catalog["customers"],
    products: c.products as Catalog["products"],
    draft: {
      customer: typeof draft?.customer === "string" ? draft.customer : null,
      items: Array.isArray(draft?.items) ? (draft.items as Catalog["draft"]["items"]) : [],
    },
    truncated: c.truncated === true,
  };
}

let nextKey = 1;
const newLine = (product = "", quantity = 1): Line => ({ key: nextKey++, product, quantity });

function OrderForm() {
  const { app, state, connectError } = useToolWidget("OrderForm", readCatalog);
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([newLine()]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const catalog = state.status === "ready" ? state.data : null;

  // Start from the model's draft once it arrives (the user can change all of it).
  useEffect(() => {
    if (!catalog) return;
    if (catalog.draft.customer) setCustomer(matchName(catalog.customers, catalog.draft.customer));
    if (catalog.draft.items.length) {
      setLines(catalog.draft.items.map((item) => newLine(matchName(catalog.products, item.product), item.quantity)));
    }
  }, [catalog]);

  const prices = useMemo(() => new Map(catalog?.products.map((p) => [p.name, p.list_price]) ?? []), [catalog]);

  if (connectError) return <p className="notice error">This form couldn't connect to the chat: {connectError.message}</p>;
  if (!catalog) return <StatusView state={state} waiting="Opening the order form…" />;

  if (created) {
    return (
      <main>
        <h1>Order created</h1>
        <p className="notice success" role="status">
          Order <strong>{created.order_no}</strong> for {created.customer} on {created.order_date}, total {formatMoney(created.total)}.
        </p>
        <button
          type="button"
          onClick={() => {
            setCreated(null);
            setCustomer("");
            setLines([newLine()]);
          }}
        >
          Create another order
        </button>
      </main>
    );
  }

  const filled = lines.filter((line) => line.product);
  const estimate = filled.reduce((sum, line) => sum + (prices.get(line.product) ?? 0) * line.quantity, 0);
  const duplicate = new Set(filled.map((l) => l.product)).size !== filled.length;
  const canSubmit = Boolean(customer) && filled.length > 0 && !duplicate && filled.every((l) => l.quantity >= 1) && !submitting;

  function update(key: number, change: Partial<Line>) {
    setLines((current) => current.map((line) => (line.key === key ? { ...line, ...change } : line)));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!app || !canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: { customer, items: filled.map(({ product, quantity }) => ({ product, quantity })) },
      });
      const order = asRecord(result.structuredContent);
      if (result.isError || !order || typeof order.order_no !== "string") {
        // The server's own message: it lists every problem and how to fix it.
        setError(textOf(result) || "The order was not created.");
        return;
      }
      const done = order as unknown as Created;
      setCreated(done);
      // Tell the model quietly, so a follow-up question ("what did I just
      // order?") has the answer, without posting a message for the user.
      // Not every host supports it, and the order exists either way.
      await app
        .updateModelContext({
          content: [{ type: "text", text: `The user created order ${done.order_no} for ${done.customer} with the order form, total ${formatMoney(done.total)}.` }],
        })
        .catch(() => undefined);
    } catch (err) {
      // The call itself failed (the connection dropped). The order may or may
      // not exist, so don't invite a blind retry that could make two.
      setError(
        `${err instanceof Error ? err.message : "The request failed."} The order may or may not have been saved: ask to list today's orders before trying again.`,
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main>
      <Header title="New order" note="Check the customer, products and quantities, then create the order. Prices come from the catalog when it is saved." />
      {catalog.truncated && <p className="notice info small">Only the first part of a long list is shown. Ask for the order in the chat if a name is missing.</p>}

      <form className="form-grid" onSubmit={submit}>
        <div className="field">
          <label htmlFor="customer">Customer</label>
          <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)} required>
            <option value="">Choose a customer…</option>
            {catalog.customers.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </div>

        <fieldset>
          <legend className="legend">Products</legend>
          {lines.map((line, index) => (
            <div className="item-row" key={line.key}>
              <div className="field">
                <label htmlFor={`product-${line.key}`}>Product {index + 1}</label>
                <select id={`product-${line.key}`} value={line.product} onChange={(e) => update(line.key, { product: e.target.value })}>
                  <option value="">Choose a product…</option>
                  {catalog.products.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name} ({formatMoney(p.list_price)})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor={`qty-${line.key}`}>Quantity</label>
                <input
                  id={`qty-${line.key}`}
                  type="number"
                  min={1}
                  max={10000}
                  step={1}
                  value={line.quantity}
                  onChange={(e) => update(line.key, { quantity: Math.max(1, Math.min(10000, Math.trunc(Number(e.target.value) || 1))) })}
                />
              </div>
              <button
                type="button"
                aria-label={`Remove product ${index + 1}`}
                disabled={lines.length === 1}
                onClick={() => setLines((current) => current.filter((l) => l.key !== line.key))}
              >
                Remove
              </button>
            </div>
          ))}
          <p>
            <button type="button" onClick={() => setLines((current) => [...current, newLine()])} disabled={lines.length >= 50}>
              Add a product
            </button>
          </p>
          {duplicate && (
            <p className="notice error small" role="alert">
              A product is listed twice. Use one row per product and add the quantities together.
            </p>
          )}
        </fieldset>

        <div className="row spread">
          <span aria-live="polite">
            Estimated total: <strong className="num">{formatMoney(estimate)}</strong>
          </span>
          <button type="submit" className="primary" disabled={!canSubmit}>
            {submitting ? "Creating…" : "Create order"}
          </button>
        </div>

        {error && (
          <p className="notice error pre-line" role="alert">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}

/** The list's own spelling of a name the model typed with other capitals, or "" (nothing chosen) if it isn't in the list. */
function matchName(list: { name: string }[], wanted: string): string {
  return list.find((item) => item.name.toLowerCase() === wanted.trim().toLowerCase())?.name ?? "";
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
