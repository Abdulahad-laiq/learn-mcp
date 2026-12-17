import { createRoot } from "react-dom/client";
import { Chart } from "./lib/Chart";
import { Header } from "./lib/Header";
import { KpiTiles } from "./lib/KpiTiles";
import { StatusView } from "./lib/StatusView";
import { runCall, useBusy, useViewWidget } from "./lib/use-view";
import { ViewOptions } from "./lib/ViewOptions";
import "./lib/styles.css";

// The chart: optional headline tiles, buttons to switch the view, then a
// line (over time) or bars (a ranking). A button runs the call the SERVER put
// in the view, through the host, as the signed-in user, so the server checks
// the company again on every click (book lesson 20.4).

function ChartWidget() {
  const { app, state, setState, connectError } = useViewWidget("Chart", "chart");
  const { busy, setBusy, error, setError } = useBusy();
  if (connectError) return <p className="notice error">This chart couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Adding up sales…" />;
  const view = state.data;
  const empty = view.series.every((s) => s.points.length === 0);

  async function pick(option: (typeof view.options)[number]) {
    if (!app || option.selected) return;
    setBusy(option.label);
    setError(null);
    const next = await runCall(app, option, "chart");
    if (next.status === "ready") setState(next);
    else setError(next.status === "error" ? next.message : "That view couldn't be loaded.");
    setBusy(null);
  }

  return (
    <main>
      <Header title={view.title} period={view.period} note={view.note} />
      {view.headline.length > 0 && <KpiTiles items={view.headline} currency={view.currency} />}
      <ViewOptions options={view.options} busy={busy} onPick={pick} />
      {error && (
        <p className="notice error pre-line" role="alert">
          {error}
        </p>
      )}
      {empty ? <p className="notice info">No sales in this period.</p> : <Chart view={view} />}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<ChartWidget />);
