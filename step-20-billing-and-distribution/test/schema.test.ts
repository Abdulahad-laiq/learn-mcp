import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { withOwnerDb } from "./owner-db";

// The 3NF schema from migrations 0002 to 0005, checked against the run's own
// migrated Postgres. Each test company gets a fresh ID, so test files can share
// one database.

const DEMO = "org_demo_stockroom";

/** Runs one query as a company (the demo company unless told otherwise), the way a tool would. */
async function one<T>(sql: string, params: unknown[] = [], org: string = DEMO): Promise<T> {
  return forTenant({ orgId: org }, async (db) => (await db.query(sql, params)).rows[0] as T);
}

/** Runs SQL that must fail, and returns Postgres's error code (23503 = foreign key, ...). */
async function ownerOne<T>(sql: string, params: unknown[] = []): Promise<T> {
  return withOwnerDb(async (db) => (await db.query(sql, params)).rows[0] as T);
}

type Runner = (work: (db: Client) => Promise<unknown>) => Promise<unknown>;
const asDemo: Runner = (work) => forTenant({ orgId: DEMO }, work);
const asCompany = (org: string): Runner => (work) => forTenant({ orgId: org }, work);

async function sqlErrorCode(work: (db: Client) => Promise<unknown>, run: Runner = asDemo): Promise<string> {
  try {
    await run(work);
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error("expected the statement to be refused");
}

describe("the normalized demo data", () => {
  it("has each fact once", async () => {
    const counts = await one(`
      SELECT (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
             (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
             (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
             (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
             (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`, [DEMO]);
    // 470 spreadsheet rows, 4 of them holding 9 products between them: 475 lines.
    expect(counts).toEqual({ categories: 5, customers: 11, products: 13, orders: 245, order_items: 475 });
  });

  it("settles the contradictions the spreadsheet had", async () => {
    const customers = await forTenant({ orgId: DEMO }, async (db) =>
      (await db.query("SELECT name, email, city FROM customers WHERE org_id = $1 AND name IN ('Al-Madina Traders', 'Gulberg Superstore') ORDER BY name", [DEMO])).rows,
    );
    expect(customers).toEqual([
      { name: "Al-Madina Traders", email: "orders@almadina.pk", city: "Hyderabad" },
      { name: "Gulberg Superstore", email: "accounts@gulbergsuperstore.pk", city: "Lahore" },
    ]);
    const tea = await one(
      "SELECT c.name AS category FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id WHERE p.org_id = $1 AND p.name = 'Black Tea 900g'",
      [DEMO],
    );
    expect(tea).toEqual({ category: "Beverages" });
  });

  it("keeps the price each order paid (the copy on purpose)", async () => {
    const rice = await one<{ list_price: string; prices_paid: string[] }>(
      `SELECT p.list_price, array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS prices_paid
       FROM products p JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
       WHERE p.org_id = $1 AND p.name = 'Basmati Rice 5kg' GROUP BY p.list_price`, [DEMO]);
    expect(rice).toEqual({ list_price: "2250.00", prices_paid: ["2100.00", "2250.00"] });
  });

  it("loses no revenue on the way from the spreadsheet", async () => {
    const totals = await one(`
      SELECT (SELECT sum(unit_price * quantity) FROM staging.sales_1nf WHERE org_id = $1)::text AS flat,
             (SELECT sum(unit_price * quantity) FROM order_items      WHERE org_id = $1)::text AS normalized`, [DEMO]);
    expect(totals).toEqual({ flat: "7353830.00", normalized: "7353830.00" });
  });
});

describe("copying the demo data into a company", () => {
  const org = `org_test_${crypto.randomUUID()}`;
  let firstCopy: number;

  beforeAll(async () => {
    firstCopy = (await ownerOne<{ copied: number }>("SELECT staging.copy_demo_sales($1) AS copied", [org])).copied;
  });

  it("copies every order line, and copying again adds nothing", async () => {
    expect(firstCopy).toBe(475);
    expect(await ownerOne("SELECT staging.copy_demo_sales($1) AS copied", [org])).toEqual({ copied: 0 });
    expect(await one("SELECT count(*)::int AS lines FROM order_items WHERE org_id = $1", [org], org)).toEqual({ lines: 475 });
  });

  it("refuses the demo company itself as the target", async () => {
    expect(await sqlErrorCode((db) => db.query("SELECT staging.copy_demo_sales($1)", [DEMO]), withOwnerDb)).toBe("P0001");
  });

  it("refuses an order that points at another company's customer", async () => {
    const demoCustomer = await one<{ customer_id: number }>("SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1", [DEMO]);
    const code = await sqlErrorCode((db) =>
      db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-X1', $2, '2026-12-01')", [
        org,
        demoCustomer.customer_id,
      ]),
      asCompany(org),
    );
    expect(code).toBe("23503"); // foreign_key_violation: (org_id, customer_id) has no match
  });

  it("enforces NOT NULL, CHECK and UNIQUE", async () => {
    const order = await one<{ order_id: number; product_id: number }>(
      "SELECT order_id, product_id FROM order_items WHERE org_id = $1 LIMIT 1",
      [org],
      org,
    );
    // A second line for the same product on the same order (primary key).
    expect(
      await sqlErrorCode((db) =>
        db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 100)", [
          org,
          order.order_id,
          order.product_id,
        ]),
        asCompany(org),
      ),
    ).toBe("23505");
    // A quantity of zero.
    expect(
      await sqlErrorCode((db) =>
        db.query("UPDATE order_items SET quantity = 0 WHERE org_id = $1 AND order_id = $2", [org, order.order_id]),
        asCompany(org),
      ),
    ).toBe("23514");
    // A customer with no email.
    expect(
      await sqlErrorCode((db) => db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'No Email', NULL, 'Lahore')", [org]), asCompany(org)),
    ).toBe("23502");
    // An order number used twice in one company.
    expect(
      await sqlErrorCode((db) =>
        db.query("INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT org_id, order_no, customer_id, order_date FROM orders WHERE org_id = $1 LIMIT 1", [org]),
        asCompany(org),
      ),
    ).toBe("23505");
  });

  it("no longer loses a customer when their only order is deleted", async () => {
    // Delete inside the transaction, look, then throw to roll the delete back.
    class Undo {
      constructor(readonly seen: unknown) {}
    }
    const left = await forTenant({ orgId: org }, async (db) => {
      await db.query("DELETE FROM orders WHERE org_id = $1 AND order_no = 'SO-2005'", [org]);
      const seen = (await db.query("SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1 AND name = 'Sunrise Mart') AS customer, (SELECT count(*)::int FROM products WHERE org_id = $1 AND name = 'Pure Honey 500g') AS product, (SELECT count(*)::int FROM orders WHERE org_id = $1 AND order_no = 'SO-2005') AS order", [org])).rows[0];
      throw new Undo(seen);
    }).catch((error: unknown) => {
      if (error instanceof Undo) return error.seen;
      throw error;
    });
    expect(left).toEqual({ customer: 1, product: 1, order: 0 });
  });
});
