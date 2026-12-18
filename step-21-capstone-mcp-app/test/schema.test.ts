import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { withOwnerDb } from "./owner-db";

// Stockroom Inventory's 3NF schema (migration 0020), checked against the run's
// own migrated Postgres: each fact is stored once, the company is part of every
// key and foreign key, and the constraints refuse impossible rows. Each test
// company gets a fresh ID, so test files can share one database.

/** Runs SQL as a company the way a tool would, and returns Postgres's error code (23503 = foreign key, ...). */
async function sqlErrorCode(org: string, work: (db: Client) => Promise<unknown>): Promise<string> {
  try {
    await forTenant({ orgId: org }, work);
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error("expected the statement to be refused");
}

const org = `org_schema_${crypto.randomUUID().slice(0, 8)}`;
const other = `org_schema_${crypto.randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  await withOwnerDb(async (db) => {
    await db.query("SELECT seed_inventory_demo($1)", [org]);
    await db.query("SELECT seed_inventory_demo($1)", [other]);
  });
});

/** IDs of one company's rows, read as that company. */
async function ids(company: string) {
  return forTenant({ orgId: company }, async (db) => ({
    product: (await db.query("SELECT product_id FROM products WHERE org_id = $1 AND sku = 'SG-1K'", [company])).rows[0].product_id as number,
    location: (await db.query("SELECT location_id FROM locations WHERE org_id = $1 AND name = 'Main stockroom'", [company])).rows[0].location_id as number,
    supplier: (await db.query("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = 'Indus Foods'", [company])).rows[0].supplier_id as number,
    po: (await db.query("SELECT po_id FROM purchase_orders WHERE org_id = $1 AND po_no = 'PO-1001'", [company])).rows[0].po_id as number,
  }));
}

describe("the company is part of every key", () => {
  it("refuses a stock level, a product or a purchase order line that points at another company's row", async () => {
    const mine = await ids(org);
    const theirs = await ids(other);
    // 23503 = foreign_key_violation: (org_id, product_id) has no match in my company.
    expect(await sqlErrorCode(org, (db) => db.query("INSERT INTO stock_levels (org_id, product_id, location_id, on_hand) VALUES ($1, $2, $3, 1)", [org, theirs.product, mine.location]))).toBe("23503");
    expect(await sqlErrorCode(org, (db) => db.query("UPDATE products SET preferred_supplier_id = $2 WHERE org_id = $1 AND sku = 'SG-1K'", [org, theirs.supplier]))).toBe("23503");
    expect(await sqlErrorCode(org, (db) => db.query("INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost) VALUES ($1, $2, $3, 1, 1)", [org, mine.po, theirs.product]))).toBe("23503");
  });

  it("lets two companies use the same SKU, supplier name and purchase order number", async () => {
    const both = await withOwnerDb(async (db) => (await db.query("SELECT count(DISTINCT org_id)::int AS n FROM purchase_orders WHERE po_no = 'PO-1001' AND org_id = ANY($1)", [[org, other]])).rows[0].n);
    expect(both).toBe(2);
  });
});

describe("the constraints", () => {
  it("refuse a duplicate SKU, a bad SKU, a negative stock level and a zero movement", async () => {
    const mine = await ids(org);
    expect(await sqlErrorCode(org, (db) => db.query("INSERT INTO products (org_id, sku, name, unit_cost) VALUES ($1, 'SG-1K', 'Another Sugar', 1)", [org]))).toBe("23505");
    expect(await sqlErrorCode(org, (db) => db.query("INSERT INTO products (org_id, sku, name, unit_cost) VALUES ($1, 'bad sku', 'Bad', 1)", [org]))).toBe("23514");
    expect(await sqlErrorCode(org, (db) => db.query("UPDATE stock_levels SET on_hand = -1 WHERE org_id = $1", [org]))).toBe("23514");
    expect(
      await sqlErrorCode(org, (db) =>
        db.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty_change, reason, created_by, idempotency_key) VALUES ($1, $2, $3, 0, 'adjusted', 'test', 'zero-move-1')", [org, mine.product, mine.location]),
      ),
    ).toBe("23514");
  });

  it("refuse a movement reason or purchase order status outside the fixed set", async () => {
    const mine = await ids(org);
    expect(
      await sqlErrorCode(org, (db) =>
        db.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty_change, reason, created_by, idempotency_key) VALUES ($1, $2, $3, 1, 'stolen', 'test', 'bad-reason-1')", [org, mine.product, mine.location]),
      ),
    ).toBe("23514");
    expect(await sqlErrorCode(org, (db) => db.query("UPDATE purchase_orders SET status = 'lost' WHERE org_id = $1", [org]))).toBe("23514");
  });

  it("refuse an approved purchase order that names no approver", async () => {
    expect(await sqlErrorCode(org, (db) => db.query("UPDATE purchase_orders SET status = 'approved' WHERE org_id = $1 AND po_no = 'PO-1001'", [org]))).toBe("23514");
  });

  it("refuse the same idempotency key twice in one company", async () => {
    const mine = await ids(org);
    const insert = (db: Client) =>
      db.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty_change, reason, created_by, idempotency_key) VALUES ($1, $2, $3, 1, 'received', 'test', 'same-key-1')", [org, mine.product, mine.location]);
    await forTenant({ orgId: org }, insert);
    expect(await sqlErrorCode(org, insert)).toBe("23505");
  });
});

describe("the purchase order keeps the cost it was ordered at (the copy on purpose)", () => {
  it("doesn't change an order line when the product's cost changes later", async () => {
    const before = await forTenant({ orgId: org }, async (db) =>
      (await db.query("SELECT pl.unit_cost::text FROM purchase_order_lines pl JOIN purchase_orders po USING (org_id, po_id) WHERE po.org_id = $1 AND po.po_no = 'PO-1001'", [org])).rows,
    );
    await forTenant({ orgId: org }, (db) => db.query("UPDATE products SET unit_cost = unit_cost + 100 WHERE org_id = $1 AND sku = 'MJ-12'", [org]));
    const after = await forTenant({ orgId: org }, async (db) =>
      (await db.query("SELECT pl.unit_cost::text FROM purchase_order_lines pl JOIN purchase_orders po USING (org_id, po_id) WHERE po.org_id = $1 AND po.po_no = 'PO-1001'", [org])).rows,
    );
    expect(after).toEqual(before);
    expect(before).toEqual([{ unit_cost: "2100.00" }]);
  });
});
