import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";

// list_orders and get_sales_summary, called through /mcp. Ayesha's company has
// the demo sales; Bilal's has none. Figures are checked against
// staging.sales_1nf, the spreadsheet's own rows, worked out another way.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

interface OrderRow {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  units: number;
  total: number;
}
interface Page {
  orders: OrderRow[];
  nextCursor: string | null;
}

async function page(args: Record<string, unknown> = {}): Promise<Page> {
  const reply = await callTool("list_orders", args);
  expect(reply.result.isError).toBeFalsy();
  return reply.result.structuredContent as unknown as Page;
}

/** Follows nextCursor to the end. */
async function allPages(args: Record<string, unknown>): Promise<{ orders: OrderRow[]; pages: number }> {
  const orders: OrderRow[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const p = await page({ ...args, ...(cursor ? { cursor } : {}) });
    orders.push(...p.orders);
    cursor = p.nextCursor ?? undefined;
    pages++;
  } while (cursor && pages < 50);
  return { orders, pages };
}

async function independently<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return forTenant({ orgId: "org_demo_stockroom" }, async (db) => (await db.query(sql, params)).rows as T[]);
}

let ayesha: TestUser;
let bilal: TestUser;

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha Orders");
  bilal = await signUpAndConnect("Bilal Orders");
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]));
  useToken(ayesha.token);
}, SLOW);

describe("the new tools' definitions", () => {
  it("are read-only, with no SQL, company or user input", async () => {
    const { result } = await rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: object } }[] }>("tools/list");
    const tools = result.tools.filter((t) => ["list_orders", "get_sales_summary"].includes(t.name));
    expect(tools).toHaveLength(2);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(Object.keys(tool.inputSchema.properties ?? {}).filter((n) => /sql|query|org|company|user/i.test(n))).toEqual([]);
    }
  });
});

describe("list_orders", () => {
  it("pages through every order once, newest first, and says when it is done", async () => {
    const first = await page({ limit: 50 });
    expect(first.orders).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));

    const { orders, pages } = await allPages({ limit: 50 });
    expect(pages).toBe(5); // 245 orders, 50 per page
    expect(orders).toHaveLength(245);
    expect(new Set(orders.map((o) => o.order_no)).size).toBe(245); // none repeated or skipped
    const dates = orders.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect((await page({ limit: 50, cursor: undefined })).orders[0]).toEqual(orders[0]);
  }, SLOW);

  it("gives each order its total, matching the spreadsheet", async () => {
    const { orders } = await allPages({ limit: 50 });
    const expected = await independently<{ order_no: string; total: number; lines: number }>(
      `SELECT order_no, round(sum(unit_price * quantity), 2)::float8 AS total, count(*)::int AS lines
       FROM staging.sales_1nf WHERE org_id = 'org_demo_stockroom' GROUP BY order_no`,
    );
    const byNo = new Map(expected.map((e) => [e.order_no, e]));
    for (const o of orders) expect({ total: o.total, lines: o.lines }, o.order_no).toEqual({ total: byNo.get(o.order_no)!.total, lines: byNo.get(o.order_no)!.lines });
  }, SLOW);

  it("filters by customer, ignoring capitals", async () => {
    const { orders } = await allPages({ customer: "madina" });
    const [expected] = await independently<{ n: number }>(
      "SELECT count(DISTINCT order_no)::int AS n FROM staging.sales_1nf WHERE org_id = 'org_demo_stockroom' AND customer_name = 'Al-Madina Traders'",
    );
    expect(orders.length).toBe(expected!.n);
    expect(new Set(orders.map((o) => o.customer))).toEqual(new Set(["Al-Madina Traders"]));
  }, SLOW);

  it("filters by product: orders that have a line for it", async () => {
    const { orders } = await allPages({ product: "black tea", limit: 50 });
    const expected = await independently<{ order_no: string }>(
      "SELECT DISTINCT order_no FROM staging.sales_1nf WHERE org_id = 'org_demo_stockroom' AND product_name ILIKE '%black tea%'",
    );
    expect(orders.map((o) => o.order_no).sort()).toEqual(expected.map((e) => e.order_no).sort());
  }, SLOW);

  it("filters by date range, both ends included", async () => {
    const { orders } = await allPages({ from: "2026-03-01", to: "2026-03-31", limit: 50 });
    const [expected] = await independently<{ n: number }>(
      "SELECT count(DISTINCT order_no)::int AS n FROM staging.sales_1nf WHERE org_id = 'org_demo_stockroom' AND order_date BETWEEN '2026-03-01' AND '2026-03-31'",
    );
    expect(orders.length).toBe(expected!.n);
    expect(orders.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);
  }, SLOW);

  it("treats % and _ in a filter as plain characters", async () => {
    expect((await page({ customer: "%" })).orders).toEqual([]);
    expect((await page({ customer: "_" })).orders).toEqual([]);
  });

  it("returns a recoverable error for a bad or mismatched cursor, or reversed dates", async () => {
    const garbage = await callTool("list_orders", { cursor: "not-a-cursor" });
    expect(garbage.result.isError).toBe(true);
    expect(garbage.result.content[0]!.text).toMatch(/without a cursor/);

    const first = await page({ customer: "madina", limit: 1 });
    expect(first.nextCursor).toBeTruthy();
    const other = await callTool("list_orders", { customer: "gulberg", limit: 1, cursor: first.nextCursor });
    expect(other.result.isError).toBe(true);
    expect(other.result.content[0]!.text).toMatch(/different search/);

    const reversed = await callTool("list_orders", { from: "2026-06-01", to: "2026-01-01" });
    expect(reversed.result.isError).toBe(true);
  });

  it("rejects a page size over 50", async () => {
    const reply = await callTool("list_orders", { limit: 500 });
    expect(reply.error ?? reply.result.isError).toBeTruthy();
  });

  it("keeps the text small: a page of 50 orders stays under 8 KB", async () => {
    const reply = await callTool("list_orders", { limit: 50 });
    expect(JSON.stringify(reply.result).length).toBeLessThan(16_000); // text + structured copy
    expect(reply.result.content[0]!.text.length).toBeLessThan(8_000);
  });

  it("shows another company none of these orders", async () => {
    useToken(bilal.token);
    try {
      expect(await page({ limit: 50 })).toMatchObject({ orders: [], nextCursor: null, view: { rows: null, rowsFrom: "orders", more: null } });
    } finally {
      useToken(ayesha.token);
    }
  });
});

describe("get_sales_summary", () => {
  async function summary(args: Record<string, unknown>) {
    const reply = await callTool("get_sales_summary", args);
    expect(reply.result.isError).toBeFalsy();
    return reply.result.structuredContent as {
      totals: { orders: number; revenue: number; average_order_value: number; largest_order: number };
      groups: Record<string, unknown>[];
    };
  }

  it("totals the whole year and groups it by month like the spreadsheet", async () => {
    const s = await summary({ group_by: "month" });
    expect(s.totals.orders).toBe(245);
    expect(s.totals.revenue).toBeCloseTo(7_353_830, 2);
    expect(s.groups).toHaveLength(12);
    expect(s.groups.reduce((sum, g) => sum + (g.revenue as number), 0)).toBeCloseTo(7_353_830, 2);
  }, SLOW);

  it("agrees with answer_business_question for products and customers", async () => {
    for (const [group_by, question] of [["product", "top_products"], ["customer", "best_customers"]] as const) {
      const s = await summary({ group_by, limit: 3 });
      const q = await callTool("answer_business_question", { question, limit: 3 });
      expect(s.groups, group_by).toEqual(q.result.structuredContent.rows);
      expect(s.groups).toHaveLength(3);
    }
  }, SLOW);

  it("limits to a date range, totals and groups alike", async () => {
    const s = await summary({ group_by: "month", from: "2026-03-01", to: "2026-03-31" });
    expect(s.groups).toHaveLength(1);
    expect(s.groups[0]!.orders).toBe(s.totals.orders);
    expect(s.groups[0]!.revenue).toBeCloseTo(s.totals.revenue, 2);
  }, SLOW);

  it("rejects an unknown grouping and reversed dates", async () => {
    const unknown = await callTool("get_sales_summary", { group_by: "weather" });
    expect(unknown.error ?? unknown.result.isError).toBeTruthy();
    const reversed = await callTool("get_sales_summary", { group_by: "month", from: "2026-06-01", to: "2026-01-01" });
    expect(reversed.result.isError).toBe(true);
  });

  it("shows another company zeros, not this company's sales", async () => {
    useToken(bilal.token);
    try {
      const s = await summary({ group_by: "month" });
      expect(s.totals).toEqual({ orders: 0, revenue: 0, average_order_value: 0, largest_order: 0 });
      expect(s.groups).toEqual([]);
    } finally {
      useToken(ayesha.token);
    }
  });
});
