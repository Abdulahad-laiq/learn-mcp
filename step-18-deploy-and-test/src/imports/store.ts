import type { Client } from "pg";
import type { ImportBatchMessage } from "./messages";

// Step 12: the Neon side of an import (migration 0013). Every function takes
// the transaction's `db` from forTenant(), so row-level security already
// limits it to one company; the org_id in each query says so explicitly too.
//
// Idempotency, because a queue delivers each message at least once:
//   - an order is inserted with (import_id, import_ref), which is UNIQUE, and
//     an order already there is skipped, so a redelivered batch adds nothing;
//   - a failure is keyed by (import_id, row_number) and inserted with
//     ON CONFLICT DO NOTHING, so recording it twice changes nothing;
//   - progress is counted from those rows, never kept in a counter we add to.

type Order = ImportBatchMessage["orders"][number];
type Row = Order["rows"][number];

export interface ImportRecord {
  import_id: string;
  created_by: string;
  rows_total: number;
  orders_total: number;
  batches_total: number;
  status: "queued" | "refused";
  refused_reason: string | null;
  created_at: string;
}

export interface Failure {
  row: number;
  orderRef: string;
  /** A short code, such as unknown_customer (see the migration). */
  problem: string;
  reason: string;
}

const UNIQUE_VIOLATION = "23505";
const MAX_REASON = 300;
/** Two orders written at the same moment can pick the same SO- number; the loser tries again. */
const MAX_NUMBER_ATTEMPTS = 4;

/** Records a new import, before any of its messages is sent. */
export async function insertImport(
  db: Client,
  orgId: string,
  input: { importId: string; createdBy: string; rowsTotal: number; ordersTotal: number; batchesTotal: number },
): Promise<void> {
  await db.query(
    `INSERT INTO imports (org_id, import_id, created_by, rows_total, orders_total, batches_total)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orgId, input.importId, input.createdBy, input.rowsTotal, input.ordersTotal, input.batchesTotal],
  );
}

/** The import, if it exists in this company. */
export async function loadImport(db: Client, orgId: string, importId: string): Promise<ImportRecord | undefined> {
  const { rows } = await db.query<ImportRecord>(
    `SELECT import_id::text, created_by, rows_total, orders_total, batches_total, status, refused_reason, created_at::text
     FROM imports WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  return rows[0];
}

/** Stops the import: no batch is written after this. Only the first reason is kept. */
export async function refuseImport(db: Client, orgId: string, importId: string, reason: string): Promise<void> {
  await db.query(
    "UPDATE imports SET status = 'refused', refused_reason = $3 WHERE org_id = $1 AND import_id = $2 AND status = 'queued'",
    [orgId, importId, reason.slice(0, MAX_REASON)],
  );
}

/** Records failed rows; a row already recorded keeps its first reason. */
export async function recordFailures(db: Client, orgId: string, importId: string, failures: Failure[]): Promise<void> {
  if (failures.length === 0) return;
  await db.query(
    `INSERT INTO import_failures (org_id, import_id, row_number, order_ref, problem, reason)
     SELECT $1, $2, f.row_number, f.order_ref, f.problem, f.reason
     FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS f(row_number, order_ref, problem, reason)
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [
      orgId,
      importId,
      failures.map((f) => f.row),
      failures.map((f) => f.orderRef.slice(0, 50)),
      failures.map((f) => f.problem),
      failures.map((f) => f.reason.slice(0, MAX_REASON)),
    ],
  );
}

/** The refs among `orders` that this import has already written. */
async function importedRefs(db: Client, orgId: string, importId: string, orders: Order[]): Promise<Set<string>> {
  const { rows } = await db.query<{ import_ref: string }>(
    "SELECT import_ref FROM orders WHERE org_id = $1 AND import_id = $2 AND import_ref = ANY($3::text[])",
    [orgId, importId, orders.map((o) => o.ref)],
  );
  return new Set(rows.map((r) => r.import_ref));
}

/**
 * Marks every row of `orders` failed with one reason, except orders this
 * import already wrote (a batch written, then redelivered after the import
 * was stopped, must not count its rows twice). Used when an import is
 * refused, and for messages that ran out of retries (the dead-letter queue).
 */
export async function failUnwrittenRows(db: Client, orgId: string, importId: string, orders: Order[], problem: string, reason: string): Promise<number> {
  const written = await importedRefs(db, orgId, importId, orders);
  const failures = orders
    .filter((o) => !written.has(o.ref))
    .flatMap((o) => o.rows.map((r) => ({ row: r.row, orderRef: o.ref, problem, reason })));
  await recordFailures(db, orgId, importId, failures);
  return failures.length;
}

/** A value from the file, quoted and cut short, for a failure reason. It is data, shown as data. */
function quote(value: string | undefined): string {
  const v = value ?? "";
  return JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v);
}

/** Checks one row's own values. Returns a failure, or undefined if the row is fine on its own. */
function checkRow(order: Order, row: Row, today: string): Omit<Failure, "row" | "orderRef"> | undefined {
  if (row.error) return { problem: "bad_row", reason: `The row can't be read: ${row.error}` };
  const v = row.values;
  if (!order.ref || order.ref.length > 50) {
    return { problem: "bad_order_ref", reason: "order_ref must be 1 to 50 characters; it groups the lines of one order." };
  }
  const date = v.order_date ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    return { problem: "bad_date", reason: `order_date ${quote(date)} is not a date written YYYY-MM-DD, such as 2025-03-01.` };
  }
  if (date < "2000-01-01" || date > today) {
    return { problem: "bad_date", reason: `order_date ${date} must be between 2000-01-01 and today (${today}).` };
  }
  if (!v.customer || v.customer.length > 100) return { problem: "bad_customer", reason: "customer must be 1 to 100 characters." };
  if (!v.product || v.product.length > 100) return { problem: "bad_product", reason: "product must be 1 to 100 characters." };
  const quantity = v.quantity ?? "";
  if (!/^\d{1,5}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > 10_000) {
    return { problem: "bad_quantity", reason: `quantity ${quote(quantity)} must be a whole number from 1 to 10000.` };
  }
  const price = v.unit_price ?? "";
  if (price !== "" && (!/^\d{1,8}(\.\d{1,2})?$/.test(price))) {
    return { problem: "bad_price", reason: `unit_price ${quote(price)} must be a number of at least 0 with up to 2 decimals, or empty for today's catalog price.` };
  }
  return undefined;
}

/**
 * Writes one batch: validates every order, inserts the good ones (each with
 * all its lines, or not at all), and records a reason for every row of an
 * order that can't be written. Safe to run again with the same message.
 */
export async function writeBatch(db: Client, orgId: string, importId: string, orders: Order[]): Promise<{ ordersWritten: number; rowsFailed: number }> {
  const today = new Date().toISOString().slice(0, 10);
  const already = await importedRefs(db, orgId, importId, orders);
  const todo = orders.filter((o) => !already.has(o.ref));

  // Look up every customer and product named in the batch in two queries.
  const names = (column: "customer" | "product") => [...new Set(todo.flatMap((o) => o.rows.map((r) => (r.values[column] ?? "").toLowerCase())))];
  const customers = new Map(
    (await db.query<{ customer_id: number; key: string }>("SELECT customer_id, lower(name) AS key FROM customers WHERE org_id = $1 AND lower(name) = ANY($2::text[])", [orgId, names("customer")])).rows.map(
      (r) => [r.key, r.customer_id],
    ),
  );
  const products = new Map(
    (
      await db.query<{ product_id: number; key: string }>("SELECT product_id, lower(name) AS key FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])", [orgId, names("product")])
    ).rows.map((r) => [r.key, r.product_id]),
  );

  const failures: Failure[] = [];
  let ordersWritten = 0;
  for (const order of todo) {
    const problems = new Map<number, Omit<Failure, "row" | "orderRef">>();
    for (const row of order.rows) {
      const own = checkRow(order, row, today);
      if (own) problems.set(row.row, own);
    }
    if (problems.size === 0) {
      // The lines of one order must agree on the order itself, and name each product once.
      const first = order.rows[0]!.values;
      const seen = new Set<string>();
      for (const row of order.rows) {
        const v = row.values;
        if (v.order_date !== first.order_date || (v.customer ?? "").toLowerCase() !== (first.customer ?? "").toLowerCase()) {
          problems.set(row.row, { problem: "order_mismatch", reason: `The lines of order ${quote(order.ref)} must all have the same order_date and customer.` });
        } else if (seen.has((v.product ?? "").toLowerCase())) {
          problems.set(row.row, { problem: "duplicate_product", reason: `Product ${quote(v.product)} appears twice in order ${quote(order.ref)}. Use one line per product and add the quantities.` });
        } else if (!customers.has((v.customer ?? "").toLowerCase())) {
          problems.set(row.row, { problem: "unknown_customer", reason: `No customer named ${quote(v.customer)} in this company. Add the customer first, or fix the name.` });
        } else if (!products.has((v.product ?? "").toLowerCase())) {
          problems.set(row.row, { problem: "unknown_product", reason: `No product named ${quote(v.product)} in this company's catalog. Fix the name, or add the product first.` });
        }
        seen.add((v.product ?? "").toLowerCase());
      }
    }
    if (problems.size > 0) {
      // An order is written whole or not at all, so its good lines fail too, saying why.
      for (const row of order.rows) {
        const own = problems.get(row.row);
        failures.push(
          own
            ? { row: row.row, orderRef: order.ref, ...own }
            : { row: row.row, orderRef: order.ref, problem: "other_line_failed", reason: `Not imported because another line of order ${quote(order.ref)} has a problem.` },
        );
      }
      continue;
    }
    if (await insertOrder(db, orgId, importId, order, customers, products)) ordersWritten++;
  }
  await recordFailures(db, orgId, importId, failures);
  return { ordersWritten, rowsFailed: failures.length };
}

/** Inserts one order and its lines, inside a savepoint so a clash undoes only this order. False if it was already there. */
async function insertOrder(db: Client, orgId: string, importId: string, order: Order, customers: Map<string, number>, products: Map<string, number>): Promise<boolean> {
  const first = order.rows[0]!.values;
  for (let attempt = 1; ; attempt++) {
    await db.query("SAVEPOINT import_order");
    try {
      const next = await db.query<{ n: number }>(
        "SELECT coalesce(max((substring(order_no from '^SO-(\\d+)$'))::int), 1000) + 1 AS n FROM orders WHERE org_id = $1",
        [orgId],
      );
      const inserted = await db.query<{ order_id: number }>(
        `INSERT INTO orders (org_id, order_no, customer_id, order_date, import_id, import_ref)
         VALUES ($1, $2, $3, $4::date, $5, $6) RETURNING order_id`,
        [orgId, `SO-${next.rows[0]!.n}`, customers.get((first.customer ?? "").toLowerCase()), first.order_date, importId, order.ref],
      );
      // Each line's price is the one in the file, or today's catalog price when it is empty.
      await db.query(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, $2, p.product_id, l.qty, coalesce(l.price, p.list_price)
         FROM unnest($3::int[], $4::int[], $5::numeric[]) AS l(pid, qty, price)
         JOIN products p ON p.org_id = $1 AND p.product_id = l.pid`,
        [
          orgId,
          inserted.rows[0]!.order_id,
          order.rows.map((r) => products.get((r.values.product ?? "").toLowerCase())),
          order.rows.map((r) => Number(r.values.quantity)),
          order.rows.map((r) => (r.values.unit_price ? r.values.unit_price : null)),
        ],
      );
      await db.query("RELEASE SAVEPOINT import_order");
      return true;
    } catch (error) {
      await db.query("ROLLBACK TO SAVEPOINT import_order");
      const { code, constraint } = error as { code?: string; constraint?: string };
      // Another delivery of this same batch wrote the order first: nothing to do.
      if (code === UNIQUE_VIOLATION && constraint === "orders_org_id_import_id_import_ref_key") return false;
      // Someone else took the order number we picked: pick again.
      if (code === UNIQUE_VIOLATION && constraint === "orders_org_id_order_no_key" && attempt < MAX_NUMBER_ATTEMPTS) continue;
      throw error;
    }
  }
}

export interface ImportStatus {
  import_id: string;
  state: "queued" | "running" | "finished" | "refused";
  finished: boolean;
  started_at: string;
  rows_total: number;
  rows_imported: number;
  rows_failed: number;
  rows_waiting: number;
  orders_created: number;
  refused_reason: string | null;
  failure_summary: { problem: string; rows: number }[];
  failures: { row: number; order_ref: string; reason: string }[];
  more_failures: number;
}

/** Shown in full up to this many; beyond it, the summary by problem says the rest. */
export const FAILURES_SHOWN = 20;

/** The import's progress, counted from the rows themselves. Only an import the user started themselves. */
export async function importStatus(db: Client, orgId: string, userId: string, importId: string): Promise<ImportStatus | undefined> {
  const imp = await loadImport(db, orgId, importId);
  if (!imp || imp.created_by !== userId) return undefined;
  const counts = (
    await db.query<{ rows_imported: number; orders_created: number; rows_failed: number }>(
      `SELECT
         (SELECT count(*)::int FROM order_items oi JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
            WHERE o.org_id = $1 AND o.import_id = $2) AS rows_imported,
         (SELECT count(*)::int FROM orders WHERE org_id = $1 AND import_id = $2) AS orders_created,
         (SELECT count(*)::int FROM import_failures WHERE org_id = $1 AND import_id = $2) AS rows_failed`,
      [orgId, importId],
    )
  ).rows[0]!;
  const summary = (
    await db.query<{ problem: string; rows: number }>(
      "SELECT problem, count(*)::int AS rows FROM import_failures WHERE org_id = $1 AND import_id = $2 GROUP BY problem ORDER BY rows DESC, problem",
      [orgId, importId],
    )
  ).rows;
  const failures = (
    await db.query<{ row: number; order_ref: string; reason: string }>(
      "SELECT row_number AS row, order_ref, reason FROM import_failures WHERE org_id = $1 AND import_id = $2 ORDER BY row_number LIMIT $3",
      [orgId, importId, FAILURES_SHOWN],
    )
  ).rows;
  const waiting = Math.max(0, imp.rows_total - counts.rows_imported - counts.rows_failed);
  const finished = waiting === 0;
  const state = imp.status === "refused" ? "refused" : finished ? "finished" : counts.rows_imported + counts.rows_failed > 0 ? "running" : "queued";
  return {
    import_id: imp.import_id,
    state,
    finished,
    started_at: imp.created_at,
    rows_total: imp.rows_total,
    rows_imported: counts.rows_imported,
    rows_failed: counts.rows_failed,
    rows_waiting: waiting,
    orders_created: counts.orders_created,
    refused_reason: imp.refused_reason,
    failure_summary: summary,
    failures,
    more_failures: Math.max(0, counts.rows_failed - failures.length),
  };
}

/** The user's own most recent imports in this company, newest first. */
export async function recentImports(db: Client, orgId: string, userId: string, limit = 5): Promise<string[]> {
  const { rows } = await db.query<{ import_id: string }>(
    "SELECT import_id::text FROM imports WHERE org_id = $1 AND created_by = $2 ORDER BY created_at DESC LIMIT $3",
    [orgId, userId, limit],
  );
  return rows.map((r) => r.import_id);
}
