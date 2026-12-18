import { createRoot } from "react-dom/client";
import type { StockRow } from "../../src/widgets/views";
import { formatValue } from "./lib/format";
import { Header } from "./lib/Header";
import { StatusView } from "./lib/StatusView";
import { StockStatus } from "./lib/StockStatus";
import { askChat, asRecord, callTool, useBusy, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// The stock table, shown with get_stock_levels (all stock, paged) and
// list_low_stock (only what is low). It only reads. "Load more" runs the next
// page through the host; "Reorder these" asks the chat to open the reorder
// form, so the model, not this widget, decides what comes next.

interface StockData {
  rows: (StockRow & { suggested_qty?: number })[];
  page: number | null; // null for list_low_stock, which has no pages
  more: boolean;
}

function readStock(structured: unknown): StockData | null {
  const c = asRecord(structured);
  if (Array.isArray(c?.rows)) return { rows: c.rows as StockRow[], page: typeof c.page === "number" ? c.page : 1, more: c.more === true };
  if (Array.isArray(c?.items)) return { rows: c.items as StockRow[], page: null, more: false };
  return null;
}

function StockTable() {
  const { app, state, setState, input, connectError } = useToolWidget("StockTable", readStock);
  const { busy, setBusy, error, setError } = useBusy();
  if (connectError) return <p className="notice error">This table couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Counting the stock…" />;
  const { rows, page, more } = state.data;
  const lowOnly = page === null || input.low_only === true;
  const low = rows.filter((r) => r.low);

  async function loadMore() {
    if (!app || page === null) return;
    setBusy("more");
    setError(null);
    const next = await callTool(app, "get_stock_levels", { ...input, page: page + 1 }, readStock);
    if (next.status === "ready") setState({ status: "ready", data: { ...next.data, rows: [...rows, ...next.data.rows] } });
    else setError(next.status === "error" ? next.message : "The next page couldn't be loaded.");
    setBusy(null);
  }

  async function reorder() {
    if (!app) return;
    setBusy("reorder");
    setError(null);
    if (!(await askChat(app, "Open the reorder form for our low-stock items."))) setError("The chat didn't take the message. Ask for the reorder form in the chat.");
    setBusy(null);
  }

  return (
    <main>
      <Header
        title={lowOnly ? "Low stock" : "Stock levels"}
        note={typeof input.location === "string" ? `At ${input.location}` : "All locations"}
        action={
          low.length > 0 && (
            <button type="button" className="primary" onClick={reorder} disabled={busy !== null}>
              {busy === "reorder" ? "Asking…" : `Reorder ${low.length} low item${low.length === 1 ? "" : "s"}`}
            </button>
          )
        }
      />
      <p className="muted small" aria-live="polite">
        {formatValue(rows.length, "count")} shown · {formatValue(low.length, "count")} low{more ? " · more available" : ""}
      </p>
      {rows.length === 0 ? (
        <p className="notice info">{lowOnly ? "Nothing is at or below its reorder point." : "No stock matches."}</p>
      ) : (
        <div className="scroll-x">
          <table>
            <caption className="sr-only">{lowOnly ? "Low stock" : "Stock levels"}</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col">Location</th>
                <th scope="col" className="num">On hand</th>
                <th scope="col" className="num">Reorder at</th>
                <th scope="col">Status</th>
                <th scope="col">Supplier</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                // Every value is plain {text}: React renders data as text,
                // never as HTML, so a product called <script> shows as characters.
                <tr key={`${r.sku}@${r.location}`} className={r.low ? "low" : undefined}>
                  <th scope="row">
                    {r.name}
                    <div className="muted small">{r.sku}</div>
                  </th>
                  <td>{r.location}</td>
                  <td className="num">
                    {formatValue(r.on_hand, "count")} <span className="muted small">{r.unit}</span>
                  </td>
                  <td className="num">{formatValue(r.reorder_point, "count")}</td>
                  <td>
                    <StockStatus onHand={r.on_hand} low={r.low} />
                  </td>
                  <td>{r.supplier ?? <span className="muted">none set</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && (
        <p className="notice error pre-line" role="alert">
          {error}
        </p>
      )}
      {more && (
        <p>
          <button type="button" onClick={loadMore} disabled={busy !== null}>
            {busy === "more" ? "Loading…" : "Load more"}
          </button>
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
