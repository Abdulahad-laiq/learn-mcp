import { useState } from "react";
import { createRoot } from "react-dom/client";
import { StatusView } from "./shared/StatusView";
import { asRecord, formatCount, formatMoney, textOf, toState, useToolWidget } from "./shared/use-tool-widget";
import "./shared/styles.css";

// The orders table, shown with list_orders. The first page arrives with the
// tool result; "Load more" asks the HOST to call list_orders again with the
// next cursor. The call goes to our /mcp as the signed-in user, so the server
// checks the token and the company exactly as it does for the model (book
// lesson 20.4). The widget never holds a token and never calls /mcp itself.

interface Order {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}

interface OrdersPage {
  orders: Order[];
  nextCursor: string | null;
}

/** list_orders' structured content, or null if it isn't that shape. */
function readOrders(structured: unknown): OrdersPage | null {
  const page = asRecord(structured);
  if (!page || !Array.isArray(page.orders)) return null;
  const nextCursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
  return { orders: page.orders as Order[], nextCursor };
}

function OrdersTable() {
  const { app, state, setState, input, connectError } = useToolWidget("OrdersTable", readOrders);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  if (connectError) return <p className="notice error">This table couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Loading orders…" />;
  const { orders, nextCursor } = state.data;

  async function loadMore() {
    if (!app || !nextCursor) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      // The same filters the model chose, plus the cursor for the next page.
      const result = await app.callServerTool({ name: "list_orders", arguments: { ...input, cursor: nextCursor } });
      const next = toState(result, readOrders);
      if (next.status === "ready") {
        setState({ status: "ready", data: { orders: [...orders, ...next.data.orders], nextCursor: next.data.nextCursor } });
      } else {
        setMoreError(next.status === "error" ? next.message : textOf(result));
      }
    } catch (error) {
      setMoreError(error instanceof Error ? error.message : "The next page couldn't be loaded. Try again.");
    } finally {
      setLoadingMore(false);
    }
  }

  const filters = describeFilters(input);

  return (
    <main>
      <div className="row spread">
        <h1>Orders</h1>
        <span className="muted small" aria-live="polite">
          {formatCount(orders.length)} shown{nextCursor ? ", more available" : ""}
        </span>
      </div>
      {filters && <p className="muted small">{filters}</p>}

      {orders.length === 0 ? (
        <p className="notice info">No orders match. Ask for fewer or wider filters.</p>
      ) : (
        <div className="scroll-x">
          <table>
            <caption className="sr-only">Orders, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.order_no}>
                  {/* Plain {text} everywhere: React renders data as text, never as HTML. */}
                  <th scope="row">{order.order_no}</th>
                  <td>{order.order_date}</td>
                  <td>{order.customer}</td>
                  <td>{order.city}</td>
                  <td className="num">{formatCount(order.lines)}</td>
                  <td className="num">{formatCount(order.units)}</td>
                  <td className="num">{formatMoney(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {moreError && (
        <p className="notice error pre-line" role="alert">
          {moreError}
        </p>
      )}
      {nextCursor && (
        <p>
          <button type="button" onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more orders"}
          </button>
        </p>
      )}
    </main>
  );
}

/** "Filtered: from 2026-01-01, customer 'madina'" from the tool's arguments. */
function describeFilters(input: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof input.from === "string") parts.push(`from ${input.from}`);
  if (typeof input.to === "string") parts.push(`to ${input.to}`);
  if (typeof input.customer === "string") parts.push(`customer "${input.customer}"`);
  if (typeof input.product === "string") parts.push(`product "${input.product}"`);
  return parts.length ? `Filtered: ${parts.join(", ")}` : "";
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
