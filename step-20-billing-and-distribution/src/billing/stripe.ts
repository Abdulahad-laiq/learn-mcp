import { env } from "cloudflare:workers";
import { PLANS, type PaidPlanId } from "./plans";

// Step 20: the few Stripe API calls this server makes, with plain fetch()
// rather than Stripe's SDK: two requests, one less dependency, and every
// line readable. Stripe's API takes form-encoded bodies and answers JSON
// (https://docs.stripe.com/api).
//
// STRIPE_SECRET_KEY is read only in this file (and only a TEST key, sk_test_...,
// is ever used in this bootcamp). You set it on Cloudflare yourself:
//   npx cf workers secrets update STRIPE_SECRET_KEY

const STRIPE_API = "https://api.stripe.com/v1";

/** A Stripe call that failed: the status and Stripe's own error code, never the key or the body we sent. */
export class StripeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Stripe answered ${status} (${code})`);
    this.name = "StripeError";
  }
}

function secretKey(): string {
  const key = (env as unknown as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY;
  if (typeof key !== "string" || !key.startsWith("sk_")) throw new StripeError(500, "missing_secret_key");
  // A live key would charge real cards; this bootcamp runs in test mode only.
  if (!key.startsWith("sk_test_")) throw new StripeError(500, "live_key_refused");
  return key;
}

async function stripe<T>(method: "GET" | "POST", path: string, params: URLSearchParams, idempotencyKey?: string): Promise<T> {
  const url = method === "GET" ? `${STRIPE_API}${path}?${params}` : `${STRIPE_API}${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${secretKey()}`,
      ...(method === "POST" && { "content-type": "application/x-www-form-urlencoded" }),
      // A retried POST with the same key creates nothing twice (Stripe's idempotency).
      ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
    },
    ...(method === "POST" && { body: params }),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: { code?: string; type?: string } };
  if (!response.ok) throw new StripeError(response.status, data.error?.code ?? data.error?.type ?? "unknown");
  return data;
}

/** The ID of the Stripe price for a plan, found by its lookup key (scripts/stripe-setup.ts made it). */
export async function priceIdFor(planId: PaidPlanId): Promise<string> {
  const params = new URLSearchParams({ "lookup_keys[]": PLANS[planId].stripeLookupKey ?? "", active: "true", limit: "1" });
  const { data } = await stripe<{ data: { id: string }[] }>("GET", "/prices", params);
  const id = data[0]?.id;
  if (!id) throw new StripeError(500, "price_not_found");
  return id;
}

export interface NewCheckout {
  planId: PaidPlanId;
  /** Shown on Stripe's page and its receipt; never used to find the company later. */
  orgId: string;
  /** Prefilled on Stripe's page. Null when the chat started the checkout: Stripe then asks for it. */
  email: string | null;
  /** The company's Stripe customer, if it has paid before, so its cards and invoices stay together. */
  customerId: string | null;
  successUrl: string;
  cancelUrl: string;
  /** One per click, so a double-submitted form opens the same session. */
  idempotencyKey: string;
}

/**
 * Creates a Stripe Checkout session for a monthly subscription and returns
 * its ID and the URL of Stripe's own payment page. Card details are typed
 * there, on Stripe's site, never in the chat or on our pages.
 */
export async function createCheckoutSession(checkout: NewCheckout): Promise<{ id: string; url: string }> {
  const params = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": await priceIdFor(checkout.planId),
    "line_items[0][quantity]": "1",
    success_url: checkout.successUrl,
    cancel_url: checkout.cancelUrl,
    // For the people reading Stripe's dashboard. The webhook ignores both
    // and finds the company from our own checkout_sessions row instead.
    client_reference_id: checkout.orgId,
    "metadata[plan]": checkout.planId,
  });
  if (checkout.customerId) params.set("customer", checkout.customerId);
  else if (checkout.email) params.set("customer_email", checkout.email);
  const session = await stripe<{ id: string; url: string | null }>("POST", "/checkout/sessions", params, checkout.idempotencyKey);
  if (!session.url) throw new StripeError(500, "no_checkout_url");
  return { id: session.id, url: session.url };
}

/** The parts of a Stripe subscription object (inside customer.subscription.* events) this server reads. */
export interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  items: { data: { price: { lookup_key: string | null }; current_period_end?: number }[] };
  current_period_end?: number;
}
