import { beforeAll, describe, expect, it } from "vitest";
import { WRITE_LIMIT } from "../src/state";
import { signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, rpc, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// Step 11: the draft order tools and the write limit, called through /mcp.
// Ayesha's and Bilal's companies both get the demo sales, so both have the
// same customers and products, and only the Durable Object's name keeps
// their drafts apart.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

let ayesha: TestUser;
let bilal: TestUser;
let products: { name: string; list_price: number }[];

beforeAll(async () => {
  [ayesha, bilal] = await Promise.all([signUpAndConnect("Ayesha Drafter"), signUpAndConnect("Bilal Drafter")]);
  await withOwnerDb(async (db) => {
    await db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]);
    await db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(bilal)]);
  });
  products = await asTenant(orgIdOf(ayesha), async (db) =>
    (await db.query("SELECT name, list_price::float8 AS list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 2", [orgIdOf(ayesha)])).rows,
  );
}, SLOW);

interface DraftOut {
  customer: string | null;
  lines: { product: string; quantity: number; unit_price: number | null }[];
  estimated_total: number;
  last_submitted_order: string | null;
}
const draftOf = (reply: { result: { structuredContent: Record<string, unknown> } }) => reply.result.structuredContent as unknown as DraftOut;

describe("the draft tools' definitions", () => {
  it("have the right annotations and take no company or user input", async () => {
    useToken(ayesha.token);
    const { result } = await rpc<{ tools: { name: string; annotations: Record<string, boolean>; inputSchema: { properties?: object } }[] }>("tools/list");
    const byName = Object.fromEntries(result.tools.map((t) => [t.name, t]));
    expect(byName.add_to_draft!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(byName.view_draft!.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.clear_draft!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(byName.submit_draft!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      expect(Object.keys(byName[name]!.inputSchema.properties ?? {}).filter((p) => /org|company|user|tenant|price/i.test(p))).toEqual([]);
    }
  }, SLOW);
});

describe("a draft order over several calls", () => {
  it("builds, prices, submits to Neon, and clears only after the order is saved", async () => {
    useToken(ayesha.token);
    const [p1, p2] = products as [{ name: string; list_price: number }, { name: string; list_price: number }];
    // Message 1: the customer. Message 2: one product (any capitals). Message 3: another, and a change.
    expect(draftOf(await callTool("add_to_draft", { customer: "gulberg superstore" })).customer).toBe("Gulberg Superstore");
    await callTool("add_to_draft", { items: [{ product: p1.name.toUpperCase(), quantity: 2 }] });
    const third = draftOf(await callTool("add_to_draft", { items: [{ product: p2.name, quantity: 1 }, { product: p1.name, quantity: 3 }] }));
    expect(third.lines).toEqual([
      expect.objectContaining({ product: p1.name, quantity: 3, unit_price: p1.list_price }),
      expect.objectContaining({ product: p2.name, quantity: 1, unit_price: p2.list_price }),
    ]);
    expect(third.estimated_total).toBeCloseTo(p1.list_price * 3 + p2.list_price, 2);

    // A later message (a new conversation, even) still sees it.
    expect(draftOf(await callTool("view_draft", {})).lines).toHaveLength(2);

    const submitted = await callTool("submit_draft", {});
    expect(submitted.result.isError).toBeFalsy();
    const order = submitted.result.structuredContent as { order_no: string; customer: string; total: number };
    expect(order.customer).toBe("Gulberg Superstore");
    expect(order.total).toBeCloseTo(p1.list_price * 3 + p2.list_price, 2);
    const saved = await asTenant(orgIdOf(ayesha), async (db) =>
      (await db.query("SELECT count(*)::int AS n FROM order_items i JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_no = $2", [orgIdOf(ayesha), order.order_no])).rows[0].n,
    );
    expect(saved).toBe(2);

    // The draft is gone, and submitting again can't make a second order.
    const after = draftOf(await callTool("view_draft", {}));
    expect(after.lines).toEqual([]);
    expect(after.last_submitted_order).toBe(order.order_no);
    const again = await callTool("submit_draft", {});
    expect(again.result.isError).toBe(true);
    expect(again.result.content[0]!.text).toContain(order.order_no);
  }, SLOW);

  it("refuses an unknown product with close matches, and leaves the draft as it was", async () => {
    useToken(ayesha.token);
    await callConfirmed("clear_draft", {});
    await callTool("add_to_draft", { customer: "Gulberg Superstore", items: [{ product: products[0]!.name, quantity: 1 }] });
    const reply = await callTool("add_to_draft", { items: [{ product: "Black Te", quantity: 1 }] });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/No product named "Black Te"\. Did you mean/);
    expect(draftOf(await callTool("view_draft", {})).lines).toEqual([expect.objectContaining({ product: products[0]!.name, quantity: 1 })]);
  }, SLOW);

  it("won't submit without a customer, and clear_draft empties it", async () => {
    useToken(ayesha.token);
    await callConfirmed("clear_draft", {});
    await callTool("add_to_draft", { items: [{ product: products[0]!.name, quantity: 1 }] });
    const reply = await callTool("submit_draft", {});
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/no customer/);
    const cleared = await callConfirmed("clear_draft", {});
    expect(cleared.result.structuredContent).toEqual({ cleared_lines: 1 });
    expect(draftOf(await callTool("view_draft", {})).lines).toEqual([]);
  }, SLOW);

  it("keeps each user's draft to themselves", async () => {
    useToken(ayesha.token);
    await callTool("add_to_draft", { customer: "Al-Madina Traders", items: [{ product: products[1]!.name, quantity: 7 }] });
    useToken(bilal.token);
    const theirs = draftOf(await callTool("view_draft", {}));
    expect(theirs.customer).toBeNull();
    expect(theirs.lines).toEqual([]);
    // Bilal clearing his draft doesn't touch Ayesha's.
    await callConfirmed("clear_draft", {});
    useToken(ayesha.token);
    expect(draftOf(await callTool("view_draft", {})).lines).toHaveLength(1);
  }, SLOW);
});

describe("the write limit", () => {
  it(`allows ${WRITE_LIMIT} write calls a minute per user, then says when to try again`, async () => {
    const sara = await signUpAndConnect("Sara Hammer");
    useToken(sara.token);
    // 25 calls at once, through the whole server: exactly WRITE_LIMIT get through.
    const replies = await Promise.all(Array.from({ length: WRITE_LIMIT + 5 }, () => callConfirmed("clear_draft", {})));
    const refused = replies.filter((r) => r.result.isError);
    expect(replies.length - refused.length).toBe(WRITE_LIMIT);
    expect(refused).toHaveLength(5);
    expect(refused[0]!.result.content[0]!.text).toMatch(/Rate limit reached \(429\).*Try again in \d+ seconds/s);

    // Every write tool is held back now, before it does anything...
    const order = await callTool("create_order", { customer: "x", items: [{ product: "y", quantity: 1 }] });
    expect(order.result.content[0]!.text).toMatch(/Rate limit reached/);
    // ...while reading still works.
    expect((await callTool("view_draft", {})).result.isError).toBeFalsy();

    // Another user is not affected.
    useToken(bilal.token);
    expect((await callConfirmed("clear_draft", {})).result.isError).toBeFalsy();
  }, SLOW);
});
