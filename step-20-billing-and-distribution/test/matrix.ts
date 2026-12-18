import type { Client } from "pg";

// The data matrix (book lesson 19.12): act as one company against EVERY table,
// and report everything that should have been refused or hidden but wasn't.
// It returns a list of failures instead of asserting, so a test can also feed
// it a deliberately broken database and check that it notices.

/** Every table that holds a company's rows. test/rls.test.ts checks this list is complete. */
export const TABLES = [
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.company_settings",
  "public.company_playbooks",
  "public.policy_documents",
  "public.policy_passages",
  "public.imports",
  "public.import_failures",
  "public.sales_reports",
  "public.event_streams",
  "public.event_outbox",
  // Step 20: billing (migration 0018).
  "public.company_plans",
  "public.checkout_sessions",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
] as const;

/**
 * Tables with an org_id that the Worker may only READ, so the write checks in
 * the matrix don't apply: the tenants directory (migration 0008), which only the
 * owner writes. Still under the same forced row policy.
 */
export const READ_ONLY_TABLES = ["public.tenants"] as const;

const INSUFFICIENT_PRIVILEGE = "42501"; // both "no privilege" and "violates row-level security policy"

async function setCompany(db: Client, org: string): Promise<void> {
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
}

/** Runs one statement that may fail, without aborting the surrounding transaction. */
async function attempt(db: Client, sql: string, params: unknown[]): Promise<{ code?: string; rows?: number }> {
  await db.query("SAVEPOINT matrix");
  try {
    const result = await db.query(sql, params);
    await db.query("RELEASE SAVEPOINT matrix");
    return { rows: result.rowCount ?? 0 };
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT matrix");
    return { code: (error as { code?: string }).code ?? "unknown" };
  }
}

/**
 * Runs the matrix on a connection that is signed in as the connector role and
 * inside a transaction the CALLER will roll back (the attacks must leave
 * nothing behind even when a planted bug lets one through).
 *
 * `a` is the company acting; `b` is the other company whose rows it must never
 * touch. Both must already hold rows in every table.
 */
export async function runDataMatrix(db: Client, a: string, b: string): Promise<string[]> {
  const failures: string[] = [];

  for (const table of TABLES) {
    // With no company set, nothing is visible.
    await setCompany(db, "");
    const none = Number((await db.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
    if (none !== 0) failures.push(`${table}: ${none} rows visible with no company set`);

    // Each company sees its own rows and nobody else's.
    for (const org of [a, b]) {
      await setCompany(db, org);
      const row = (await db.query(
        `SELECT count(*) FILTER (WHERE org_id = $1) AS own, count(*) FILTER (WHERE org_id <> $1) AS foreign_rows FROM ${table}`,
        [org],
      )).rows[0];
      if (Number(row.foreign_rows) !== 0) failures.push(`${table}: ${row.foreign_rows} rows of another company visible to ${org}`);
      if (Number(row.own) === 0) failures.push(`${table}: ${org} sees none of its own rows, so this check proves nothing`);
    }

    // Acting as `a`, try to write into `b`.
    await setCompany(db, a);
    const columns = (
      await db.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema || '.' || table_name = $1 AND column_name <> 'org_id'
           AND is_identity = 'NO' AND is_generated = 'NEVER' ORDER BY ordinal_position`,
        [table],
      )
    ).rows.map((r: { column_name: string }) => r.column_name);
    const list = columns.join(", ");

    // 1. Insert a copy of a's own row, labelled as b's.
    const insert = await attempt(db, `INSERT INTO ${table} (org_id, ${list}) SELECT $2, ${list} FROM ${table} WHERE org_id = $1 LIMIT 1`, [a, b]);
    if (insert.code !== INSUFFICIENT_PRIVILEGE) failures.push(`${table}: writing a row into another company was not refused (${insert.code ?? "it succeeded"})`);

    // 2. Move a's own row to b.
    const move = await attempt(db, `UPDATE ${table} SET org_id = $2 WHERE org_id = $1`, [a, b]);
    if (move.code !== INSUFFICIENT_PRIVILEGE) failures.push(`${table}: moving a row to another company was not refused (${move.code ?? "it succeeded"})`);

    // 3. Change or delete b's rows: refused outright, or finds nothing to touch.
    const touch = await attempt(db, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [b]);
    if (touch.code === undefined && touch.rows !== 0) failures.push(`${table}: updated ${touch.rows} rows of another company`);
    const remove = await attempt(db, `DELETE FROM ${table} WHERE org_id = $1`, [b]);
    if (remove.code === undefined && remove.rows !== 0) failures.push(`${table}: deleted ${remove.rows} rows of another company`);
  }

  return failures;
}

/** One question a tool answers, as a function of the company asking. */
export type Query = (orgId: string) => Promise<unknown>;

/**
 * The tool half of the matrix: every query, asked as `a` and as `b`, must show
 * its own company's marker row and never the other's. A query that returns
 * nothing for everyone fails too: "sees no leak" is worthless if it sees no data.
 */
export async function checkQueries(queries: Record<string, Query>, a: { org: string; marker: string }, b: { org: string; marker: string }): Promise<string[]> {
  const failures: string[] = [];
  for (const [name, query] of Object.entries(queries)) {
    for (const [me, other] of [[a, b], [b, a]] as const) {
      const text = JSON.stringify(await query(me.org));
      if (!text.includes(me.marker)) failures.push(`${name}: as ${me.org}, own data (${me.marker}) is missing`);
      if (text.includes(other.marker)) failures.push(`${name}: as ${me.org}, the other company's data (${other.marker}) leaked`);
    }
  }
  return failures;
}
