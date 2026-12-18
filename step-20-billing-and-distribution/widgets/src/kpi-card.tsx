import { createRoot } from "react-dom/client";
import { Header } from "./lib/Header";
import { KpiTiles } from "./lib/KpiTiles";
import { StatusView } from "./lib/StatusView";
import { useViewWidget } from "./lib/use-view";
import "./lib/styles.css";

// The KPI card: one to four headline numbers with their change against the
// previous period. It has no buttons: a "how did we do?" answer is read, not
// explored. For more, the model shows the chart or the table next to it.

function KpiCard() {
  const { state, connectError } = useViewWidget("KpiCard", "kpi");
  if (connectError) return <p className="notice error">This card couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Working out the numbers…" />;
  const view = state.data;
  return (
    <main>
      <Header title={view.title} period={view.period} note={view.note} />
      <KpiTiles items={view.items} currency={view.currency} />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<KpiCard />);
