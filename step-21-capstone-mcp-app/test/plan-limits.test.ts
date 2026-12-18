import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PLANS } from "../src/billing/plans";
import { currentPlan, recordCheckoutSession } from "../src/billing/store";
import { hmacHex } from "../src/billing/webhook";
import { ALL_SCOPES, connectTo, LISTING_REDIRECT_URI, signUpAndConnect, type TestUser } from "./auth";
import { callTool, ELICITATION_CLIENT, rpc, SLOW, useToken, type ToolResult } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Step 20, prompt 4: the plan check on every tool call, get_my_plan,
// upgrade_plan (URL elicitation, plain link fallback) and the large-share
// confirmation. No test calls Stripe: the one outbound call (creating a
// Checkout session) goes to a stubbed fetch, and webhook events are signed
// here with the test secret.

const BASE = "http://localhost";
const WEBHOOK_SECRET = (env as unknown as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET;
/** A client that can open URL-mode elicitations (a link shown to the person). */
const URL_CLIENT = { elicitation: { url: {} } };

function orgIdOf(token: string): string {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

/** The company's usage counter, straight from the Durable Object (as the tests of step 11 do). */
function usageOf(orgId: string) {
  return exports.CompanyUsage.getByName(`org:${orgId}`);
}

async function addMember(orgId: string, user: TestUser, role: string): Promise<void> {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

const ids = (prefix: string) => `${prefix}_test${crypto.randomUUID().replace(/-/g, "")}`;

async function deliver(event: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const header = `t=${t},v1=${await hmacHex(WEBHOOK_SECRET, `${t}.${body}`)}`;
  return exports.default.fetch(`${BASE}/stripe/webhook`, { method: "POST", headers: { "stripe-signature": header, "content-type": "application/json" }, body });
}

/** Stubs Stripe: the price lookup and creating a Checkout session. */
function stubStripe(sessionId: string) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.stripe.com/v1/prices")) return Response.json({ data: [{ id: "price_test_team" }] });
    if (url === "https://api.stripe.com/v1/checkout/sessions") return Response.json({ id: sessionId, url: `https://checkout.stripe.com/c/pay/${sessionId}` });
    throw new Error(`unexpected fetch ${url}`);
  });
}

type InputRequired = {
  resultType: string;
  requestState: string;
  inputRequests: Record<string, { method: string; params: { mode?: string; message: string; url?: string } }>;
};

afterEach(() => vi.restoreAllMocks());

describe("the CompanyUsage Durable Object", () => {
  it("asks for the plan first, then counts up to the limit and no further", async () => {
    const usage = usageOf(`org_${crypto.randomUUID()}`);
    const limit = PLANS.free.monthlyPurchaseOrders;
    expect(await usage.reserve("purchase_orders", 1)).toEqual({ ok: false, reason: "need_plan" });
    expect(await usage.reserve("purchase_orders", limit - 1, "free")).toMatchObject({ ok: true, used: limit - 1, limit });
    // The plan is cached now, so no plan is needed.
    expect(await usage.reserve("purchase_orders", 1)).toMatchObject({ ok: true, used: limit, limit });
    expect(await usage.reserve("purchase_orders", 1)).toMatchObject({ ok: false, reason: "limit", used: limit, limit });
    const { usage: now } = await usage.status();
    expect(now.purchase_orders).toBe(limit);
    expect(now.searches).toBe(0); // each meter counts on its own
    await usage.refund("purchase_orders", 1, now.period);
    expect((await usage.status()).usage.purchase_orders).toBe(limit - 1);
  });

  it("lets exactly the calls that fit through when 20 arrive at once", async () => {
    const usage = usageOf(`org_${crypto.randomUUID()}`);
    await usage.reserve("calls", PLANS.free.monthlyToolCalls - 5, "free");
    const results = await Promise.all(Array.from({ length: 20 }, () => usage.reserve("calls", 1)));
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect((await usage.status()).usage.calls).toBe(PLANS.free.monthlyToolCalls);
  });

  it("forgets the cached plan when told to (the webhook does this)", async () => {
    const usage = usageOf(`org_${crypto.randomUUID()}`);
    await usage.reserve("calls", 1, "team");
    expect((await usage.status()).planId).toBe("team");
    await usage.forgetPlan();
    expect((await usage.status()).planId).toBeNull();
  });
});

describe("the plan check on every tool call", () => {
  let owner: TestUser;
  let A: string;

  beforeAll(async () => {
    owner = await signUpAndConnect("Paula Plan", ALL_SCOPES, "free");
    A = orgIdOf(owner.token);
  }, SLOW);

  it("counts each call against the company, but never get_my_plan", async () => {
    useToken(owner.token);
    const before = (await usageOf(A).status()).usage.calls;
    expect((await callTool("list_my_companies", {})).result.isError).toBeFalsy();
    const plan = await callTool("get_my_plan", {});
    expect(plan.result.isError).toBeFalsy();
    const view = plan.result.structuredContent as { plan: { id: string }; usage: { meter: string; used: number; limit: number }[]; billing_url: string };
    expect(view.plan.id).toBe("free");
    expect(view.usage.find((u) => u.meter === "calls")).toEqual(expect.objectContaining({ used: before + 1, limit: PLANS.free.monthlyToolCalls }));
    expect(view.billing_url).toBe(`${new URL("/billing", env.BETTER_AUTH_URL).origin}/billing?org=${encodeURIComponent(A)}`);
    expect((await usageOf(A).status()).usage.calls).toBe(before + 1);
  }, SLOW);

  it("lets exactly the calls that fit through when twenty tool calls arrive at once", async () => {
    const other = await signUpAndConnect("Tina Twenty", ALL_SCOPES, "free");
    const org = orgIdOf(other.token);
    useToken(other.token);
    // Five calls left this month, then twenty calls at the same moment.
    await usageOf(org).reserve("calls", PLANS.free.monthlyToolCalls - 5, "free");
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool("get_company_settings", {})));
    const passed = replies.filter((r) => !r.result.isError);
    const refused = replies.filter((r) => r.result.isError);
    expect(passed).toHaveLength(5);
    expect(refused).toHaveLength(15);
    for (const r of refused) expect(r.result.content[0]!.text).toMatch(/^Plan limit reached/);
    // The Durable Object counted them one at a time: exactly at the limit, never past it.
    expect((await usageOf(org).status()).usage.calls).toBe(PLANS.free.monthlyToolCalls);
  }, SLOW);

  it("refuses a call at the limit with a recoverable message and an upgrade link, and get_my_plan still works", async () => {
    useToken(owner.token);
    const { usage } = await usageOf(A).status();
    const left = PLANS.free.monthlyToolCalls - usage.calls;
    if (left > 0) await usageOf(A).reserve("calls", left, "free");
    const refused = await callTool("list_my_companies", {});
    expect(refused.result.isError).toBe(true);
    const text = refused.result.content[0]!.text;
    expect(text).toMatch(/^Plan limit reached: your company's Free plan includes 500 tool calls a month/);
    expect(text).toContain(`/billing?org=${encodeURIComponent(A)}`);
    expect(text).toMatch(/never in this chat/);
    expect((await usageOf(A).status()).usage.calls).toBe(PLANS.free.monthlyToolCalls);
    expect((await callTool("get_my_plan", {})).result.isError).toBeFalsy();
  }, SLOW);

  it("lets the company work again as soon as Stripe's webhook says it upgraded", async () => {
    useToken(owner.token);
    const sessionId = ids("cs");
    await recordCheckoutSession(A, sessionId, "team", owner.userId);
    const created = Math.floor(Date.now() / 1000);
    const event = {
      id: ids("evt"),
      type: "checkout.session.completed",
      created,
      data: { object: { id: sessionId, object: "checkout.session", mode: "subscription", payment_status: "paid", customer: ids("cus"), subscription: ids("sub") } },
    };
    expect((await deliver(event)).status).toBe(200);
    expect((await currentPlan(A)).plan.id).toBe("team");
    // No waiting for a cache: the webhook cleared the Durable Object's copy.
    expect((await callTool("list_my_companies", {})).result.isError).toBeFalsy();
  }, SLOW);
});

describe("upgrade_plan", () => {
  let owner: TestUser;
  let member: TestUser;
  let A: string;

  beforeAll(async () => {
    owner = await signUpAndConnect("Uma Upgrade", ALL_SCOPES, "free");
    member = await signUpAndConnect("Mo Upgrade", ALL_SCOPES, "free");
    A = orgIdOf(owner.token);
    await addMember(A, member, "member");
    // Mo's token for A (the personal company they signed up with is another one).
    member = { ...member, token: await connectTo(member, A) };
  }, SLOW);

  it("refuses a member, before anything reaches Stripe", async () => {
    useToken(member.token);
    const stripe = vi.spyOn(globalThis, "fetch");
    const reply = await rpc<ToolResult>("tools/call", { name: "upgrade_plan", arguments: { plan: "team" } }, URL_CLIENT);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^Forbidden \(403\)/);
    expect(stripe).not.toHaveBeenCalled();
  }, SLOW);

  it("gives a client without URL elicitation the plain billing link, and opens nothing", async () => {
    useToken(owner.token);
    const stripe = vi.spyOn(globalThis, "fetch");
    const reply = await callTool("upgrade_plan", { plan: "team" });
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ status: "open_link", plan: "team" });
    expect(reply.result.structuredContent.url).toContain(`/billing?org=${encodeURIComponent(A)}&plan=team`);
    expect(stripe).not.toHaveBeenCalled();
  }, SLOW);

  it("opens Stripe Checkout through a URL elicitation, and the plan stays the same until the webhook", async () => {
    useToken(owner.token);
    const sessionId = ids("cs");
    stubStripe(sessionId);
    const first = await rpc<InputRequired>("tools/call", { name: "upgrade_plan", arguments: { plan: "team" } }, URL_CLIENT);
    expect(first.result.resultType).toBe("input_required");
    const ask = first.result.inputRequests.checkout!;
    expect(ask.method).toBe("elicitation/create");
    expect(ask.params.mode).toBe("url");
    expect(ask.params.url).toBe(`https://checkout.stripe.com/c/pay/${sessionId}`);
    expect(ask.params.message).not.toMatch(/card number|cvc/i);
    // Recorded against the company before anyone can pay.
    const row = await withOwnerDb(async (db) => (await db.query("SELECT org_id, plan_id FROM checkout_sessions WHERE session_id = $1", [sessionId])).rows[0]);
    expect(row).toEqual({ org_id: A, plan_id: "team" });

    const opened = await rpc<ToolResult>(
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "team" }, inputResponses: { checkout: { action: "accept" } }, requestState: first.result.requestState },
      URL_CLIENT,
    );
    expect(opened.result.content[0]!.text).toMatch(/Nothing has changed yet/);
    expect((await currentPlan(A)).plan.id).toBe("free");

    // The sealed state is for team: it can't be replayed for business.
    const swapped = await rpc<ToolResult>(
      "tools/call",
      { name: "upgrade_plan", arguments: { plan: "business" }, inputResponses: { checkout: { action: "accept" } }, requestState: first.result.requestState },
      URL_CLIENT,
    );
    expect(swapped.result.isError).toBe(true);
    expect(swapped.result.content[0]!.text).toMatch(/arguments changed/);
  }, SLOW);
});

// Step 21 (extra 1): Stockroom Inventory's own meters. Each draft purchase
// order and each search by meaning counts one unit of its meter, on top of
// the call itself; a refused or failed action gives its unit back. (Step 20's
// "large share" confirmation is gone: no inventory action uses more than one
// unit, so none can take a large share of a month in one call.)
describe("the inventory meters", () => {
  let owner: TestUser;
  let O: string;
  let bystander: TestUser;

  beforeAll(async () => {
    owner = await signUpAndConnect("Pia Purchaser", ALL_SCOPES, "free");
    O = orgIdOf(owner.token);
    await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [O]));
    bystander = await signUpAndConnect("Bo Bystander", ALL_SCOPES, "free");
  }, SLOW);

  const used = async (org: string) => (await usageOf(org).status()).usage;
  const drafts = async () =>
    ((await callTool("list_purchase_orders", { status: "draft" })).result.structuredContent as { orders: unknown[] }).orders.length;

  it("counts each draft purchase order, gives the unit back for a refused one, and stops at the limit with nothing created", async () => {
    useToken(owner.token);
    const before = (await used(O)).purchase_orders;
    const made = await callTool("create_purchase_order", { supplier: "Indus Foods", lines: [{ sku: "BR-5K", qty: 10 }] });
    expect(made.result.isError, made.result.content[0]?.text).toBeFalsy();
    expect((await used(O)).purchase_orders).toBe(before + 1);

    const refused = await callTool("create_purchase_order", { supplier: "Nobody Traders", lines: [{ sku: "BR-5K", qty: 1 }] });
    expect(refused.result.content[0]!.text).toMatch(/No supplier named/);
    expect((await used(O)).purchase_orders).toBe(before + 1);

    const left = PLANS.free.monthlyPurchaseOrders - (before + 1);
    if (left > 0) await usageOf(O).reserve("purchase_orders", left, "free");
    const count = await drafts();
    const atLimit = await callTool("create_purchase_order", { supplier: "Indus Foods", lines: [{ sku: "BR-5K", qty: 10 }] });
    expect(atLimit.result.isError).toBe(true);
    expect(atLimit.result.content[0]!.text).toMatch(/^Plan limit reached: your company's Free plan includes 20 purchase orders a month/);
    expect(await drafts()).toBe(count);
    expect((await used(O)).purchase_orders).toBe(PLANS.free.monthlyPurchaseOrders);
    // Another company's counts are its own.
    expect((await used(orgIdOf(bystander.token))).purchase_orders).toBe(0);
  }, SLOW);

  it("counts a search by meaning, but not a product found by its name or SKU", async () => {
    useToken(owner.token);
    const before = (await used(O)).searches;
    const byName = await callTool("find_products", { query: "BR-5K" });
    expect((byName.result.structuredContent as { match: string }).match).toBe("name_or_sku");
    expect((await used(O)).searches).toBe(before);

    const byMeaning = await callTool("find_products", { query: "something to keep the floors clean" });
    expect(byMeaning.result.isError, byMeaning.result.content[0]?.text).toBeFalsy();
    expect((await used(O)).searches).toBe(before + 1);

    // At the limit a search by meaning is refused, and a search by name still works.
    const left = PLANS.free.monthlySearches - (before + 1);
    if (left > 0) await usageOf(O).reserve("searches", left, "free");
    const refused = await callTool("search_supplier_terms", { question: "Can we return damaged goods?" });
    expect(refused.result.content[0]!.text).toMatch(/^Plan limit reached: .* 200 searches by meaning a month/);
    expect((await callTool("find_products", { query: "BR-5K" })).result.isError).toBeFalsy();
    expect((await used(orgIdOf(bystander.token))).searches).toBe(0);
  }, SLOW);

  it("shows the three meters in get_my_plan", async () => {
    useToken(owner.token);
    const view = (await callTool("get_my_plan", {})).result.structuredContent as { usage: { meter: string; limit: number }[] };
    expect(view.usage.map((u) => [u.meter, u.limit])).toEqual([
      ["calls", PLANS.free.monthlyToolCalls],
      ["purchase_orders", PLANS.free.monthlyPurchaseOrders],
      ["searches", PLANS.free.monthlySearches],
    ]);
  }, SLOW);
});

describe("the ChatGPT listing setting (DISTRIBUTION.md, section 8)", () => {
  // A client whose redirect URI is on NO_UPSELL_REDIRECT_ORIGINS stands in for
  // the ChatGPT listing (OpenAI's guidelines, section 5.1). Its sign-in comes
  // from the same OAuth flow as everyone else's.
  let listed: TestUser;
  let L: string;

  beforeAll(async () => {
    listed = await signUpAndConnect("Lina Listing", ALL_SCOPES, "free", LISTING_REDIRECT_URI);
    L = orgIdOf(listed.token);
  }, SLOW);

  it("leaves upgrade_plan out of tools/list for the listing, and keeps it for everyone else", async () => {
    useToken(listed.token);
    const tools = (await rpc<{ tools: { name: string }[] }>("tools/list")).result.tools.map((t) => t.name);
    expect(tools).not.toContain("upgrade_plan");
    expect(tools).toContain("get_my_plan");
    const other = await signUpAndConnect("Omar Ordinary", ALL_SCOPES, "free");
    useToken(other.token);
    expect((await rpc<{ tools: { name: string }[] }>("tools/list")).result.tools.map((t) => t.name)).toContain("upgrade_plan");
  }, SLOW);

  it("shows the plan and usage with no price and no billing link", async () => {
    useToken(listed.token);
    const reply = await callTool("get_my_plan", {});
    expect(reply.result.isError).toBeFalsy();
    const view = reply.result.structuredContent as { plan: { name: string; price: string | null }; billing_url: string | null; usage: unknown[] };
    expect(view.plan).toMatchObject({ name: "Free", price: null });
    expect(view.billing_url).toBeNull();
    expect(view.usage).toHaveLength(3);
    const text = reply.result.content[0]!.text;
    expect(text).not.toMatch(/https?:\/\/|\$\d|upgrade_plan/);
  }, SLOW);

  it("keeps the limit, but its error has no link, no price and no tool to call", async () => {
    useToken(listed.token);
    const { usage } = await usageOf(L).status();
    await usageOf(L).reserve("calls", PLANS.free.monthlyToolCalls - usage.calls, "free");
    const refused = await callTool("list_my_companies", {});
    expect(refused.result.isError).toBe(true);
    const text = refused.result.content[0]!.text;
    expect(text).toMatch(/^Plan limit reached: your company's Free plan includes 500 tool calls a month/);
    expect(text).toMatch(/owner or admin can change the plan outside ChatGPT/);
    expect(text).not.toMatch(/https?:\/\/|\/billing|upgrade_plan|\$\d/);
  }, SLOW);
});
