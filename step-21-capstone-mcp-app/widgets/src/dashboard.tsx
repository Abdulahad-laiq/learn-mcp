import { createRoot } from "react-dom/client";
import type { InventoryDashboard, KpiItem } from "../../src/widgets/views";
import { formatValue } from "./lib/format";
import { Header } from "./lib/Header";
import { KpiTiles } from "./lib/KpiTiles";
import { StatusView } from "./lib/StatusView";
import { StockStatus } from "./lib/StockStatus";
import { askChat, asRecord, useBusy, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// The inventory dashboard, shown with get_inventory_kpis: the headline numbers
// and the five items running lowest. Its buttons ask the chat for the next
// screen (the stock table, the reorder form), so the model stays in charge.

function readDashboard(structured: unknown): InventoryDashboard | null {
  const c = asRecord(structured);
  return c && typeof c.stock_value === "number" && Array.isArray(c.running_low) ? (c as unknown as InventoryDashboard) : null;
}

function Dashboard() {
  const { app, state, connectError } = useToolWidget("InventoryDashboard", readDashboard);
  const { busy, setBusy, error, setError } = useBusy();
  if (connectError) return <p className="notice error">This dashboard couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Adding up the stockroom…" />;
  const d = state.data;

  const tiles: KpiItem[] = [
    { label: "Stock value", value: d.stock_value, format: "money", change: null },
    { label: "Low stock", value: d.low_stock, format: "count", change: null },
    { label: "Out of stock", value: d.out_of_stock, format: "count", change: null },
    { label: "Open purchase orders", value: d.open_purchase_orders, format: "count", change: null },
  ];

  async function ask(key: string, text: string) {
    if (!app) return;
    setBusy(key);
    setError(null);
    if (!(await askChat(app, text))) setError("The chat didn't take the message. Ask for it in the chat.");
    setBusy(null);
  }

  return (
    <main>
      <Header
        title="Stockroom overview"
        note={`${formatValue(d.products, "count")} products · open orders worth ${formatValue(d.open_purchase_value, "money", d.currency)}`}
      />
      <KpiTiles items={tiles} currency={d.currency} />
      <h2 className="section">Running lowest</h2>
      {d.running_low.length === 0 ? (
        <p className="notice success">Nothing is at or below its reorder point.</p>
      ) : (
        <ul className="low-list">
          {d.running_low.map((r) => (
            <li key={`${r.sku}@${r.location}`} className="row spread">
              <span>
                {r.name} <span className="muted small">· {r.location}</span>
              </span>
              <span className="row">
                <span className="num">
                  {formatValue(r.on_hand, "count")} / {formatValue(r.reorder_point, "count")} {r.unit}
                </span>
                <StockStatus onHand={r.on_hand} low={r.low} />
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      <div className="row actions">
        {d.low_stock > 0 && (
          <button type="button" className="primary" onClick={() => ask("reorder", "Open the reorder form for our low-stock items.")} disabled={busy !== null}>
            {busy === "reorder" ? "Asking…" : "Reorder low items"}
          </button>
        )}
        <button type="button" onClick={() => ask("stock", "Show me all our stock levels.")} disabled={busy !== null}>
          {busy === "stock" ? "Asking…" : "See all stock"}
        </button>
        {d.open_purchase_orders > 0 && (
          <button type="button" onClick={() => ask("orders", "List our open purchase orders.")} disabled={busy !== null}>
            {busy === "orders" ? "Asking…" : "Open orders"}
          </button>
        )}
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
