import { describe, expect, it, beforeAll } from "vitest";
import type { Client } from "pg";
import { forTenant, withConnection } from "../src/db";
import { listSuppliers } from "../src/inventory/queries";
import { checkQueries, READ_ONLY_TABLES, runDataMatrix, TABLES } from "./matrix";
import { withOwnerDb } from "./owner-db";
import { seed } from "./seed";

// Row-level security, proved from the database up (book lessons 19.8 to 19.12).
// Two companies, A and B, both fully seeded, each with a marker row of its own.

const A = `org_rls_a_${crypto.randomUUID().slice(0, 8)}`;
const B = `org_rls_b_${crypto.randomUUID().slice(0, 8)}`;
const MARK_A = "Alpha Only Traders";
const MARK_B = "Beta Only Traders";

beforeAll(async () => {
  await seed(A, MARK_A);
  await seed(B, MARK_B);
}, 120_000);

/** Runs `fn` as the connector role with the planted DDL applied, then always rolls everything back. */
async function inPlantedDatabase<T>(ddl: string[], fn: (db: Client) => Promise<T>): Promise<T> {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      // The owner may not switch to the connector role unless it is told it may;
      // this grant lives only inside this transaction.
      await db.query("GRANT stockroom_app TO CURRENT_USER WITH SET TRUE");
      for (const statement of ddl) await db.query(statement);
      await db.query("SET LOCAL ROLE stockroom_app");
      return await fn(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

describe("the policies", () => {
  it("cover every table with an org_id column, forced, for all roles, with USING and WITH CHECK", async () => {
    const tables = await withOwnerDb(
      async (db) =>
        (
          await db.query(`
            SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                   (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid
                      AND p.polroles = '{0}'                         -- 0 = PUBLIC: all roles
                      AND pg_get_expr(p.polqual, p.polrelid) LIKE '%app.tenant_id%'
                      AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.tenant_id%'
                      AND p.polcmd = '*') AS policies
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
              AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
            ORDER BY 1`)
        ).rows as { name: string; enabled: boolean; forced: boolean; policies: number }[],
    );
    expect(tables.map((t) => t.name)).toEqual([...TABLES, ...READ_ONLY_TABLES].sort());
    for (const t of tables) expect(t, t.name).toMatchObject({ enabled: true, forced: true, policies: 1 });
  });

  it("show a query with no company set nothing, in every table", async () => {
    for (const table of [...TABLES, ...READ_ONLY_TABLES]) {
      const n = await withConnection(async (db) => Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n));
      expect(n, table).toBe(0);
    }
  });

  it("forTenant sets the company for one transaction only, and refuses an empty one", async () => {
    const inside = await forTenant({ orgId: A }, async (db) => (await db.query("SELECT current_setting('app.tenant_id', true) AS org")).rows[0].org);
    expect(inside).toBe(A);
    // The same connection, afterwards or for the next request, has no company.
    const after = await withConnection(async (db) => (await db.query("SELECT coalesce(current_setting('app.tenant_id', true), '') AS org")).rows[0].org);
    expect(after).toBe("");
    await expect(forTenant({ orgId: "" }, async () => 1)).rejects.toThrow(/needs a company/);
    await expect(forTenant({ orgId: "   " }, async () => 1)).rejects.toThrow(/needs a company/);
  });

  it("forTenant takes the company as a parameter, so quotes in it are just text", async () => {
    const org = "x'; DROP TABLE purchase_orders; --";
    const seen = await forTenant({ orgId: org }, async (db) => (await db.query("SELECT current_setting('app.tenant_id', true) AS org, (SELECT count(*)::int FROM purchase_orders) AS orders")).rows[0]);
    expect(seen).toEqual({ org, orders: 0 });
  });
});

// Step 17: each matrix run makes several round trips to Neon per table, and
// with 20 or more tables a run took 35 to 60 seconds in the full suite, so
// 60 s timed out at random (a different test each run). The check is the same;
// only the time allowed grew.
const MATRIX_TIMEOUT = 180_000;

describe("the data matrix: company A against every table", () => {
  it("finds nothing wrong with the real database", async () => {
    const failures = await inPlantedDatabase([], (db) => runDataMatrix(db, A, B));
    expect(failures).toEqual([]);
  }, MATRIX_TIMEOUT);

  it("PLANTED BUG 1: a policy whose WITH CHECK is true lets A write into B, and the matrix catches it", async () => {
    // Reads are still safe (USING is intact), so reading tests would stay green.
    // Only an attempt to WRITE into another company shows the hole.
    const failures = await inPlantedDatabase(
      ["ALTER POLICY tenant_isolation ON public.purchase_orders WITH CHECK (true)"],
      (db) => runDataMatrix(db, A, B),
    );
    expect(failures.some((f) => f.startsWith("public.purchase_orders:") && /writing a row into another company/.test(f))).toBe(true);
    // ...and only that table is blamed.
    expect(failures.filter((f) => !f.startsWith("public.purchase_orders:"))).toEqual([]);
  }, MATRIX_TIMEOUT);

  it("PLANTED BUG 1b: a policy with no company check on USING is caught too", async () => {
    const failures = await inPlantedDatabase(
      ["ALTER POLICY tenant_isolation ON public.suppliers USING (true)"],
      (db) => runDataMatrix(db, A, B),
    );
    expect(failures.some((f) => f.startsWith("public.suppliers:") && /another company visible/.test(f))).toBe(true);
  }, MATRIX_TIMEOUT);

  it("a table that forgot ENABLE ROW LEVEL SECURITY is caught", async () => {
    const failures = await inPlantedDatabase(["ALTER TABLE public.products DISABLE ROW LEVEL SECURITY"], (db) => runDataMatrix(db, A, B));
    expect(failures.some((f) => f.startsWith("public.products:"))).toBe(true);
  }, MATRIX_TIMEOUT);
});

describe("the tool queries, asked as A and as B", () => {
  const real = {
    list_suppliers: (org: string) => forTenant({ orgId: org }, (db) => listSuppliers(db, org)),
  };
  const sides = { a: { org: A, marker: MARK_A }, b: { org: B, marker: MARK_B } };

  it("the real queries show each company only its own marker", async () => {
    expect(await checkQueries(real, sides.a, sides.b)).toEqual([]);
  });

  it("PLANTED BUG 2: a query run outside forTenant sees nothing, and the matrix catches it", async () => {
    // The shape of the mistake: a helper that opens a connection directly,
    // so no company is ever set. The database fails closed (no rows, no leak),
    // and the matrix notices because the company's own data is missing.
    const buggy = {
      list_suppliers: (org: string) => withConnection((db) => listSuppliers(db, org)),
    };
    const failures = await checkQueries(buggy, sides.a, sides.b);
    expect(failures).toEqual([
      `list_suppliers: as ${A}, own data (${MARK_A}) is missing`,
      `list_suppliers: as ${B}, own data (${MARK_B}) is missing`,
    ]);
  });

  it("PLANTED BUG 3: a query with no org_id filter, inside forTenant, is NOT caught by the matrix", async () => {
    // Row-level security still hides the other company's rows, so every answer
    // looks right. The matrix has no way to see the missing filter. The
    // org_id filter in every query of src/inventory/queries.ts is the second wall.
    const noFilter = {
      suppliers: (org: string) =>
        forTenant({ orgId: org }, async (db) => (await db.query("SELECT name FROM suppliers ORDER BY name")).rows),
    };
    expect(await checkQueries(noFilter, sides.a, sides.b)).toEqual([]);
  });
});
