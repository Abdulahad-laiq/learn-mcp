import { DurableObject } from "cloudflare:workers";
import { PLANS, PlanId, type Plan } from "../billing/plans";

// Step 20: each company's monthly usage, counted in ONE Durable Object per
// company, named org:<orgId> by the tenant helper (src/state/index.ts).
//
// Why a Durable Object and not KV or Neon: every call to the server checks
// and adds to this count, from any copy of the Worker anywhere. KV can be a
// minute stale, so twenty calls at once could all read "499 of 500" and all
// go ahead. A Durable Object runs one call at a time, and each method below
// reads and writes without awaiting in between, so the twenty calls queue up
// and exactly the ones that fit are let through (book lesson 17.9).
//
// It also keeps a short-lived copy of the company's plan, so most tool calls
// need one round trip here and no Neon query. Neon stays the source of truth:
// the copy expires after PLAN_CACHE_MS, and the Stripe webhook clears it the
// moment a plan changes, so an upgrade shows on the next call. (A KV copy
// could keep serving the old plan for up to a minute after the webhook.)
//
// What it holds is counts and a plan ID, never business records.

/** The three things a plan limits each month. */
export const METERS = ["calls", "purchase_orders", "searches"] as const;
export type Meter = (typeof METERS)[number];

/** How long the copy of the plan is trusted before Neon is asked again. */
export const PLAN_CACHE_MS = 5 * 60 * 1000;

export interface Usage {
  /** The month these counts are for, "YYYY-MM" in UTC. Counts start again at 0 on the 1st. */
  period: string;
  calls: number;
  purchase_orders: number;
  searches: number;
}

interface CachedPlan {
  planId: PlanId;
  cachedAt: number;
}

export type Reservation =
  | { ok: true; planId: PlanId; period: string; used: number; limit: number }
  /** No fresh copy of the plan here: read it from Neon and call reserve again with it. */
  | { ok: false; reason: "need_plan" }
  | { ok: false; reason: "limit"; planId: PlanId; period: string; used: number; limit: number; resetsAt: string };

export interface UsageStatus {
  usage: Usage;
  resetsAt: string;
  /** The cached plan, or null when there is no fresh copy (the caller asks Neon). */
  planId: PlanId | null;
}

/** "YYYY-MM" of a moment, in UTC. */
export function periodOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** When a period's counts start again: 00:00 UTC on the 1st of the next month. */
export function resetOf(period: string): string {
  const [year, month] = period.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 1)).toISOString();
}

/** A plan's monthly limit for one meter. */
export function limitOf(plan: Plan, meter: Meter): number {
  if (meter === "calls") return plan.monthlyToolCalls;
  if (meter === "purchase_orders") return plan.monthlyPurchaseOrders;
  return plan.monthlySearches;
}

const USAGE = "usage";
const PLAN = "plan";

export class CompanyUsage extends DurableObject<Env> {
  /**
   * Adds `amount` to a meter if the company's plan allows it this month, in
   * one atomic step. Pass the plan read from Neon when the last answer was
   * need_plan; it is cached here for PLAN_CACHE_MS.
   */
  reserve(meter: Meter, amount: number, plan?: PlanId): Reservation {
    if (!METERS.includes(meter) || !Number.isInteger(amount) || amount < 1) throw new Error("reserve needs a known meter and a whole amount of at least 1");
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    let planId: PlanId;
    if (plan !== undefined) {
      planId = PlanId.parse(plan);
      kv.put(PLAN, { planId, cachedAt: now } satisfies CachedPlan);
    } else {
      const cached = this.freshPlan(now);
      if (!cached) return { ok: false, reason: "need_plan" };
      planId = cached;
    }
    const usage = this.current(now);
    const limit = limitOf(PLANS[planId], meter);
    if (usage[meter] + amount > limit) {
      return { ok: false, reason: "limit", planId, period: usage.period, used: usage[meter], limit, resetsAt: resetOf(usage.period) };
    }
    usage[meter] += amount;
    kv.put(USAGE, usage);
    return { ok: true, planId, period: usage.period, used: usage[meter], limit };
  }

  /**
   * Gives back a reservation whose work didn't happen (the tool threw, or only
   * asked for a confirmation). Only within the same month: last month's
   * counts are already gone.
   */
  refund(meter: Meter, amount: number, period: string): void {
    if (!METERS.includes(meter) || !Number.isInteger(amount) || amount < 1) return;
    const usage = this.current(Date.now());
    if (usage.period !== period) return;
    usage[meter] = Math.max(0, usage[meter] - amount);
    this.ctx.storage.kv.put(USAGE, usage);
  }

  /** This month's counts and the cached plan, for get_my_plan. Counts nothing. */
  status(): UsageStatus {
    const now = Date.now();
    const usage = this.current(now);
    return { usage, resetsAt: resetOf(usage.period), planId: this.freshPlan(now) };
  }

  /** Forgets the cached plan, so the next call reads Neon. The webhook calls this after a plan change. */
  forgetPlan(): void {
    this.ctx.storage.kv.delete(PLAN);
  }

  private freshPlan(now: number): PlanId | null {
    const cached = this.ctx.storage.kv.get<CachedPlan>(PLAN);
    if (!cached || now - cached.cachedAt > PLAN_CACHE_MS) return null;
    const parsed = PlanId.safeParse(cached.planId);
    return parsed.success ? parsed.data : null;
  }

  /** This month's counts: a new month starts from zero. */
  private current(now: number): Usage {
    const period = periodOf(now);
    const stored = this.ctx.storage.kv.get<Usage>(USAGE);
    const empty: Usage = { period, calls: 0, purchase_orders: 0, searches: 0 };
    // A count saved before a meter existed reads as 0 for that meter.
    if (stored && stored.period === period) return { ...empty, calls: stored.calls ?? 0, purchase_orders: stored.purchase_orders ?? 0, searches: stored.searches ?? 0 };
    return empty;
  }
}
