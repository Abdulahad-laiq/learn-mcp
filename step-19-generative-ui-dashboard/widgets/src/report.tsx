import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Header } from "./lib/Header";
import { StatusView } from "./lib/StatusView";
import { asRecord, formatCount, toState, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// Step 14: the TaskStatus screen, shown with get_report_status. It draws the
// report row's progress while the Workflow builds, then the finished summary
// once the report is ready. "Check progress" asks the HOST to call
// get_report_status again, as the signed-in user, so the server re-checks the
// token and the company on every refresh; the widget itself never calls /mcp
// and never holds a token (book lesson 20.4).
//
// Step 19: the library's report screen also shows get_import_status (an
// import running on the queue), because both are background work the user
// waits on. The shape of the result says which one it is.
//
// A Tasks client follows a task with tasks/get, which is protocol work a
// widget can't do. This screen reads the same report row through a tool, so
// it works in every client, with or without the Tasks extension.

interface Period {
  from: string;
  to: string;
}

interface Summary {
  orders: number;
  units: number;
  revenue: string;
  best_month: { month: string; revenue: string } | null;
  top_products: { name: string; units: number; revenue: string }[];
  top_customers: { name: string; orders: number; revenue: string }[];
}

interface Report {
  report_id: string;
  period: Period;
  started_by_you: boolean;
  status: string;
  current_step: string;
  pages_read: number;
  run_status: string;
  error: string | null;
  summary: Summary | null;
}

interface Import {
  import_id: string;
  state: string;
  finished: boolean;
  started_at: string;
  rows_total: number;
  rows_imported: number;
  rows_failed: number;
  rows_waiting: number;
  orders_created: number;
  refused_reason: string | null;
  failures: { row: number; order_ref: string; reason: string }[];
  more_failures: number;
}

type Background = { kind: "reports"; reports: Report[] } | { kind: "imports"; imports: Import[] };

/** Which tool refreshes each kind of background work. */
const REFRESH = { reports: "get_report_status", imports: "get_import_status" } as const;

/** get_report_status' or get_import_status' structured content, or null for another shape. */
function readReports(structured: unknown): Background | null {
  const data = asRecord(structured);
  if (data && Array.isArray(data.imports)) {
    const imports = data.imports.map(readImport);
    return imports.every((i) => i !== null) ? { kind: "imports", imports: imports as Import[] } : null;
  }
  if (!data || !Array.isArray(data.reports)) return null;
  const reports = data.reports.map(readReport);
  return reports.every((report) => report !== null) ? { kind: "reports", reports: reports as Report[] } : null;
}

function readImport(value: unknown): Import | null {
  const i = asRecord(value);
  if (!i || typeof i.import_id !== "string" || typeof i.state !== "string" || typeof i.rows_total !== "number" || !Array.isArray(i.failures)) return null;
  return i as unknown as Import;
}

/** One report the widget can draw, or null for a shape it doesn't know. */
function readReport(value: unknown): Report | null {
  const report = asRecord(value);
  const period = asRecord(report?.period);
  if (
    !report ||
    !period ||
    typeof report.report_id !== "string" ||
    typeof report.status !== "string" ||
    typeof report.current_step !== "string" ||
    typeof report.pages_read !== "number" ||
    typeof report.run_status !== "string" ||
    typeof period.from !== "string" ||
    typeof period.to !== "string"
  ) {
    return null;
  }
  const summary = readSummary(report.summary);
  if (summary === undefined) return null;
  return {
    report_id: report.report_id,
    period: { from: period.from, to: period.to },
    started_by_you: report.started_by_you === true,
    status: report.status,
    current_step: report.current_step,
    pages_read: report.pages_read,
    run_status: report.run_status,
    error: typeof report.error === "string" ? report.error : null,
    summary,
  };
}

/** A finished report's summary; null while there isn't one, undefined for a bad shape. */
function readSummary(value: unknown): Summary | null | undefined {
  if (value === null) return null;
  const summary = asRecord(value);
  if (
    !summary ||
    typeof summary.orders !== "number" ||
    typeof summary.units !== "number" ||
    typeof summary.revenue !== "string" ||
    !Array.isArray(summary.top_products) ||
    !Array.isArray(summary.top_customers)
  ) {
    return undefined;
  }
  return summary as unknown as Summary;
}

type Tone = "run" | "ok" | "warn" | "bad";

/** The status as the user sees it: a short label and the colour it is drawn in. */
const STATUSES: Record<string, { label: string; tone: Tone }> = {
  queued: { label: "Starting", tone: "run" },
  building: { label: "Building", tone: "run" },
  awaiting_confirmation: { label: "Waiting for confirmation", tone: "warn" },
  ready: { label: "Ready for approval", tone: "ok" },
  published: { label: "Published", tone: "ok" },
  rejected: { label: "Rejected", tone: "bad" },
  expired: { label: "Expired", tone: "warn" },
  refused: { label: "Refused", tone: "bad" },
  failed: { label: "Failed", tone: "bad" },
  cancelled: { label: "Cancelled", tone: "bad" },
};

/** The statuses where the Workflow still has work to do. */
const RUNNING = new Set(["queued", "building", "awaiting_confirmation"]);

function statusOf(status: string): { label: string; tone: Tone } {
  return STATUSES[status] ?? { label: status.replace(/_/g, " "), tone: "run" };
}

/** "2025" for a whole year, else "2025-07 to 2026-12" (the same words as the server). */
function periodLabel(period: Period): string {
  const year = period.from.slice(0, 4);
  return period.from === `${year}-01` && period.to === `${year}-12` ? year : `${period.from} to ${period.to}`;
}

function TaskStatus() {
  const { app, state, setState, input, connectError } = useToolWidget("TaskStatus", readReports);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  if (connectError) return <p className="notice error">This screen couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Loading the report..." />;
  const work = state.data;

  async function refresh() {
    if (!app) return;
    setChecking(true);
    setCheckError(null);
    try {
      // The same arguments the model used, so a report_id stays on its report
      // and a list of recent reports stays a list.
      const result = await app.callServerTool({ name: REFRESH[work.kind], arguments: input });
      const next = toState(result, readReports);
      if (next.status === "ready") setState(next);
      else setCheckError(next.status === "error" ? next.message : "The status couldn't be loaded.");
    } catch (error) {
      setCheckError(error instanceof Error ? error.message : "The report status couldn't be loaded. Try again.");
    } finally {
      setChecking(false);
    }
  }

  return (
    <main>
      <Header
        title={work.kind === "reports" ? "Report status" : "Import status"}
        action={
          <button type="button" onClick={refresh} disabled={checking || !app}>
            {checking ? "Checking..." : "Check progress"}
          </button>
        }
      />
      {checkError && (
        <p className="notice error pre-line" role="alert">
          {checkError}
        </p>
      )}
      {work.kind === "imports" ? (
        work.imports.length === 0 ? (
          <p className="notice info">You haven't started any imports yet.</p>
        ) : (
          work.imports.map((i) => <ImportCard key={i.import_id} item={i} />)
        )
      ) : work.reports.length === 0 ? (
        <p className="notice info">No sales reports have been started yet.</p>
      ) : (
        work.reports.map((report) => <ReportCard key={report.report_id} report={report} />)
      )}
    </main>
  );
}

/** One import: how far it got, and the failed rows to fix and import again. */
function ImportCard({ item }: { item: Import }) {
  const tone: Tone = item.state === "refused" ? "bad" : item.finished ? (item.rows_failed ? "warn" : "ok") : "run";
  const label = item.state === "refused" ? "Stopped" : item.finished ? "Finished" : item.state === "queued" ? "Queued" : "Importing";
  return (
    <section className="report" aria-label={`Import started ${item.started_at}`}>
      <div className="row spread">
        <h2>Import of {formatCount(item.rows_total)} rows</h2>
        <span className={`chip ${tone}`}>{label}</span>
      </div>
      <div className="tiles" role="list">
        <Tile label="Imported" value={formatCount(item.rows_imported)} />
        <Tile label="Failed" value={formatCount(item.rows_failed)} />
        <Tile label="Waiting" value={formatCount(item.rows_waiting)} />
        <Tile label="Orders created" value={formatCount(item.orders_created)} />
      </div>
      {!item.finished && item.state !== "refused" && (
        <div className="progress" role="progressbar" aria-label="The import is running">
          <span />
        </div>
      )}
      {item.refused_reason && (
        <p className="notice error pre-line" role="alert">
          {item.refused_reason}
        </p>
      )}
      {item.failures.length > 0 && (
        <table>
          <caption>Rows to fix and import again{item.more_failures ? ` (first ${item.failures.length})` : ""}</caption>
          <thead>
            <tr>
              <th scope="col" className="num">Line</th>
              <th scope="col">Order</th>
              <th scope="col">Reason</th>
            </tr>
          </thead>
          <tbody>
            {/* Values from the imported file: plain {text}, never HTML (book lesson 20.7). */}
            {item.failures.map((f) => (
              <tr key={f.row}>
                <th scope="row" className="num">{f.row}</th>
                <td>{f.order_ref}</td>
                <td>{f.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function ReportCard({ report }: { report: Report }) {
  const status = statusOf(report.status);
  const note = statusNote(report);
  const noticeClass = status.tone === "bad" ? "error" : status.tone === "ok" ? "success" : "info";

  return (
    <section className="report" aria-label={`Sales report for ${periodLabel(report.period)}`}>
      <div className="row spread">
        <h2>{periodLabel(report.period)}</h2>
        <span className={`chip ${status.tone}`}>{status.label}</span>
      </div>

      {RUNNING.has(report.status) && (
        <div aria-live="polite">
          <p className="muted small">{progressText(report)}</p>
          {report.status !== "awaiting_confirmation" && (
            <div className="progress" role="progressbar" aria-label="The report is being built">
              <span />
            </div>
          )}
        </div>
      )}

      {report.summary && <SummaryView summary={report.summary} />}

      {note && (
        <p className={`notice ${noticeClass} pre-line`} role={status.tone === "bad" ? "alert" : undefined}>
          {note}
        </p>
      )}
    </section>
  );
}

/** What the report is doing while it runs, from the row the Workflow updates. */
function progressText(report: Report): string {
  if (report.status === "awaiting_confirmation") return "Waiting for the user who started it to confirm this long report.";
  if (report.status === "queued") return "Queued. The Workflow is about to start.";
  const pages = report.pages_read === 1 ? "1 page" : `${formatCount(report.pages_read)} pages`;
  // Name the real Workflow stage, so progress moves through stages rather
  // than sitting still until the report is done (a bar alone can't say much).
  const stage = report.current_step === "reading_orders" ? "Reading orders" : stepLabel(report.current_step);
  return `${stage}: ${pages} read so far.`;
}

/** "waiting_for_approval" as "Waiting for approval"; a stage the widget doesn't know keeps its words. */
function stepLabel(step: string): string {
  const words = step.replace(/_/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Working";
}

/** The one line a finished (or stopped) report needs under its summary. */
function statusNote(report: Report): string | null {
  switch (report.status) {
    case "ready":
      return "Built. Waiting for an admin to publish it.";
    case "published":
      return "Published. An admin approved this report.";
    case "rejected":
      return "An admin rejected this report.";
    case "expired":
      return "No one approved or rejected it in time.";
    case "refused":
    case "failed":
    case "cancelled":
      return report.error ?? "The report did not finish.";
    default:
      return null;
  }
}

function SummaryView({ summary }: { summary: Summary }) {
  return (
    <>
      <div className="tiles" role="list">
        <Tile label="Orders" value={formatCount(summary.orders)} />
        <Tile label="Units" value={formatCount(summary.units)} />
        <Tile label="Revenue" value={summary.revenue} />
        <Tile label="Best month" value={summary.best_month ? summary.best_month.month : "None"} />
      </div>
      {summary.best_month && (
        <p className="muted small">
          Best month revenue: {summary.best_month.revenue}.
        </p>
      )}
      <div className="report-tables">
        {summary.top_products.length > 0 && (
          <table>
            <caption>Top products</caption>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">Units</th>
                <th scope="col" className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {summary.top_products.map((product) => (
                <tr key={product.name}>
                  <th scope="row">{product.name}</th>
                  <td className="num">{formatCount(product.units)}</td>
                  <td className="num">{product.revenue}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {summary.top_customers.length > 0 && (
          <table>
            <caption>Top customers</caption>
            <thead>
              <tr>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Orders</th>
                <th scope="col" className="num">Revenue</th>
              </tr>
            </thead>
            <tbody>
              {summary.top_customers.map((customer) => (
                <tr key={customer.name}>
                  <th scope="row">{customer.name}</th>
                  <td className="num">{formatCount(customer.orders)}</td>
                  <td className="num">{customer.revenue}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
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

createRoot(document.getElementById("root")!).render(<TaskStatus />);
