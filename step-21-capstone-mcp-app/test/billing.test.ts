import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PLAN_IDS, PLANS } from "../src/billing/plans";
import { currentPlan, recordCheckoutSession, storedPlan } from "../src/billing/store";
import { hmacHex, verifyStripeSignature } from "../src/billing/webhook";
import { ALL_SCOPES, signUpAndConnect, type TestUser } from "./auth";
import { SLOW } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Step 20, prompt 3: Stripe Checkout and the webhook. These tests never call
// Stripe: webhook events are signed here with the test secret the way Stripe
// signs them, and the one outbound Stripe call (creating a Checkout session)
// goes to a stubbed fetch.

const BASE = "http://localhost";
const WEBHOOK_SECRET = (env as unknown as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET;

function orgIdOf(token: string): string {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

async function addMember(orgId: string, user: TestUser, role: string): Promise<void> {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

const ids = (prefix: string) => `${prefix}_test${crypto.randomUUID().replace(/-/g, "")}`;

/** Posts an event to /stripe/webhook, signed exactly as Stripe signs it (unless `signature` overrides). */
async function deliver(event: Record<string, unknown>, signature?: string): Promise<Response> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const header = signature ?? `t=${t},v1=${await hmacHex(WEBHOOK_SECRET, `${t}.${body}`)}`;
  return exports.default.fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": header, "content-type": "application/json" }, body });
}

function checkoutCompleted(sessionId: string, created: number, extra: Record<string, unknown> = {}) {
  return {
    id: ids("evt"),
    type: "checkout.session.completed",
    created,
    data: { object: { id: sessionId, object: "checkout.session", mode: "subscription", payment_status: "paid", customer: ids("cus"), subscription: ids("sub"), ...extra } },
  };
}

function subscriptionEvent(type: string, subscriptionId: string, status: string, created: number, lookupKey = "stockroom_team_monthly") {
  return {
    id: ids("evt"),
    type,
    created,
    data: { object: { id: subscriptionId, object: "subscription", customer: ids("cus"), status, items: { data: [{ price: { lookup_key: lookupKey }, current_period_end: created + 30 * 86400 }] } } },
  };
}

/** Form POST to /billing/checkout as a signed-in browser on our own site. */
function checkoutPost(user: TestUser, orgId: string, plan: string): Promise<Response> {
  return exports.default.fetch(`${BASE}/billing/checkout`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, cookie: user.cookie },
    body: new URLSearchParams({ org: orgId, plan, attempt: crypto.randomUUID() }),
    redirect: "manual",
  });
}

async function checkoutRows(orgId: string): Promise<number> {
  return withOwnerDb(async (db) => {
    const { rows } = await db.query("SELECT count(*)::int AS n FROM checkout_sessions WHERE org_id = $1", [orgId]);
    return rows[0].n as number;
  });
}

// Olivia owns company A, Bilal owns company B, and Mo is a plain member of A.
let olivia: TestUser;
let bilal: TestUser;
let mo: TestUser;
let A: string;
let B: string;

beforeAll(async () => {
  olivia = await signUpAndConnect("Olivia Owner", ALL_SCOPES, "free");
  bilal = await signUpAndConnect("Bilal Owner", ALL_SCOPES, "free");
  mo = await signUpAndConnect("Mo Member", ALL_SCOPES, "free");
  A = orgIdOf(olivia.token);
  B = orgIdOf(bilal.token);
  await addMember(A, mo, "member");
}, SLOW);

afterEach(() => vi.restoreAllMocks());

describe("the plans", () => {
  it("has the same three plans in the code and in Neon", async () => {
    const rows = await withOwnerDb(async (db) => (await db.query("SELECT * FROM plans ORDER BY price_cents")).rows);
    expect(rows.map((r) => r.plan_id)).toEqual([...PLAN_IDS]);
    for (const r of rows) {
      const p = PLANS[r.plan_id as keyof typeof PLANS];
      expect([r.name, r.price_cents, r.monthly_tool_calls, r.monthly_purchase_orders, r.monthly_searches, r.max_members, r.stripe_lookup_key]).toEqual([
        p.name,
        p.priceCents,
        p.monthlyToolCalls,
        p.monthlyPurchaseOrders,
        p.monthlySearches,
        p.maxMembers,
        p.stripeLookupKey,
      ]);
    }
  });

  it("puts a company that never paid on the free plan", async () => {
    expect((await currentPlan(B)).plan.id).toBe("free");
  });
});

describe("Stripe's signature", () => {
  it("accepts a correctly signed body and refuses a changed, stale or unsigned one", async () => {
    const body = '{"id":"evt_1"}';
    const t = Math.floor(Date.now() / 1000);
    const good = `t=${t},v1=${await hmacHex(WEBHOOK_SECRET, `${t}.${body}`)}`;
    expect(await verifyStripeSignature(body, good, WEBHOOK_SECRET)).toBe(true);
    expect(await verifyStripeSignature('{"id":"evt_2"}', good, WEBHOOK_SECRET)).toBe(false);
    expect(await verifyStripeSignature(body, good, "whsec_someone_elses_secret")).toBe(false);
    // Ten minutes later, the same delivery is a replay.
    expect(await verifyStripeSignature(body, good, WEBHOOK_SECRET, Date.now() + 10 * 60_000)).toBe(false);
    expect(await verifyStripeSignature(body, null, WEBHOOK_SECRET)).toBe(false);
  });

  it("answers 400 to a forged event and changes nothing", async () => {
    const sessionId = ids("cs");
    await recordCheckoutSession(B, sessionId, "business", bilal.userId);
    const forged = await deliver(checkoutCompleted(sessionId, Math.floor(Date.now() / 1000)), "t=1,v1=deadbeef");
    expect(forged.status).toBe(400);
    expect(await storedPlan(B)).toBeNull();
  });
});

describe("Checkout on /billing", () => {
  it("refuses a member who isn't an owner or admin, before anything reaches Stripe", async () => {
    const stripe = vi.spyOn(globalThis, "fetch");
    const response = await checkoutPost(mo, A, "team");
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/Only an owner or admin/);
    expect(stripe).not.toHaveBeenCalled();
    expect(await checkoutRows(A)).toBe(0);
  });

  it("refuses a company the user isn't in", async () => {
    // B may already have a session from another test; this one must add none.
    const before = await checkoutRows(B);
    const response = await checkoutPost(olivia, B, "team");
    expect(response.status).toBe(403);
    expect(await checkoutRows(B)).toBe(before);
  });

  it("refuses a form posted from another site", async () => {
    const response = await exports.default.fetch(`${BASE}/billing/checkout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example", cookie: olivia.cookie },
      body: new URLSearchParams({ org: A, plan: "team", attempt: crypto.randomUUID() }),
      redirect: "manual",
    });
    expect(response.status).toBe(403);
  });

  it("lets the owner start one, records the session against the company, and sends them to Stripe", async () => {
    const sessionId = ids("cs");
    const stripe = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://api.stripe.com/v1/prices")) return Response.json({ data: [{ id: "price_test_team" }] });
      if (url === "https://api.stripe.com/v1/checkout/sessions") return Response.json({ id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}` });
      throw new Error(`unexpected fetch ${url}`);
    });
    const response = await checkoutPost(olivia, A, "team");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`https://checkout.stripe.com/c/pay/${sessionId}`);
    expect(stripe).toHaveBeenCalledTimes(2);
    const row = await withOwnerDb(async (db) => (await db.query("SELECT org_id, plan_id, created_by FROM checkout_sessions WHERE session_id = $1", [sessionId])).rows[0]);
    expect(row).toEqual({ org_id: A, plan_id: "team", created_by: olivia.userId });
  });
});

describe("the webhook", () => {
  it("finds the company from our own record, even when the metadata names another company", async () => {
    const sessionId = ids("cs");
    await recordCheckoutSession(A, sessionId, "team", olivia.userId);
    const event = checkoutCompleted(sessionId, Math.floor(Date.now() / 1000), { client_reference_id: B, metadata: { org_id: B, plan: "business" } });
    expect((await deliver(event)).status).toBe(200);
    // A got the plan its owner chose on our page; B, named in the metadata, got nothing.
    expect((await currentPlan(A)).plan.id).toBe("team");
    expect(await storedPlan(B)).toBeNull();
  });

  it("ignores a completed session it never created", async () => {
    const response = await deliver(checkoutCompleted(ids("cs"), Math.floor(Date.now() / 1000), { client_reference_id: B }));
    expect(response.status).toBe(200);
    expect(await storedPlan(B)).toBeNull();
  });

  it("changes the plan once when Stripe delivers the same event twice", async () => {
    const owner = await signUpAndConnect("Dana Twice", ALL_SCOPES, "free");
    const C = orgIdOf(owner.token);
    const sessionId = ids("cs");
    await recordCheckoutSession(C, sessionId, "business", owner.userId);
    const event = checkoutCompleted(sessionId, Math.floor(Date.now() / 1000));
    const [first, second] = [await deliver(event), await deliver(event)];
    expect([first.status, second.status]).toEqual([200, 200]);
    const outcomes = await withOwnerDb(async (db) => (await db.query("SELECT outcome FROM stripe_events WHERE event_id = $1", [event.id])).rows);
    expect(outcomes).toEqual([{ outcome: "applied" }]);
    expect((await currentPlan(C)).plan.id).toBe("business");
  }, SLOW);

  it("ignores an older event that arrives after a newer one", async () => {
    const owner = await signUpAndConnect("Lee Late", ALL_SCOPES, "free");
    const D = orgIdOf(owner.token);
    const sessionId = ids("cs");
    await recordCheckoutSession(D, sessionId, "team", owner.userId);
    const now = Math.floor(Date.now() / 1000);
    const completed = checkoutCompleted(sessionId, now - 120);
    await deliver(completed);
    const subscriptionId = (completed.data.object as { subscription: string }).subscription;

    // Newer: the subscription was canceled. Older, delivered late: it was active.
    const canceled = subscriptionEvent("customer.subscription.deleted", subscriptionId, "canceled", now);
    const late = subscriptionEvent("customer.subscription.updated", subscriptionId, "active", now - 60);
    expect((await deliver(canceled)).status).toBe(200);
    // Acknowledged (so Stripe stops sending it), recorded as ignored, and changes nothing.
    expect((await deliver(late)).status).toBe(200);
    const outcome = await withOwnerDb(async (db) => (await db.query("SELECT outcome FROM stripe_events WHERE event_id = $1", [late.id])).rows[0]);
    expect(outcome).toEqual({ outcome: "ignored_older" });

    const row = await storedPlan(D);
    expect(row?.status).toBe("canceled");
    expect((await currentPlan(D)).plan.id).toBe("free");
  }, SLOW);
});
