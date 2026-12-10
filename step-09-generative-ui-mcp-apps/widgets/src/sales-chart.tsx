import { useState } from "react";
import { createRoot } from "react-dom/client";
import { StatusView } from "./shared/StatusView";
import { asRecord, formatCount, formatMoney, toState, useToolWidget } from "./shared/use-tool-widget";
import "./shared/styles.css";

// The sales chart, shown with get_sales_summary: four headline numbers and
// revenue as bars, by month, product or customer. The grouping buttons ask the
// host to call get_sales_summary again (same dates, new grouping), as the
// signed-in user, so the server re-checks the company on every click.
//
// The bars are plain HTML, not a chart library: the widget stays small (it
// ships inside every tool result's resource), and every bar carries its value
// as text, so the chart doesn't rely on length or colour alone.

type GroupBy = "month" | "product" | "customer";

interface Summary {
  group_by: GroupBy;
  period: { from: string | null; to: string | null };
  totals: { orders: number; revenue: number; average_order_value: number; largest_order: number };
  groups: Record<string, unknown>[];
}

const GROUPINGS: { value: GroupBy; label: string }[] = [
  { value: "month", label: "By month" },
  { value: "product", label: "By product" },
  { value: "customer", label: "By customer" },
];

function readSummary(structured: unknown): Summary | null {
  const s = asRecord(structured);
  if (!s || !asRecord(s.totals) || !Array.isArray(s.groups)) return null;
  if (s.group_by !== "month" && s.group_by !== "product" && s.group_by !== "customer") return null;
  return s as unknown as Summary;
}

function SalesChart() {
  const { app, state, setState, input, connectError } = useToolWidget("SalesChart", readSummary);
  const [switching, setSwitching] = useState<GroupBy | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  if (connectError) return <p className="notice error">This chart couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Adding up sales…" />;
  const summary = state.data;

  async function regroup(groupBy: GroupBy) {
    if (!app || groupBy === summary.group_by) return;
    setSwitching(groupBy);
    setSwitchError(null);
    try {
      const args: Record<string, unknown> = { ...input, group_by: groupBy };
      const result = await app.callServerTool({ name: "get_sales_summary", arguments: args });
      const next = toState(result, readSummary);
      if (next.status === "ready") setState(next);
      else setSwitchError(next.status === "error" ? next.message : "That view couldn't be loaded.");
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : "That view couldn't be loaded. Try again.");
    } finally {
      setSwitching(null);
    }
  }

  const { totals, period, group_by: groupBy } = summary;
  const bars = summary.groups.map((row) => ({ label: String(row[groupBy] ?? "—"), revenue: Number(row.revenue ?? 0) }));
  const max = Math.max(1, ...bars.map((b) => b.revenue));
  const periodText = period.from || period.to ? `${period.from ?? "first sale"} to ${period.to ?? "latest sale"}` : "All sales";

  return (
    <main>
      <div className="row spread">
        <h1>Sales summary</h1>
        <span className="muted small">{periodText}</span>
      </div>

      <div className="tiles" role="list">
        <Tile label="Orders" value={formatCount(totals.orders)} />
        <Tile label="Revenue" value={formatMoney(totals.revenue)} />
        <Tile label="Average order" value={formatMoney(totals.average_order_value)} />
        <Tile label="Largest order" value={formatMoney(totals.largest_order)} />
      </div>

      <div className="row" role="group" aria-label="Group revenue">
        {GROUPINGS.map((g) => (
          <button key={g.value} type="button" aria-pressed={g.value === groupBy} disabled={switching !== null} onClick={() => regroup(g.value)}>
            {switching === g.value ? "Loading…" : g.label}
          </button>
        ))}
      </div>

      {switchError && (
        <p className="notice error pre-line" role="alert">
          {switchError}
        </p>
      )}

      {bars.length === 0 ? (
        <p className="notice info">No sales in this period.</p>
      ) : (
        <figure className="chart">
          <figcaption className="muted small">
            Revenue {groupBy === "month" ? "by month, in date order" : `by ${groupBy}, biggest first`}
          </figcaption>
          <ol className="bars">
            {bars.map((bar) => (
              <li key={bar.label} className="bar-row">
                <span className="bar-label" title={bar.label}>
                  {bar.label}
                </span>
                <span className="bar-track" aria-hidden="true">
                  <span className="bar" style={{ width: `${(100 * bar.revenue) / max}%` }} />
                </span>
                <span className="num">{formatMoney(bar.revenue)}</span>
              </li>
            ))}
          </ol>
        </figure>
      )}
    </main>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="tile" role="listitem">
      <div className="muted small">{label}</div>
      <div className="tile-value">{value}</div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
