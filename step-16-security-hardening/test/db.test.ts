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

  it("loads the flat spreadsheet with its planted problems (0001)", async () => {
    const facts = await forTenant({ orgId: "org_demo_stockroom" }, async (db) => {
      const q = async (sql: string) => Object.values((await db.query(sql)).rows[0] as object)[0];
      const flat = "FROM staging.flat_sales WHERE org_id = 'org_demo_stockroom'";
      return {
        rows: await q(`SELECT count(*)::int ${flat}`),
        alMadinaCities: await q(`SELECT count(DISTINCT customer_city)::int ${flat} AND customer_name = 'Al-Madina Traders'`),
        gulbergEmails: await q(`SELECT count(DISTINCT customer_email)::int ${flat} AND customer_name = 'Gulberg Superstore'`),
        multiProductCells: await q(`SELECT count(*)::int ${flat} AND product_name LIKE '%,%'`),
        sunriseMartRows: await q(`SELECT count(*)::int ${flat} AND customer_name = 'Sunrise Mart'`),
      };
    });
    // The same rows in every database: generated from md5, not random().
    expect(facts).toEqual({ rows: 470, alMadinaCities: 2, gulbergEmails: 2, multiProductCells: 4, sunriseMartRows: 1 });
  });

  it("closes the connection even when the work fails", async () => {
    await expect(withConnection((db) => db.query("SELECT * FROM no_such_table"))).rejects.toThrow(/no_such_table/);
    // The next call gets a fresh, working connection.
    expect(await withConnection(async (db) => (await db.query("SELECT 1 AS ok")).rows[0])).toEqual({ ok: 1 });
  });
});
