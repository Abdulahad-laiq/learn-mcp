import type { Client } from "pg";
import { billingOrgFor, forBilling } from "../db";
import { effectivePlan, type PaidPlanId, type Plan, type PlanId } from "./plans";

// Step 20: reading and writing a company's billing rows (migration 0018).
// Everything here runs inside forBilling(), so row-level security limits each
// statement to the one company set for its transaction.

export interface CompanyPlanRow {
  planId: PlanId;
  status: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: string | null;
  lastEventAt: string;
}

/** The company's stored billing row, or null if it never paid (it is on free). */
export async function storedPlan(orgId: string): Promise<CompanyPlanRow | null> {
  return forBilling(orgId, (db) => readRow(db, orgId));
}

/** The plan the company gets right now (free unless a subscription is in good standing). */
export async function currentPlan(orgId: string): Promise<{ plan: Plan; row: CompanyPlanRow | null }> {
  const row = await storedPlan(orgId);
  return { plan: effectivePlan(row), row };
}

async function readRow(db: Client, orgId: string): Promise<CompanyPlanRow | null> {
  const { rows } = await db.query(
    `SELECT plan_id, status, stripe_customer_id, stripe_subscription_id, current_period_end, last_event_at
       FROM company_plans WHERE org_id = $1`,
    [orgId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    planId: r.plan_id,
    status: r.status,
    stripeCustomerId: r.stripe_customer_id,
    stripeSubscriptionId: r.stripe_subscription_id,
    currentPeriodEnd: r.current_period_end ? new Date(r.current_period_end).toISOString() : null,
    lastEventAt: new Date(r.last_event_at).toISOString(),
  };
}

/** Records which company (and which verified owner or admin) started a Checkout session. */
export async function recordCheckoutSession(orgId: string, sessionId: string, planId: PaidPlanId, createdBy: string): Promise<void> {
  await forBilling(orgId, (db) =>
    db.query("INSERT INTO checkout_sessions (session_id, org_id, plan_id, created_by) VALUES ($1, $2, $3, $4)", [sessionId, orgId, planId, createdBy]),
  );
}

/** The narrow lookups (migration 0018), re-exported for the webhook. */
export { billingOrgFor };

/** What a Stripe event asks to change, already checked and mapped to our own words. */
export type PlanChange =
  | {
      kind: "checkout_completed";
      sessionId: string;
      customerId: string | null;
      subscriptionId: string | null;
    }
  | {
      kind: "subscription_changed";
      subscriptionId: string;
      customerId: string | null;
      /** From the price's lookup key; null if the price isn't one of ours. */
      planId: PaidPlanId | null;
      status: string;
      currentPeriodEnd: Date | null;
    };

export type ApplyOutcome = "applied" | "duplicate" | "ignored_older" | "unknown_session" | "unknown_price";

/**
 * Applies one Stripe event to one company, exactly once, in one transaction:
 *
 *   1. Record the event ID. If it is already there, this delivery is a repeat:
 *      stop (the first delivery did, or is doing, the work).
 *   2. Read the company's row. If this event was created BEFORE the last
 *      change we applied, it arrived late: ignore it, so an old "active"
 *      can't undo a newer "canceled".
 *   3. Change the plan.
 *
 * The event ID and the plan change commit together, so a crash between them
 * can't leave "processed" without the change (Stripe then retries, and the
 * retry does it). The company comes from the caller, who found it through the
 * narrow lookup, never from the event's metadata.
 */
export async function applyPlanChange(
  orgId: string,
  event: { id: string; type: string; created: Date },
  change: PlanChange,
): Promise<ApplyOutcome> {
  return forBilling(orgId, async (db) => {
    const fresh = await db.query("INSERT INTO stripe_events (event_id, type, outcome) VALUES ($1, $2, 'applied') ON CONFLICT (event_id) DO NOTHING RETURNING event_id", [
      event.id,
      event.type,
    ]);
    if (fresh.rowCount === 0) return "duplicate";
    const outcome = await change_(db, orgId, event, change);
    if (outcome !== "applied") await db.query("UPDATE stripe_events SET outcome = $2 WHERE event_id = $1", [event.id, outcome]);
    return outcome;
  });
}

async function change_(db: Client, orgId: string, event: { created: Date }, change: PlanChange): Promise<ApplyOutcome> {
  // FOR UPDATE: two events for the same company take turns here, so the
  // order check below can't be raced.
  const { rows } = await db.query("SELECT last_event_at FROM company_plans WHERE org_id = $1 FOR UPDATE", [orgId]);
  const last = rows[0]?.last_event_at ? new Date(rows[0].last_event_at) : null;
  if (last && event.created < last) return "ignored_older";

  if (change.kind === "checkout_completed") {
    // The plan the owner or admin chose on OUR page, from OUR record.
    const session = await db.query("SELECT plan_id FROM checkout_sessions WHERE session_id = $1 AND org_id = $2", [change.sessionId, orgId]);
    const planId = session.rows[0]?.plan_id as PaidPlanId | undefined;
    if (!planId) return "unknown_session";
    await db.query("UPDATE checkout_sessions SET completed_at = now() WHERE session_id = $1", [change.sessionId]);
    await upsert(db, orgId, { planId, status: "active", customerId: change.customerId, subscriptionId: change.subscriptionId, periodEnd: null }, event.created);
    return "applied";
  }

  // A subscription update or deletion. Canceled (or any bad standing) falls
  // back to free; a price that isn't ours changes nothing.
  if (!change.planId) return "unknown_price";
  await upsert(
    db,
    orgId,
    { planId: change.planId, status: change.status, customerId: change.customerId, subscriptionId: change.subscriptionId, periodEnd: change.currentPeriodEnd },
    event.created,
  );
  return "applied";
}

async function upsert(
  db: Client,
  orgId: string,
  next: { planId: PaidPlanId; status: string; customerId: string | null; subscriptionId: string | null; periodEnd: Date | null },
  eventAt: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO company_plans (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, current_period_end, last_event_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id) DO UPDATE SET
       plan_id = EXCLUDED.plan_id,
       status = EXCLUDED.status,
       stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, company_plans.stripe_customer_id),
       stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, company_plans.stripe_subscription_id),
       current_period_end = COALESCE(EXCLUDED.current_period_end, company_plans.current_period_end),
       last_event_at = EXCLUDED.last_event_at,
       updated_at = now()`,
    [orgId, next.planId, next.status, next.customerId, next.subscriptionId, next.periodEnd, eventAt],
  );
}
