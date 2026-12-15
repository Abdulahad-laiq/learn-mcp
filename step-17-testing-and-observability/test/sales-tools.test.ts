import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { withOwnerDb } from "./owner-db";
import { QUESTION_NAMES } from "../src/sales/questions";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";

// The three sales tools, called through /mcp the way Claude or ChatGPT would,
// against the run's own migrated Postgres. Ayesha's company gets the demo
// sales; Bilal's company has none, and must never see Ayesha's.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

type Rows = Record<string, unknown>[];

async function ask(question: string, args: Record<string, unknown> = {}) {
  const reply = await callTool("answer_business_question", { question, ...args });
  expect(reply.result.isError).toBeFalsy();
  return reply.result.structuredContent.rows as Rows;
}

/** The same figures worked out another way: from staging.sales_1nf, not the tools' tables. */
async function independently<T>(sql: string, params: unknown[]): Promise<T[]> {
  return forTenant({ orgId: "org_demo_stockroom" }, async (db) => (await db.query(sql, params)).rows as T[]);
}

let ayesha: TestUser;
let bilal: TestUser;

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha");
  bilal = await signUpAndConnect("Bilal");
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]));
  useToken(ayesha.token);
}, SLOW);

describe("the tool list", () => {
  it("offers the three sales tools, read-only, with no SQL, company or user input", async () => {
    const { result } = await rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: { properties?: object } }[] }>(
      "tools/list",
    );
    const sales = result.tools.filter((t) => ["describe_schema", "answer_business_question", "compare_designs"].includes(t.name));
    expect(sales).toHaveLength(3);
    for (const tool of sales) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      const inputs = Object.keys(tool.inputSchema.properties ?? {});
      expect(inputs.filter((name) => /sql|query|org|company|user/i.test(name))).toEqual([]);
    }
  });
});

describe("describe_schema", () => {
  it("describes the five tables with company-scoped keys and the caller's row counts", async () => {
    const { result } = await callTool("describe_schema", {});
    const tables = result.structuredContent.tables as {
      table: string;
      rowsInYourCompany: number;
      primaryKey: string[];
      foreignKeys: { columns: string[]; references: string }[];
    }[];
    expect(tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    const orders = tables.find((t) => t.table === "orders")!;
    expect(orders.primaryKey).toEqual(["org_id", "order_id"]);
    // Step 12 added the link from an imported order to its import (migration 0013).
    expect(orders.foreignKeys).toEqual([
      { columns: ["org_id", "import_id"], references: "imports(org_id, import_id)" },
      { columns: ["org_id", "customer_id"], references: "customers(org_id, customer_id)" },
    ]);
    expect(orders.rowsInYourCompany).toBe(245);
    expect(tables.find((t) => t.table === "order_items")!.rowsInYourCompany).toBe(475);
  });

  it("can describe the flat spreadsheet too", async () => {
    const { result } = await callTool("describe_schema", { tables: ["flat_sales"] });
    const [flat] = result.structuredContent.tables as { table: string; rowsInYourCompany: number }[];
    expect(flat).toMatchObject({ table: "staging.flat_sales", rowsInYourCompany: 470 });
  });

  it("refuses a table that isn't on its list", async () => {
    const reply = await callTool("describe_schema", { tables: ["user"] });
    expect(reply.error ?? reply.result.isError).toBeTruthy();
  });
});

describe("answer_business_question", () => {
  it("answers all ten questions", async () => {
    for (const question of QUESTION_NAMES) {
      const reply = await callTool("answer_business_question", { question, from: "2026-01-01", to: "2026-12-31" });
      expect(reply.result.isError, question).toBeFalsy();
      expect(reply.result.content[0]!.text.length, question).toBeGreaterThan(0);
    }
  }, SLOW);

  it("monthly_revenue matches the spreadsheet's own figures, month by month", async () => {
    const rows = await ask("monthly_revenue");
    const expected = await independently<{ month: string; orders: number; revenue: number }>(
      `SELECT to_char(order_date, 'YYYY-MM') AS month, count(DISTINCT order_no)::int AS orders,
              round(sum(unit_price * quantity), 2)::float8 AS revenue
       FROM staging.sales_1nf WHERE org_id = 'org_demo_stockroom' GROUP BY 1 ORDER BY 1`,
      [],
    );
    expect(rows).toEqual(expected);
    expect(rows).toHaveLength(12);
    expect(rows.reduce((sum, r) => sum + (r.revenue as number), 0)).toBeCloseTo(7_353_830, 2);
  });

  it("top_products returns the requested number, biggest first, matching the spreadsheet", async () => {
    const rows = await ask("top_products", { limit: 3 });
    const expected = await independently<{ product: string; revenue: number }>(
      `SELECT product_name AS product, round(sum(unit_price * quantity), 2)::float8 AS revenue
       FROM staging.sales_1nf WHERE org_id = 'org_demo_stockroom'
       GROUP BY 1 ORDER BY revenue DESC, product LIMIT 3`,
      [],
    );
    expect(rows.map((r) => ({ product: r.product, revenue: r.revenue }))).toEqual(expected);
  });

  it("average_order_value totals the whole year", async () => {
    const [row] = await ask("average_order_value");
    expect(row).toMatchObject({ orders: 245, revenue: 7_353_830 });
    expect(row!.average_order_value).toBeCloseTo(7_353_830 / 245, 2);
  });

  it("price_changes finds the two real price rises", async () => {
    const rows = await ask("price_changes");
    expect(rows.map((r) => `${r.product} @ ${r.price_paid}`)).toEqual([
      "Basmati Rice 5kg @ 2100",
      "Basmati Rice 5kg @ 2250",
      "Black Tea 900g @ 1650",
      "Black Tea 900g @ 1790",
    ]);
  });

  it("inactive_customers and unsold_products find what the period missed", async () => {
    const quiet = await ask("inactive_customers", { from: "2026-06-01" });
    expect(quiet.map((r) => r.customer)).toContain("Sunrise Mart");
    const unsold = await ask("unsold_products", { from: "2026-06-01" });
    expect(unsold.map((r) => r.product)).toEqual(["Pure Honey 500g"]);
  });

  it("returns a recoverable error when the dates are the wrong way round", async () => {
    const reply = await callTool("answer_business_question", { question: "monthly_revenue", from: "2026-06-01", to: "2026-01-01" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/after "to"/);
  });

  it("refuses a question that isn't one of the ten", async () => {
    const reply = await callTool("answer_business_question", { question: "SELECT * FROM customers" });
    expect(reply.error ?? reply.result.isError).toBeTruthy();
  });
});

describe("compare_designs", () => {
  it("explains the customer who has two cities in the spreadsheet", async () => {
    const { result } = await callTool("compare_designs", { question: "customer_details" });
    const differences = result.structuredContent.differences as string[];
    expect(differences.join("\n")).toMatch(/Al-Madina Traders 2 cities \(Hyderabad, Karachi\)/);
    expect(differences.join("\n")).toMatch(/Gulberg Superstore 2 emails/);
    const normalized = (result.structuredContent.normalized as { rows: Rows }).rows;
    expect(normalized.find((r) => r.customer === "Al-Madina Traders")).toMatchObject({ city: "Hyderabad" });
  });

  it("shows the revenue a simple SUM over the spreadsheet loses", async () => {
    const { result } = await callTool("compare_designs", { question: "revenue_by_category" });
    const text = (result.structuredContent.differences as string[]).join("\n");
    expect(text).toMatch(/4 spreadsheet rows list several prices/);
    expect(text).toMatch(/7,353,830\.00 from the normalized tables/);
  });

  it("answers every comparison", async () => {
    for (const question of ["customer_details", "product_categories", "revenue_by_category", "product_prices"]) {
      const reply = await callTool("compare_designs", { question });
      expect(reply.result.isError, question).toBeFalsy();
      expect((reply.result.structuredContent.differences as string[]).length, question).toBeGreaterThan(0);
    }
  }, SLOW);
});

describe("tenant isolation", () => {
  it("never shows one company's sales to another", async () => {
    useToken(bilal.token);
    try {
      expect(await ask("monthly_revenue")).toEqual([]);
      expect(await ask("best_customers")).toEqual([]);
      const { result } = await callTool("describe_schema", {});
      const counts = (result.structuredContent.tables as { rowsInYourCompany: number }[]).map((t) => t.rowsInYourCompany);
      expect(counts).toEqual([0, 0, 0, 0, 0]);
      const compare = await callTool("compare_designs", { question: "customer_details" });
      expect((compare.result.structuredContent.flat as { rows: Rows }).rows).toEqual([]);
      expect((compare.result.structuredContent.normalized as { rows: Rows }).rows).toEqual([]);
    } finally {
      useToken(ayesha.token);
    }
  }, SLOW);
});
