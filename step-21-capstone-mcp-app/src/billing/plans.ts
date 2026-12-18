import { z } from "zod";

// Step 20: the three plans (BILLING.md). Neon's plans table (migration 0018)
// holds the same numbers; test/billing.test.ts checks the two agree, so a
// price changed in one place and not the other fails the build.

export const PLAN_IDS = ["free", "team", "business"] as const;
export const PlanId = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof PlanId>;

/** The plans someone can buy (free is what a company has without paying). */
export const PAID_PLAN_IDS = ["team", "business"] as const satisfies readonly PlanId[];
export const PaidPlanId = z.enum(PAID_PLAN_IDS);
export type PaidPlanId = z.infer<typeof PaidPlanId>;

export interface Plan {
  id: PlanId;
  name: string;
  /** US cents a month. */
  priceCents: number;
  monthlyToolCalls: number;
  /** Draft purchase orders created a month (step 21). */
  monthlyPurchaseOrders: number;
  /** Searches by meaning a month: each is a Workers AI embedding (step 21). */
  monthlySearches: number;
  maxMembers: number;
  /** The Stripe price's lookup key (scripts/stripe-setup.ts); null for free. */
  stripeLookupKey: string | null;
}

export const PLANS: Readonly<Record<PlanId, Plan>> = Object.freeze({
  free: { id: "free", name: "Free", priceCents: 0, monthlyToolCalls: 500, monthlyPurchaseOrders: 20, monthlySearches: 200, maxMembers: 3, stripeLookupKey: null },
  team: { id: "team", name: "Team", priceCents: 2900, monthlyToolCalls: 5000, monthlyPurchaseOrders: 200, monthlySearches: 3000, maxMembers: 10, stripeLookupKey: "stockroom_team_monthly" },
  business: { id: "business", name: "Business", priceCents: 9900, monthlyToolCalls: 25000, monthlyPurchaseOrders: 2000, monthlySearches: 20000, maxMembers: 50, stripeLookupKey: "stockroom_business_monthly" },
});

/** The plan whose Stripe lookup key this is, or null for a price that isn't ours. */
export function planForLookupKey(lookupKey: string | null | undefined): PaidPlanId | null {
  if (!lookupKey) return null;
  return PAID_PLAN_IDS.find((id) => PLANS[id].stripeLookupKey === lookupKey) ?? null;
}

/**
 * The Stripe subscription statuses that still give a company its paid plan.
 * past_due keeps the plan while Stripe retries the card (a few days); anything
 * else (canceled, unpaid, incomplete, incomplete_expired, paused) falls back
 * to free.
 */
const PAID_STATUSES = new Set(["active", "trialing", "past_due"]);

/** The plan a company actually gets: its stored plan while the subscription is in good standing, otherwise free. */
export function effectivePlan(stored: { planId: PlanId; status: string } | null): Plan {
  if (!stored || stored.planId === "free" || !PAID_STATUSES.has(stored.status)) return PLANS.free;
  return PLANS[stored.planId];
}

/** "$29/month", or "Free". */
export function priceLabel(plan: Plan): string {
  return plan.priceCents === 0 ? "Free" : `$${(plan.priceCents / 100).toFixed(plan.priceCents % 100 ? 2 : 0)}/month`;
}
