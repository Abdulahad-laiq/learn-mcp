import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { PlanView } from "../../src/widgets/views";
import { Header } from "./lib/Header";
import { StatusView } from "./lib/StatusView";
import { asRecord, useToolWidget } from "./lib/use-tool-widget";
import "./lib/styles.css";

// Step 20: the plan widget, shown with get_my_plan. It draws the company's
// plan and a bar per monthly limit, and nothing else. There is NO checkout in
// it, and no card field: payment happens only on Stripe's own page (book
// lesson 20.15). Its one button asks the host to open the billing page in the
// browser (openLink), and only when the server sent a link.

function readPlan(structured: unknown): PlanView | null {
  const view = asRecord(structured);
  return view?.kind === "plan" && Array.isArray(view.usage) ? (view as unknown as PlanView) : null;
}

function PlanWidget() {
  const { app, state, connectError } = useToolWidget("Plan", readPlan);
  const [linkError, setLinkError] = useState<string | null>(null);
  if (connectError) return <p className="notice error">This card couldn't connect to the chat: {connectError.message}</p>;
  if (state.status !== "ready") return <StatusView state={state} waiting="Reading your plan…" />;
  const view = state.data;

  async function openBilling() {
    if (!app || !view.billing_url) return;
    setLinkError(null);
    try {
      const { isError } = await app.openLink({ url: view.billing_url });
      if (isError) setLinkError(`Your app didn't open the link. Open it yourself: ${view.billing_url}`);
    } catch {
      setLinkError(`Your app didn't open the link. Open it yourself: ${view.billing_url}`);
    }
  }

  const status = view.status && view.status !== "active" ? <span className="chip warn small-chip">{view.status}</span> : null;
  return (
    <main>
      <Header
        title={`${view.plan.name} plan`}
        note={`${view.plan.price ? `${view.plan.price}. ` : ""}Counts for ${view.period} start again on ${view.resets_at.slice(0, 10)} (UTC).${view.renews_at ? ` Paid until ${view.renews_at.slice(0, 10)}.` : ""}`}
        action={status}
      />
      <ul className="bars" aria-label="This month's usage">
        {view.usage.map((u) => (
          <li key={u.meter} className="bar-row">
            <span className="bar-label">{u.label}</span>
            <span className="bar-track" role="img" aria-label={`${Math.round(u.share * 100)}% used`}>
              <span className={`bar${u.share >= 0.9 ? " over" : ""}`} style={{ width: `${Math.max(1, u.share * 100)}%` }} />
            </span>
            <span className="num small">
              {u.used.toLocaleString("en-US")} / {u.limit.toLocaleString("en-US")}
            </span>
          </li>
        ))}
      </ul>
      <p className="muted small">Up to {view.max_members} members.</p>
      {view.billing_url && (
        <div className="row">
          {view.can_change_plan ? (
            <button type="button" onClick={openBilling}>
              Open the billing page
            </button>
          ) : (
            <span className="muted small">Only an owner or admin can change the plan.</span>
          )}
        </div>
      )}
      {linkError && <p className="notice error">{linkError}</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<PlanWidget />);
