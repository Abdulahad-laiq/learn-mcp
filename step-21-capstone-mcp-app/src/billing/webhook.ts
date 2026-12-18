import { env } from "cloudflare:workers";
import { safeErrorSummary } from "../safe-error";
import { planForLookupKey } from "./plans";
import { forgetCachedPlan } from "./meter";
import { applyPlanChange, billingOrgFor, type PlanChange } from "./store";
import type { StripeSubscription } from "./stripe";

// Step 20: POST /stripe/webhook, where Stripe tells this server that a
// payment went through or a subscription changed.
//
// Anyone on the internet can POST to this URL, so nothing in the body is
// believed until Stripe's signature checks out, and even then the company is
// never read from the event: it comes from OUR record of the Checkout session
// (or the subscription that session created), through the narrow lookup.
//
// STRIPE_WEBHOOK_SECRET (whsec_...) is read only in this file. Stripe shows it
// when you add the endpoint; you set it yourself:
//   npx cf workers secrets update STRIPE_WEBHOOK_SECRET

/** How old a signed delivery may be. Stripe's own libraries use 5 minutes. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** The events this server acts on. Everything else is acknowledged and ignored. */
const HANDLED = new Set(["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"]);

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  const secret = (env as unknown as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET;
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) {
    console.error(JSON.stringify({ event: "stripe_webhook", outcome: "not_configured" }));
    return new Response("Webhook not configured", { status: 500 });
  }

  // The signature covers the exact bytes Stripe sent, so read the raw text
  // before parsing anything.
  const body = await request.text();
  if (!(await verifyStripeSignature(body, request.headers.get("stripe-signature"), secret))) {
    console.warn(JSON.stringify({ event: "stripe_webhook", outcome: "bad_signature" }));
    return new Response("Invalid signature", { status: 400 });
  }

  const event = JSON.parse(body) as StripeEvent;
  if (!HANDLED.has(event.type)) return ok(event, "ignored_type");

  const change = toPlanChange(event);
  if (!change) return ok(event, "not_a_subscription");

  // THE NARROW LOOKUP: which company owns this session or subscription,
  // according to our own records. Not metadata, not client_reference_id.
  let orgId: string | null;
  try {
    orgId =
      change.kind === "checkout_completed"
        ? await billingOrgFor("checkout_session", change.sessionId)
        : await billingOrgFor("subscription", change.subscriptionId);
  } catch (error) {
    // Database down: ask Stripe to try again later (it retries for days).
    console.error("Stripe webhook lookup failed:", safeErrorSummary(error));
    return new Response("Try again", { status: 503 });
  }
  // A session we never created (another app on the same Stripe account, or a
  // forged one that somehow passed the signature): nothing to change.
  if (!orgId) return ok(event, "unknown_session");

  try {
    const outcome = await applyPlanChange(orgId, { id: event.id, type: event.type, created: new Date(event.created * 1000) }, change);
    // Step 20, prompt 4: the company's usage counter keeps a short copy of
    // the plan; clear it so the very next tool call sees the new plan.
    if (outcome === "applied") await forgetCachedPlan(orgId);
    return ok(event, outcome, orgId);
  } catch (error) {
    console.error("Stripe webhook failed:", safeErrorSummary(error));
    return new Response("Try again", { status: 500 });
  }
}

/** 200 tells Stripe "received, don't send it again". One log line, no customer details. */
function ok(event: StripeEvent, outcome: string, orgId?: string): Response {
  console.log(JSON.stringify({ event: "stripe_webhook", org_id: orgId ?? null, stripe_event: event.id, type: event.type, outcome }));
  return Response.json({ received: true });
}

/** The parts of a Stripe event this server reads. */
export interface StripeEvent {
  id: string;
  type: string;
  /** Unix seconds. */
  created: number;
  data: { object: Record<string, unknown> };
}

/** Turns a signed event into a PlanChange, or null if it isn't about one of our subscriptions. */
export function toPlanChange(event: StripeEvent): PlanChange | null {
  const object = event.data.object;
  if (event.type === "checkout.session.completed") {
    // Only subscriptions; and only once the money is in (a delayed payment
    // method completes later, with its own event).
    if (object.mode !== "subscription" || object.payment_status !== "paid") return null;
    return {
      kind: "checkout_completed",
      sessionId: String(object.id),
      customerId: idOf(object.customer),
      subscriptionId: idOf(object.subscription),
    };
  }
  const subscription = object as unknown as StripeSubscription;
  const item = subscription.items?.data?.[0];
  const periodEnd = item?.current_period_end ?? subscription.current_period_end;
  return {
    kind: "subscription_changed",
    subscriptionId: subscription.id,
    customerId: idOf(subscription.customer),
    planId: planForLookupKey(item?.price?.lookup_key),
    // A deleted subscription is canceled, whatever its last status said.
    status: event.type === "customer.subscription.deleted" ? "canceled" : subscription.status,
    currentPeriodEnd: typeof periodEnd === "number" ? new Date(periodEnd * 1000) : null,
  };
}

/** Stripe sends either an ID or an expanded object with an id. */
function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string") return (value as { id: string }).id;
  return null;
}

/**
 * Checks a Stripe-Signature header (https://docs.stripe.com/webhooks#verify-manually):
 *   t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" under the endpoint's secret>[,v1=...]
 * True only if one v1 value matches (compared in constant time) and t is
 * within the tolerance, so an old delivery can't be replayed.
 */
export async function verifyStripeSignature(body: string, header: string | null, secret: string, now: number = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.trim().split("="));
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${timestamp}.${body}`);
  return signatures.some((s) => timingSafeEqual(s, expected));
}

/** Hex HMAC-SHA256. Exported for the tests, which sign events the way Stripe does. */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
