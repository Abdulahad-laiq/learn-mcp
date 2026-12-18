import { env } from "cloudflare:workers";
import type { PaidPlanId } from "./plans";
import { BILLING_PATHS } from "./paths";
import { currentPlan, recordCheckoutSession } from "./store";
import { createCheckoutSession } from "./stripe";

// Step 20: opening a Stripe Checkout session for a company, the same way from
// the billing page (POST /billing/checkout) and from the chat (upgrade_plan).
// Both callers have already checked, on this request, that the person is an
// owner or admin of the company. The session is recorded against the company
// BEFORE anyone can pay, so the webhook always finds it in our own records.

export interface CheckoutFor {
  orgId: string;
  userId: string;
  planId: PaidPlanId;
  email: string | null;
  /** One per attempt (a form's hidden field, a confirmation's nonce), so a retry opens the same session. */
  attempt: string;
}

export type OpenCheckout = { ok: true; id: string; url: string } | { ok: false; reason: "already_paid"; planName: string };

/**
 * A new subscription is sold only to a company on Free. A company that
 * already pays would end up with two subscriptions (and two charges), so it
 * changes plan by cancelling first (or, later, through Stripe's billing portal).
 */
export async function openCheckout(checkout: CheckoutFor): Promise<OpenCheckout> {
  const { plan, row } = await currentPlan(checkout.orgId);
  if (plan.id !== "free") return { ok: false, reason: "already_paid", planName: plan.name };
  const base = new URL(env.BETTER_AUTH_URL);
  const session = await createCheckoutSession({
    planId: checkout.planId,
    orgId: checkout.orgId,
    email: checkout.email,
    customerId: row?.stripeCustomerId ?? null,
    successUrl: new URL(`${BILLING_PATHS.done}?session_id={CHECKOUT_SESSION_ID}`, base).toString(),
    cancelUrl: new URL(`${BILLING_PATHS.page}?org=${encodeURIComponent(checkout.orgId)}`, base).toString(),
    idempotencyKey: `checkout:${checkout.orgId}:${checkout.attempt}`,
  });
  await recordCheckoutSession(checkout.orgId, session.id, checkout.planId, checkout.userId);
  return { ok: true, ...session };
}
