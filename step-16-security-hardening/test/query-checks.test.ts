import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { COMPARISONS } from "../src/sales/compare";
import { LIST_ORDERS_SQL } from "../src/sales/orders";
import { QUESTIONS } from "../src/sales/questions";
import { withOwnerDb } from "./owner-db";

// Two checks of the queries THEMSELVES, for the bug the data matrix cannot see:
// a query with no `org_id` in its WHERE clause. Row-level security still hides
// the other company's rows, so every result looks right; the missing filter is
// a bug waiting for the day a policy is wrong or a role bypasses it.
//
//   Check 1, by reading:  every business query must filter on the company ($1).
//   Check 2, by running:  run each query as a role that BYPASSES row-level
//                         security, so nothing hides the other company's rows,
//                         and compare with the same query under row-level
//                         security. A query that relied on the policy to do its
//                         filtering gives a different answer, and fails.

const A = `org_qc_a_${crypto.randomUUID().slice(0, 8)}`;
const B = `org_qc_b_${crypto.randomUUID().slice(0, 8)}`;

// ---- Check 1: reading ------------------------------------------------------

/**
 * The server's source files as text. Tests run inside the Workers runtime,
 * which cannot read the project folder, so Vite reads them at build time.
 */
const SOURCES = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

const BUSINESS_TABLE =
  /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:(?:public|staging)\.)?(?:categories|customers|products|orders|order_items|flat_sales|sales_1nf|orders_2nf|products_2nf|order_lines_2nf|\$\{table\}|\$\{schema\}\.\$\{table\})\b/i;

/** SELECT, UPDATE and DELETE must say `org_id = $n`; INSERT must list org_id as a column. */
export function statementsMissingOrgFilter(statements: { name: string; sql: string }[]): string[] {
  return statements
    .filter(({ sql }) => {
      if (/^\s*INSERT\s+INTO\b/i.test(sql)) return !/INSERT\s+INTO\s+\S+\s*\(\s*org_id\b/i.test(sql);
      return !/\borg_id\s*=\s*\$\d/.test(sql);
    })
    .map(({ name }) => name);
}

/** The SQL statements written inline in a source file: string literals that name a business table. */
function sqlLiterals(file: string, text: string): { name: string; sql: string }[] {
  const literals = text.match(/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g) ?? [];
  return literals
    .filter((sql) => /\b(?:SELECT|INSERT INTO|UPDATE|DELETE FROM)\b/.test(sql) && BUSINESS_TABLE.test(sql))
    // Drop the quote that delimits the literal, so "INSERT INTO ..." starts with INSERT.
    .map((literal) => literal.slice(1, -1))
    .map((sql) => ({ name: `${file}: ${sql.replace(/\s+/g, " ").slice(0, 70)}…`, sql }));
}

/** Every statement the tools run, fully assembled (the shared pieces like LINES are already in). */
const registry: { name: string; sql: string; params: unknown[] }[] = [
  ...Object.entries(QUESTIONS).map(([name, q]) => ({
    name: `question ${name}`,
    sql: q.sql,
    // inactive_customers and unsold_products list what the period MISSED, so give them a period with no sales at all.
    params: (org: string) => [
      org,
      ...(["inactive_customers", "unsold_products"].includes(name) ? ["2027-01-01", "2027-12-31"] : ["-infinity", "infinity"]),
      ...(q.ranked ? [50] : []),
    ],
  })),
  ...Object.entries(COMPARISONS).flatMap(([name, c]) => [
    { name: `comparison ${name} (flat)`, sql: c.flatSql, params: (org: string) => [org] },
    { name: `comparison ${name} (normalized)`, sql: c.normalizedSql, params: (org: string) => [org] },
  ]),
  { name: "list_orders", sql: LIST_ORDERS_SQL, params: (org: string) => [org, "-infinity", "infinity", null, null, null, null, 51] },
].map((q) => ({ name: q.name, sql: q.sql, params: q.params as unknown as unknown[] }));

describe("check 1: every query filters on the company", () => {
  const assembled = [
    ...Object.entries(QUESTIONS).map(([name, q]) => ({ name: `question ${name}`, sql: q.sql })),
    ...Object.entries(COMPARISONS).flatMap(([name, c]) => [
      { name: `comparison ${name} (flat)`, sql: c.flatSql },
      { name: `comparison ${name} (normalized)`, sql: c.normalizedSql },
    ]),
    { name: "list_orders", sql: LIST_ORDERS_SQL },
  ];

  it("holds for every assembled statement and every inline statement in src/", () => {
    // questions.ts, compare.ts and orders.ts build each statement from shared pieces
    // (LINES, IN_PERIOD), so only the assembled statements above can be judged:
    // they are in `assembled`. Every other file writes its statements out whole.
    const assembledIn = /\/sales\/(questions|compare|orders)\.ts$/;
    const inline = Object.entries(SOURCES)
      .filter(([file]) => !assembledIn.test(file))
      .flatMap(([file, text]) => sqlLiterals(file, text));
    expect(inline.length).toBeGreaterThan(3); // the scan really found the SQL
    expect(statementsMissingOrgFilter([...assembled, ...inline])).toEqual([]);
  });

  it("PLANTED BUG 3: flags a query that forgot its org_id filter", () => {
    const bug = { name: "customers_without_filter", sql: "SELECT name, city FROM customers ORDER BY name" };
    const fine = { name: "customers_with_filter", sql: "SELECT name, city FROM customers WHERE org_id = $1 ORDER BY name" };
    const insertNoOrg = { name: "insert_without_org", sql: "INSERT INTO customers (name, email) VALUES ($1, $2)" };
    expect(statementsMissingOrgFilter([bug, fine, insertNoOrg])).toEqual(["customers_without_filter", "insert_without_org"]);
    // And the scanner would find such a statement in a source file:
    expect(BUSINESS_TABLE.test(bug.sql)).toBe(true);
  });
});

// ---- Check 2: running ------------------------------------------------------

async function bypassRls(): Promise<boolean> {
  return withOwnerDb(async (db) => (await db.query("SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user")).rows[0].bypass);
}

/** Rows as a sorted list of JSON strings, so row order does not matter. */
function canon(rows: unknown[]): string[] {
  return rows.map((r) => JSON.stringify(r)).sort();
}

/** Runs the statement twice, as company `a`: once through row-level security, once with it bypassed. Returns the two row sets. */
async function bothWays(sql: string, params: unknown[], a: string): Promise<{ underRls: string[]; bypassed: string[] }> {
  const underRls = canon(await forTenant({ orgId: a }, async (db) => (await db.query(sql, params)).rows));
  // The owner role bypasses row-level security here (see 0007), and sets no company.
  const bypassed = canon(await withOwnerDb(async (db) => (await db.query(sql, params)).rows));
  return { underRls, bypassed };
}

describe("check 2: the same queries with row-level security bypassed", () => {
  beforeAll(async () => {
    // Both companies hold the same demo data, so a query without a filter has plenty to mix up.
    for (const org of [A, B]) await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [org]));
  }, 120_000);

  it("needs a role that really bypasses row-level security, or it proves nothing", async () => {
    expect(await bypassRls()).toBe(true);
  });

  for (const q of registry) {
    it(`gives company A the same answer either way: ${q.name}`, async () => {
      const { underRls, bypassed } = await bothWays(q.sql, (q.params as unknown as (org: string) => unknown[])(A), A);
      expect(underRls.length, "the query returned nothing, so the comparison is vacuous").toBeGreaterThan(0);
      expect(bypassed).toEqual(underRls);
    }, 90_000);
  }

  it("PLANTED BUG 3: a query with no org_id filter gives a different answer once the policy is out of the way", async () => {
    const sql = "SELECT name, city FROM customers ORDER BY name";
    const { underRls, bypassed } = await bothWays(sql, [], A);
    expect(underRls).toHaveLength(11); // under row-level security it looks fine: A's 11 customers
    expect(bypassed.length).toBeGreaterThan(22); // without it, every company's: the filter was never there
    expect(bypassed).not.toEqual(underRls);
  });
});
