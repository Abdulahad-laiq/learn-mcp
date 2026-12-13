import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { recordOrderEvents } from "../src/events/order-events";
import { recordEvent } from "../src/events/outbox";
import { handleDeliver, handlePublish, MAX_DELIVERY_ATTEMPTS } from "../src/events/publisher";
import { checkCallbackUrl, isPublicAddress, parseSecret, sign, subscriptionId, type WebhookIo } from "../src/events/webhooks";
import type { DeliverMessage } from "../src/events/messages";
import { userState } from "../src/state";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";
import { orgIdOf } from "./tenancy/companies";

// Step 15: business events. Two companies, each with the demo sales:
//   A (Alia) and B (Bilal), on the shared tier.
// The checklist's two promises are tested here:
//   - one company never receives another company's events (poll, the
//     fallback tool, webhook fan-out and delivery), and
//   - a duplicate delivery is harmless: every copy carries the same eventId,
//     and a publish that runs twice sends nothing twice.

interface Company {
  user: TestUser;
  orgId: string;
  customer: string;
  product: string;
}

let A: Company;
let B: Company;

async function company(name: string): Promise<Company> {
  const user = await signUpAndConnect(name);
  const orgId = orgIdOf(user);
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgId]));
  return asTenant(orgId, async (db) => ({
    user,
    orgId,
    customer: (await db.query("SELECT name FROM customers WHERE org_id = $1 ORDER BY name LIMIT 1", [orgId])).rows[0].name,
    product: (await db.query("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [orgId])).rows[0].name,
  }));
}

beforeAll(async () => {
  A = await company("Alia Events");
  B = await company("Bilal Events");
}, SLOW);

afterEach(() => vi.restoreAllMocks());

/** A valid Standard Webhooks secret: whsec_ and base64 of 32 random bytes. */
function newSecret(): string {
  return `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
}

interface PollResult {
  resultType: string;
  events: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }[];
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

function poll(name: string, cursor: string | null, args: Record<string, unknown> = {}) {
  return rpc<PollResult>("events/poll", { name, arguments: args, cursor });
}

/** Creates one order through the real tool, as the given company. */
async function createOrder(c: Company, quantity = 1): Promise<string> {
  useToken(c.user.token);
  const reply = await callTool("create_order", { customer: c.customer, items: [{ product: c.product, quantity }] });
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent.order_no as string;
}

/** A fake network for the webhook code: every POST is recorded; every name resolves to a public address. */
function fakeIo(answer: (url: string, init: RequestInit) => Response = () => new Response("ok")) {
  const posts: { url: string; headers: Record<string, string>; body: string }[] = [];
  const io: WebhookIo = {
    resolve: async () => ["93.184.215.14"],
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      posts.push({ url: String(input), headers, body: String(init?.body) });
      return answer(String(input), init ?? {});
    }) as typeof fetch,
  };
  return { io, posts };
}

/** Stores a webhook subscription straight in a user's object, as events/subscribe would after verification. */
async function subscribe(orgId: string, userId: string, name: string, url = "https://hooks.example.com/stockroom", args: Record<string, number> = {}) {
  const id = await subscriptionId({ orgId, userId, url, name, args });
  const secret = newSecret();
  await userState({ orgId, userId }).upsertWebhook({ id, name, args, url, secret, expiresAt: Date.now() + 60 * 60 * 1000 });
  return { id, secret, url };
}

describe("the Events extension", () => {
  it(
    "is announced, and events/list describes both event types with poll and webhook delivery",
    async () => {
      useToken(A.user.token);
      const discover = await rpc<{ capabilities: { extensions?: Record<string, unknown> } }>("server/discover");
      expect(discover.result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);
      const list = await rpc<{ resultType: string; events: { name: string; delivery: string[]; inputSchema: { type: string }; payloadSchema: { properties: Record<string, unknown> } }[] }>("events/list");
      expect(list.result.resultType).toBe("complete");
      expect(list.result.events.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
      for (const e of list.result.events) {
        expect(e.delivery).toEqual(["poll", "webhook"]);
        expect(e.inputSchema.type).toBe("object");
      }
      // The payload is small: IDs and totals, never a full customer record.
      expect(Object.keys(list.result.events[0]!.payloadSchema.properties).sort()).toEqual(["customer", "order_date", "order_no", "total"]);
    },
    SLOW,
  );

  it("answers an unknown event with NotFound, bad arguments with InvalidParams, and push with Unsupported", async () => {
    useToken(A.user.token);
    expect((await poll("order.deleted", null)).error?.code).toBe(-32023);
    expect((await poll("order.created", null, { min_total: -5 })).error?.code).toBe(-32602);
    expect((await poll("order.created", null, { org_id: B.orgId })).error?.code).toBe(-32602);
    expect((await rpc("events/stream", { name: "order.created", cursor: null })).error?.code).toBe(-32026);
  });
});

describe("order.created through events/poll", () => {
  it(
    "starts from now, then delivers the new order once, with a small payload and a stable eventId",
    async () => {
      useToken(A.user.token);
      const start = await poll("order.created", null);
      expect(start.result.events).toEqual([]);
      expect(start.result.cursor).toMatch(/^pos_\d+$/);

      const orderNo = await createOrder(A, 2);
      useToken(A.user.token);
      const first = await poll("order.created", start.result.cursor);
      expect(first.result.events).toHaveLength(1);
      const event = first.result.events[0]!;
      expect(event.name).toBe("order.created");
      expect(event.data).toEqual({ order_no: orderNo, customer: A.customer, total: expect.any(Number), order_date: expect.any(String) });

      // The same cursor again (a client that crashed before saving the new
      // one) gets the SAME event with the SAME eventId, so it can drop the copy.
      const again = await poll("order.created", start.result.cursor);
      expect(again.result.events.map((e) => e.eventId)).toEqual([event.eventId]);
      // And with the new cursor, nothing more.
      expect((await poll("order.created", first.result.cursor)).result.events).toEqual([]);
    },
    SLOW,
  );

  it("records no event for an order that was refused", async () => {
    useToken(A.user.token);
    const { cursor } = (await poll("order.created", null)).result;
    const reply = await callTool("create_order", { customer: "Nobody Of That Name", items: [{ product: A.product, quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect((await poll("order.created", cursor)).result.events).toEqual([]);
  });

  it("records no event when the order's transaction rolls back (the outbox commits with the order or not at all)", async () => {
    const before = await asTenant(A.orgId, async (db) => (await db.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [A.orgId])).rows[0].n);
    await expect(
      forTenant({ orgId: A.orgId }, async (db) => {
        await recordOrderEvents(db, A.orgId, A.user.userId, { order_no: "SO-ROLLBACK", customer: A.customer, total: 10, order_date: "2026-12-01" });
        throw new Error("the order failed after its events were written");
      }),
    ).rejects.toThrow();
    const after = await asTenant(A.orgId, async (db) => (await db.query("SELECT count(*)::int AS n FROM event_outbox WHERE org_id = $1", [A.orgId])).rows[0].n);
    expect(after).toBe(before);
  });

  it("filters by min_total, and still moves the cursor past the orders it skipped", async () => {
    useToken(A.user.token);
    const { cursor } = (await poll("order.created", null, { min_total: 1_000_000_000 })).result;
    await createOrder(A, 1);
    useToken(A.user.token);
    const filtered = await poll("order.created", cursor, { min_total: 1_000_000_000 });
    expect(filtered.result.events).toEqual([]);
    expect(filtered.result.cursor).not.toBe(cursor);
  });
});

describe("sales.threshold_reached", () => {
  it(
    "fires once when the month reaches the target, and not again for later orders that month",
    async () => {
      // A target just above this month's sales so far: the next order crosses it.
      const month = new Date().toISOString().slice(0, 7);
      const soFar = await asTenant(A.orgId, async (db) =>
        Number(
          (
            await db.query(
              "SELECT coalesce(sum(oi.quantity * oi.unit_price), 0) AS t FROM orders o JOIN order_items oi USING (org_id, order_id) WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2",
              [A.orgId, month],
            )
          ).rows[0].t,
        ),
      );
      const target = Math.floor(soFar) + 1;
      await asTenant(A.orgId, (db) =>
        db.query(
          `INSERT INTO company_playbooks (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by) VALUES ($1, $2, '{}', '{}', 'test')
           ON CONFLICT (org_id) DO UPDATE SET monthly_revenue_target = EXCLUDED.monthly_revenue_target`,
          [A.orgId, target],
        ),
      );

      useToken(A.user.token);
      const { cursor } = (await poll("sales.threshold_reached", null)).result;
      const crossing = await createOrder(A, 3);
      await createOrder(A, 1);
      await createOrder(A, 1);
      useToken(A.user.token);
      const got = await poll("sales.threshold_reached", cursor);
      expect(got.result.events).toHaveLength(1);
      expect(got.result.events[0]!.data).toMatchObject({ month, threshold: target, order_no: crossing });
      expect(got.result.events[0]!.data.total as number).toBeGreaterThanOrEqual(target);

      // Company B (no target) heard nothing.
      useToken(B.user.token);
      const bStart = (await poll("sales.threshold_reached", null)).result.cursor;
      await createOrder(B, 3);
      useToken(B.user.token);
      expect((await poll("sales.threshold_reached", bStart)).result.events).toEqual([]);
    },
    SLOW,
  );
});

describe("tenant isolation", () => {
  it(
    "never shows one company's events to another, even with the other's cursor",
    async () => {
      useToken(A.user.token);
      const aStart = (await poll("order.created", null)).result.cursor!;
      const aOrder = await createOrder(A, 1);

      // B polls with A's cursor (and from position 0): positions are per
      // company, so it only ever reads B's own stream.
      useToken(B.user.token);
      for (const cursor of [aStart, "pos_0"]) {
        const seen = (await poll("order.created", cursor)).result.events;
        expect(seen.map((e) => e.data.order_no)).not.toContain(aOrder);
        expect(seen.every((e) => e.data.customer !== A.customer || A.customer === B.customer)).toBe(true);
      }

      // The fallback tool: B's newest events don't include A's order...
      const recent = await callTool("list_recent_events", { limit: 50, org_id: A.orgId });
      expect(JSON.stringify(recent.result.structuredContent)).not.toContain(aOrder);
      // ...while A's own do (so the check above isn't passing on empty data).
      useToken(A.user.token);
      const own = await callTool("list_recent_events", { limit: 50 });
      expect(JSON.stringify(own.result.structuredContent)).toContain(aOrder);
    },
    SLOW,
  );

  it("fans A's events out only to A's subscribers, never to a B subscriber of the same event", async () => {
    const aSub = await subscribe(A.orgId, A.user.userId, "order.created");
    const bSub = await subscribe(B.orgId, B.user.userId, "order.created");
    // An event recorded without the queue, so only this test publishes it.
    const event = await forTenant({ orgId: A.orgId }, (db) =>
      recordEvent(db, A.orgId, { name: "order.created", data: { order_no: "SO-ISO-1", customer: A.customer, total: 1, order_date: "2026-12-01" }, causedBy: A.user.userId }),
    );
    const sent: unknown[] = [];
    vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body);
      return {} as QueueSendBatchResponse;
    });
    vi.spyOn(env.EVENTS, "send").mockResolvedValue({} as QueueSendResponse);

    await handlePublish({ kind: "events-publish", version: 1, tenant: { orgId: A.orgId, userId: A.user.userId, requestId: "test" } });
    const forThisEvent = (sent as DeliverMessage[]).filter((m) => m.eventId === event!.eventId);
    expect(forThisEvent.map((m) => m.subscriptionId)).toEqual([aSub.id]);
    expect(forThisEvent.every((m) => m.tenant.orgId === A.orgId)).toBe(true);
    expect(forThisEvent.map((m) => m.subscriptionId)).not.toContain(bSub.id);
  });

  it("refuses to deliver another company's event to a subscriber, even when the message names it", async () => {
    const bSub = await subscribe(B.orgId, B.user.userId, "order.created", "https://hooks.example.com/b-only");
    const aEvent = await forTenant({ orgId: A.orgId }, (db) =>
      recordEvent(db, A.orgId, { name: "order.created", data: { order_no: "SO-ISO-2", customer: A.customer, total: 1, order_date: "2026-12-01" }, causedBy: A.user.userId }),
    );
    const { io, posts } = fakeIo();
    // A forged message: B's subscriber, A's eventId. Read as company B, the event doesn't exist.
    const outcome = await handleDeliver(
      { kind: "events-deliver", version: 1, tenant: { orgId: B.orgId, userId: B.user.userId, requestId: "test" }, subscriptionId: bSub.id, eventId: aEvent!.eventId, webhookId: "msg_forged" },
      1,
      io,
    );
    expect(outcome).toBe("dropped");
    expect(posts).toEqual([]);
  });
});

describe("webhook delivery", () => {
  async function aDelivery(url = "https://hooks.example.com/deliver") {
    const sub = await subscribe(A.orgId, A.user.userId, "order.created", url);
    const event = await forTenant({ orgId: A.orgId }, (db) =>
      recordEvent(db, A.orgId, { name: "order.created", data: { order_no: "SO-HOOK-1", customer: A.customer, total: 5, order_date: "2026-12-01" }, causedBy: A.user.userId }),
    );
    const message: DeliverMessage = {
      kind: "events-deliver",
      version: 1,
      tenant: { orgId: A.orgId, userId: A.user.userId, requestId: "test" },
      subscriptionId: sub.id,
      eventId: event!.eventId,
      webhookId: "msg_test_delivery_1",
    };
    return { sub, event: event!, message };
  }

  it("POSTs a Standard Webhooks-signed occurrence that the receiver can verify", async () => {
    const { sub, event, message } = await aDelivery();
    const { io, posts } = fakeIo();
    expect(await handleDeliver(message, 1, io)).toBe("delivered");
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.headers["x-mcp-subscription-id"]).toBe(sub.id);
    expect(post.headers["webhook-id"]).toBe("msg_test_delivery_1");
    // The receiver's check: HMAC over id.timestamp.body with the secret it gave us.
    const expected = await sign(parseSecret(sub.secret)!, post.headers["webhook-id"]!, Number(post.headers["webhook-timestamp"]), post.body);
    expect(post.headers["webhook-signature"]).toBe(expected);
    expect(JSON.parse(post.body)).toMatchObject({ eventId: event.eventId, name: "order.created", data: { order_no: "SO-HOOK-1" }, cursor: expect.stringMatching(/^pos_/) });
  });

  it("makes a duplicate delivery harmless: the same webhook-id and eventId, which the receiver ignores the second time", async () => {
    const { message } = await aDelivery("https://hooks.example.com/dedupe");
    // A receiver that de-duplicates on eventId within the subscription, as the spec says it should.
    const processed: string[] = [];
    const seen = new Set<string>();
    const { io, posts } = fakeIo((_, init) => {
      const body = JSON.parse(String(init.body)) as { eventId: string };
      const key = `${new Headers(init.headers).get("x-mcp-subscription-id")}:${body.eventId}`;
      if (!seen.has(key)) processed.push(body.eventId);
      seen.add(key);
      return new Response("ok");
    });
    // The queue delivers the same message twice (at-least-once delivery).
    expect(await handleDeliver(message, 1, io)).toBe("delivered");
    expect(await handleDeliver(message, 1, io)).toBe("delivered");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers["webhook-id"]).toBe(posts[1]!.headers["webhook-id"]);
    expect(processed).toEqual([message.eventId]);
  });

  it("publishes each event once: a publish message that arrives twice sends no second set of deliveries", async () => {
    await subscribe(A.orgId, A.user.userId, "order.created", "https://hooks.example.com/once");
    const event = await forTenant({ orgId: A.orgId }, (db) =>
      recordEvent(db, A.orgId, { name: "order.created", data: { order_no: "SO-ONCE-1", customer: A.customer, total: 1, order_date: "2026-12-01" }, causedBy: A.user.userId }),
    );
    const sent: DeliverMessage[] = [];
    vi.spyOn(env.EVENTS, "sendBatch").mockImplementation(async (messages) => {
      for (const m of messages) sent.push(m.body as DeliverMessage);
      return {} as QueueSendBatchResponse;
    });
    vi.spyOn(env.EVENTS, "send").mockResolvedValue({} as QueueSendResponse);
    const publish = { kind: "events-publish" as const, version: 1 as const, tenant: { orgId: A.orgId, userId: A.user.userId, requestId: "test" } };
    await handlePublish(publish);
    const afterFirst = sent.filter((m) => m.eventId === event!.eventId);
    // One delivery per subscription of A's (earlier tests added several), each subscription once.
    expect(afterFirst.length).toBeGreaterThanOrEqual(1);
    expect(new Set(afterFirst.map((m) => m.subscriptionId)).size).toBe(afterFirst.length);
    await handlePublish(publish);
    expect(sent.filter((m) => m.eventId === event!.eventId)).toHaveLength(afterFirst.length);
  });

  it("retries a failing endpoint, gives up after the last attempt, and drops a 410 at once", async () => {
    const { message } = await aDelivery("https://hooks.example.com/flaky");
    const failing = fakeIo(() => new Response("down", { status: 503 }));
    expect(await handleDeliver(message, 1, failing.io)).toBe("retry");
    expect(await handleDeliver(message, MAX_DELIVERY_ATTEMPTS, failing.io)).toBe("given_up");
    const gone = fakeIo(() => new Response(null, { status: 410 }));
    expect(await handleDeliver(message, 1, gone.io)).toBe("dropped");
    // And never follows a redirect: a 302 is a failure, not a new address.
    const redirect = fakeIo(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
    expect(await handleDeliver(message, 1, redirect.io)).toBe("retry");
    expect(redirect.posts).toHaveLength(1);
  });

  it("checks the subscriber's membership at delivery time, and ends a removed user's subscriptions", async () => {
    const ghost = `ghost-${crypto.randomUUID()}`;
    const sub = await subscribe(A.orgId, ghost, "order.created", "https://hooks.example.com/ghost");
    const event = await forTenant({ orgId: A.orgId }, (db) =>
      recordEvent(db, A.orgId, { name: "order.created", data: { order_no: "SO-GHOST", customer: A.customer, total: 1, order_date: "2026-12-01" }, causedBy: A.user.userId }),
    );
    const { io, posts } = fakeIo();
    const outcome = await handleDeliver(
      { kind: "events-deliver", version: 1, tenant: { orgId: A.orgId, userId: ghost, requestId: "test" }, subscriptionId: sub.id, eventId: event!.eventId, webhookId: "msg_ghost" },
      1,
      io,
    );
    expect(outcome).toBe("dropped");
    // No event was sent; only the "terminated" notice.
    expect(posts.map((p) => JSON.parse(p.body).type)).toEqual(["terminated"]);
    expect(await userState({ orgId: A.orgId, userId: ghost }).listWebhooks()).toEqual([]);
  });
});

describe("webhook URLs and secrets", () => {
  it("accepts only https URLs on public addresses", async () => {
    const io = { resolve: async (host: string) => (host === "rebind.example.com" ? ["10.0.0.5"] : ["93.184.215.14"]) };
    expect((await checkCallbackUrl("https://hooks.example.com/x", io)).ok).toBe(true);
    for (const bad of [
      "http://hooks.example.com/x",
      "https://localhost/x",
      "https://127.0.0.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/x",
      "https://[fd00::1]/x",
      "https://user:pw@hooks.example.com/x",
      "https://hooks.example.com:8443/x",
      "https://printer.local/x",
      "https://rebind.example.com/x",
    ]) {
      expect((await checkCallbackUrl(bad, io)).ok, bad).toBe(false);
    }
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
    expect(isPublicAddress("::ffff:192.168.1.1")).toBe(false);
    expect(isPublicAddress("100.64.0.1")).toBe(false);
  });

  it("refuses a bad secret or a private URL on events/subscribe, before calling anything", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    useToken(A.user.token);
    const delivery = (url: string, secret: string) => ({ name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null });
    expect((await rpc("events/subscribe", delivery("https://hooks.example.com/x", "not-a-secret"))).error?.code).toBe(-32602);
    expect((await rpc("events/subscribe", delivery("http://hooks.example.com/x", newSecret()))).error?.code).toBe(-32602);
    expect((await rpc("events/subscribe", delivery("https://10.1.2.3/x", newSecret()))).error?.code).toBe(-32602);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it(
    "subscribes a webhook end to end: checks the URL, verifies the endpoint by its challenge, then refreshes it",
    async () => {
      const url = "https://hooks.example.com/chatgpt-like";
      const secret = newSecret();
      const posted: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const target = String(input instanceof Request ? input.url : input);
        // The DNS-over-HTTPS lookup: a public address.
        if (target.startsWith("https://cloudflare-dns.com/")) {
          return Response.json({ Answer: target.includes("type=A&") || target.endsWith("type=A") ? [{ type: 1, data: "93.184.215.14" }] : [] });
        }
        // The receiver: answers the verification by echoing its challenge.
        const body = JSON.parse(String(init?.body)) as { type?: string; challenge?: string };
        posted.push(body.type ?? "event");
        return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response("ok");
      });
      useToken(A.user.token);
      const params = { name: "order.created", arguments: { min_total: 1 }, delivery: { mode: "webhook", url, secret }, cursor: null, ttlMs: 60_000 };
      const first = await rpc<{ id: string; refreshBefore: string; cursor: string; truncated: boolean; deliveryStatus?: unknown }>("events/subscribe", params);
      expect(first.error, JSON.stringify(first.error)).toBeUndefined();
      expect(first.result.id).toMatch(/^sub_[0-9a-f]{16}$/);
      expect(posted).toEqual(["verification"]);
      // A 1-minute TTL is raised to the 5-minute floor.
      expect(Date.parse(first.result.refreshBefore) - Date.now()).toBeGreaterThan(4 * 60_000);
      // Refresh: the same id, no second verification, and a deliveryStatus.
      const again = await rpc<{ id: string; deliveryStatus?: { active: boolean } }>("events/subscribe", { ...params, cursor: first.result.cursor });
      expect(again.result.id).toBe(first.result.id);
      expect(again.result.deliveryStatus?.active).toBe(true);
      expect(posted).toEqual(["verification"]);
    },
    SLOW,
  );

  it("refuses a webhook whose endpoint doesn't echo the challenge", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const target = String(input instanceof Request ? input.url : input);
      if (target.startsWith("https://cloudflare-dns.com/")) return Response.json({ Answer: [{ type: 1, data: "93.184.215.14" }] });
      return new Response("thanks!");
    });
    useToken(A.user.token);
    const reply = await rpc("events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url: "https://victim.example.com/inbox", secret: newSecret() }, cursor: null });
    expect(reply.error?.code).toBe(-32027);
    expect(reply.error?.data).toEqual({ reason: "challenge_failed" });
  });

  it("derives a different subscription id for every subscriber, so nobody can address another's", async () => {
    const key = { url: "https://hooks.example.com/x", name: "order.created", args: {} };
    const a = await subscriptionId({ orgId: A.orgId, userId: "u1", ...key });
    expect(await subscriptionId({ orgId: A.orgId, userId: "u1", ...key })).toBe(a);
    expect(await subscriptionId({ orgId: B.orgId, userId: "u1", ...key })).not.toBe(a);
    expect(await subscriptionId({ orgId: A.orgId, userId: "u2", ...key })).not.toBe(a);
  });

  it("only removes the caller's own subscription on events/unsubscribe", async () => {
    const url = "https://hooks.example.com/mine";
    await subscribe(A.orgId, A.user.userId, "order.created", url);
    useToken(B.user.token);
    const theirs = await rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } });
    expect(theirs.error?.code).toBe(-32023);
    useToken(A.user.token);
    const mine = await rpc("events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } });
    expect(mine.error).toBeUndefined();
  });
});
