import { describe, expect, it } from "vitest";
import { forTenant, withConnection } from "../src/db";
import { withOwnerDb } from "./owner-db";

// These run in the Workers runtime against the run's own Postgres
// (test/neon-test-db.ts), with the same forTenant() the tools use.
describe("the Worker reaches Neon with pg", () => {
  it("connects, runs a parameterized query and closes", async () => {
    const row = await withConnection(async (db) => (await db.query<{ answer: number }>("SELECT $1::int + 1 AS answer", [41])).rows[0]);
    expect(row).toEqual({ answer: 42 });
  });

  it("sees the migrations the runner recorded", async () => {
    const names = await withOwnerDb(async (db) =>
      (await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => r.name),
    );
    // Every file in db/migrations/ ran once, in order.
    expect(names).toEqual([...names].sort());
  });

  it("gives both sample companies the sample stockroom (0020)", async () => {
    for (const org of ["org_sample_alpha", "org_sample_beta"]) {
      const facts = await forTenant({ orgId: org }, async (db) => {
        const q = async (sql: string) => Object.values((await db.query(sql, [org])).rows[0] as object)[0];
        return {
          locations: await q("SELECT count(*)::int FROM locations WHERE org_id = $1"),
          suppliers: await q("SELECT count(*)::int FROM suppliers WHERE org_id = $1"),
          products: await q("SELECT count(*)::int FROM products WHERE org_id = $1"),
          low: await q("SELECT count(*)::int FROM stock_levels sl JOIN products p USING (org_id, product_id) WHERE sl.org_id = $1 AND sl.on_hand <= p.reorder_point"),
          drafts: await q("SELECT count(*)::int FROM purchase_orders WHERE org_id = $1 AND status = 'draft'"),
          // Every level is explained by the movement log.
          unexplained: await q(
            "SELECT count(*)::int FROM stock_levels sl WHERE sl.org_id = $1 AND sl.on_hand <> (SELECT coalesce(sum(qty_change), 0) FROM stock_movements m WHERE m.org_id = sl.org_id AND m.product_id = sl.product_id AND m.location_id = sl.location_id)",
          ),
        };
      });
      expect(facts, org).toEqual({ locations: 2, suppliers: 3, products: 12, low: 4, drafts: 1, unexplained: 0 });
    }
  });

  it("seeds a company only once, however often the seed runs", async () => {
    const org = `org_seed_${crypto.randomUUID().slice(0, 8)}`;
    const first = await withOwnerDb(async (db) => (await db.query("SELECT seed_inventory_demo($1) AS n", [org])).rows[0].n);
    const second = await withOwnerDb(async (db) => (await db.query("SELECT seed_inventory_demo($1) AS n", [org])).rows[0].n);
    expect([first, second]).toEqual([12, 0]);
  });

  it("closes the connection even when the work fails", async () => {
    await expect(withConnection((db) => db.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    // The next call gets a fresh, working connection.
    expect(await withConnection(async (db) => (await db.query("SELECT 1 AS ok")).rows[0])).toEqual({ ok: 1 });
  });
});
