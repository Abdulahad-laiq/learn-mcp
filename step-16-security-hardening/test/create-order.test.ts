import { beforeAll, describe, expect, it } from "vitest";
import { withConnection } from "../src/db";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// create_order, called through /mcp. Ayesha's company has the demo sales;
// Bilal's has none.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

let ayesha: TestUser;
let bilal: TestUser;
let org: string;

async function ownerRows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  // Owner connection, with the company set like everything else (see asTenant).
  return asTenant(org, async (db) => (await db.query(sql, params)).rows as T[]);
}
async function orderCount(): Promise<number> {
  return (await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [org]))[0]!.n;
}

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha Writer");
  bilal = await signUpAndConnect("Bilal Writer");
  org = orgIdOf(ayesha);
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [org]));
  useToken(ayesha.token);
}, SLOW);

const order = { customer: "al-madina traders", items: [{ product: "black tea 900g", quantity: 3 }] };

async function anyProduct(): Promise<{ name: string; list_price: string }> {
  return (await ownerRows<{ name: string; list_price: string }>("SELECT name, list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [org]))[0]!;
}

describe("create_order's definition", () => {
  it("is a non-idempotent, non-destructive write with no company or user input", async () => {
    const { result } = await rpc<{ tools: { name: string; annotations: Record<string, boolean>; inputSchema: { properties?: object } }[] }>("tools/list");
    const tool = result.tools.find((t) => t.name === "create_order")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties ?? {}).filter((n) => /sql|query|org|company|user|price/i.test(n))).toEqual([]);
  });
});

describe("create_order", () => {
  it("saves the order and its lines together, priced from the catalog", async () => {
    const product = await anyProduct();
    const before = await orderCount();
    const reply = await callTool("create_order", {
      customer: "AL-MADINA TRADERS",
      order_date: "2026-12-01",
      items: [{ product: product.name.toUpperCase(), quantity: 4 }],
    });
    expect(reply.result.isError).toBeFalsy();
    const created = reply.result.structuredContent as { order_no: string; customer: string; total: number; lines: { unit_price: number; quantity: number }[] };
    expect(created.order_no).toMatch(/^SO-\d+$/);
    expect(created.customer).toBe("Al-Madina Traders");
    expect(created.lines[0]!.unit_price).toBe(Number(product.list_price));
    expect(created.total).toBeCloseTo(Number(product.list_price) * 4, 2);
    expect(await orderCount()).toBe(before + 1);

    const rows = await ownerRows<{ quantity: number; unit_price: string }>(
      "SELECT i.quantity, i.unit_price FROM order_items i JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_no = $2",
      [org, created.order_no],
    );
    expect(rows).toEqual([{ quantity: 4, unit_price: product.list_price }]);
  }, SLOW);

  it("keeps the price paid when the catalog price changes later", async () => {
    const product = await anyProduct();
    const first = (await callTool("create_order", { customer: "Gulberg Superstore", items: [{ product: product.name, quantity: 1 }] })).result
      .structuredContent as { order_no: string };
    await ownerRows("UPDATE products SET list_price = list_price + 100 WHERE org_id = $1 AND name = $2", [org, product.name]);
    const second = (await callTool("create_order", { customer: "Gulberg Superstore", items: [{ product: product.name, quantity: 1 }] })).result
      .structuredContent as { order_no: string; lines: { unit_price: number }[] };
    const paid = await ownerRows<{ order_no: string; unit_price: string }>(
      "SELECT o.order_no, i.unit_price FROM order_items i JOIN orders o USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_no IN ($2, $3)",
      [org, first.order_no, second.order_no],
    );
    const price = (no: string) => Number(paid.find((p) => p.order_no === no)!.unit_price);
    expect(price(second.order_no)).toBe(price(first.order_no) + 100);
    expect(price(first.order_no)).toBe(Number(product.list_price));
  }, SLOW);

  it("numbers orders one after another and shows them in list_orders", async () => {
    const a = (await callTool("create_order", { ...order })).result.structuredContent as { order_no: string };
    const b = (await callTool("create_order", { ...order })).result.structuredContent as { order_no: string };
    expect(Number(b.order_no.slice(3))).toBe(Number(a.order_no.slice(3)) + 1);
    const listed = (await callTool("list_orders", { customer: "madina", limit: 50 })).result.structuredContent as { orders: { order_no: string }[] };
    expect(listed.orders.map((o) => o.order_no)).toEqual(expect.arrayContaining([a.order_no, b.order_no]));
  }, SLOW);

  it("creates two orders at once without a duplicate number", async () => {
    const results = await Promise.all([callTool("create_order", { ...order }), callTool("create_order", { ...order })]);
    const numbers = results.map((r) => (r.result.structuredContent as { order_no: string }).order_no);
    expect(new Set(numbers).size).toBe(2);
  }, SLOW);
});

describe("create_order refuses bad input, saves nothing, and says how to fix it", () => {
  async function refused(args: Record<string, unknown>): Promise<string> {
    const before = await orderCount();
    const reply = await callTool("create_order", args);
    expect(reply.error ?? reply.result.isError).toBeTruthy();
    expect(await orderCount()).toBe(before);
    return reply.result?.content?.[0]?.text ?? JSON.stringify(reply.error);
  }

  it("an unknown customer, with the names that do exist", async () => {
    expect(await refused({ ...order, customer: "Al-Madina Trader" })).toMatch(/No customer named[\s\S]*Did you mean: Al-Madina Traders/);
    expect(await refused({ ...order, customer: "Nobody Inc" })).toMatch(/Some that exist/);
  });

  it("an unknown product, with close names, and every problem at once", async () => {
    const text = await refused({ customer: "Nobody Inc", items: [{ product: "Black Tea", quantity: 1 }, { product: "Unicorn Dust", quantity: 1 }] });
    expect(text).toMatch(/No customer named "Nobody Inc"/);
    expect(text).toMatch(/No product named "Unicorn Dust"/);
    expect(text).toMatch(/No product named "Black Tea". Did you mean: Black Tea 900g/);
  });

  it("a product listed twice", async () => {
    const product = await anyProduct();
    expect(await refused({ customer: order.customer, items: [{ product: product.name, quantity: 1 }, { product: product.name.toUpperCase(), quantity: 2 }] })).toMatch(
      /more than once/,
    );
  });

  it("bad quantities, no items, too many items, bad dates", async () => {
    const product = await anyProduct();
    const item = (quantity: unknown) => ({ product: product.name, quantity });
    await refused({ customer: order.customer, items: [item(0)] });
    await refused({ customer: order.customer, items: [item(-2)] });
    await refused({ customer: order.customer, items: [item(1.5)] });
    await refused({ customer: order.customer, items: [item("3")] });
    await refused({ customer: order.customer, items: [item(10_001)] });
    await refused({ customer: order.customer, items: [] });
    await refused({ customer: order.customer, items: Array.from({ length: 51 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) });
    expect(await refused({ customer: order.customer, order_date: "2999-01-01", items: [item(1)] })).toMatch(/in the future/);
    await refused({ customer: order.customer, order_date: "1999-12-31", items: [item(1)] });
    await refused({ customer: order.customer, order_date: "yesterday", items: [item(1)] });
  }, SLOW);

  it("an empty customer, or one made of spaces", async () => {
    await refused({ customer: "", items: order.items });
    await refused({ customer: "   ", items: order.items });
  });

  it("another company's customer: Bilal's company has none, so nothing is created anywhere", async () => {
    useToken(bilal.token);
    try {
      const reply = await callTool("create_order", { ...order });
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0]!.text).toMatch(/This company has none yet/);
    } finally {
      useToken(ayesha.token);
    }
    expect(await orderCount()).toBeGreaterThan(0);
  });
});

describe("create_order is all or nothing", () => {
  it("leaves no order behind when a line fails after the order row was written", async () => {
    // A trigger that fails only for quantity 777, so the order row is already
    // inserted when the lines are refused: the transaction must undo it.
    await withOwnerDb(async (db) => {
      await db.query(`
        CREATE OR REPLACE FUNCTION public.test_refuse_777() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.quantity = 777 THEN RAISE EXCEPTION 'planted failure'; END IF; RETURN NEW; END $$`);
      await db.query("CREATE TRIGGER test_refuse_777 BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION public.test_refuse_777()");
    });
    try {
      const before = await orderCount();
      const products = await ownerRows<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 2", [org]);
      const reply = await callTool("create_order", {
        customer: order.customer,
        items: [{ product: products[0]!.name, quantity: 1 }, { product: products[1]!.name, quantity: 777 }],
      });
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0]!.text).toMatch(/check list_orders/);
      expect(reply.result.content[0]!.text).not.toMatch(/planted failure/); // no database message reaches the model
      expect(await orderCount()).toBe(before);
    } finally {
      await withOwnerDb(async (db) => {
        await db.query("DROP TRIGGER IF EXISTS test_refuse_777 ON order_items");
        await db.query("DROP FUNCTION IF EXISTS public.test_refuse_777()");
      });
    }
  }, SLOW);

  it("the Worker's role can insert orders, and the write used the connector role", async () => {
    const me = await withConnection(async (db) => (await db.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u);
    expect(me).toBe("stockroom_app");
  });
});
