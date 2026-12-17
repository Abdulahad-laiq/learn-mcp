import { createRoot } from "react-dom/client";
import { DataTable } from "./lib/DataTable";
import { formatValue } from "./lib/format";
import { Header } from "./lib/Header";
import { StatusView } from "./lib/StatusView";
import { runCall, useBusy, useViewWidget } from "./lib/use-view";
import "./lib/styles.css";

// The table: any rows the tool sends, with the columns it names. "Load more"
// runs the next-page call the server put in the view, through the host, as
// the signed-in user (book lesson 20.4). The widget never holds a token and
// never calls /mcp itself.

function TableWidget() {
  const { app, state, setState, connectError } = useViewWidget("Table", "table");
  const { busy, setBusy, error, setError } = useBusy();
  if (connectError) return <p className="notice error">This table couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Loading…" />;
  const view = state.data;
  // readView filled the rows in (from `rows` or the field `rowsFrom` names).
  const rows = view.rows ?? [];

  async function loadMore() {
    if (!app || !view.more) return;
    setBusy("more");
    setError(null);
    const next = await runCall(app, view.more, "table");
    if (next.status === "ready") setState({ status: "ready", data: { ...next.data, rows: [...rows, ...(next.data.rows ?? [])] } });
    else setError(next.status === "error" ? next.message : "The next page couldn't be loaded.");
    setBusy(null);
  }

  return (
    <main>
      <Header title={view.title} period={view.period} note={view.note} />
      <p className="muted small" aria-live="polite">
        {formatValue(rows.length, "count")} shown{view.more ? ", more available" : ""}
      </p>
      {rows.length === 0 ? <p className="notice info">Nothing matches. Ask with fewer or wider filters.</p> : <DataTable view={{ ...view, rows }} />}
      {error && (
        <p className="notice error pre-line" role="alert">
          {error}
        </p>
      )}
      {view.more && (
        <p>
          <button type="button" onClick={loadMore} disabled={busy !== null}>
            {busy ? "Loading…" : "Load more"}
          </button>
        </p>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<TableWidget />);
