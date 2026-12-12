import type { Client } from "pg";
import { periodDates, periodYear, type ReportPeriod } from "./params";
import type { PageTotals, ReportTotals } from "./totals";

// Step 13: the Neon side of a sales report (migration 0014; step 14's 0015
// added the period of months and the awaiting_confirmation and cancelled statuses). Every function
// takes the transaction's `db` from forTenant(), so row-level security already
// limits it to one company; the org_id in each query says so explicitly too.
//
// Idempotency, because a Workflow step can run more than once:
//   - the report row is inserted with ON CONFLICT DO NOTHING on its key;
//   - every status change says which status it moves FROM, so a repeat
//     finds no row in that status and changes nothing;
//   - progress (pages_read) is SET to a value, never added to.

/** Orders read per page: small enough for one quick query and a small saved result. */
export const PAGE_SIZE = 500;

export type ReportStatus =
  | "queued"
  | "awaiting_confirmation"
  | "building"
  | "ready"
  | "published"
  | "rejected"
  | "expired"
  | "refused"
  | "failed"
  | "cancelled";

/** The columns every report query reads, with the period as YYYY-MM months (both ends included). */
const REPORT_COLUMNS = `report_id, created_by, year,
  to_char(period_start, 'YYYY-MM') AS period_from, to_char(period_end - interval '1 month', 'YYYY-MM') AS period_to,
  status, stage, pages_read, orders_in_period, totals, reason, decided_by,
  decided_at::text AS decided_at, created_at::text AS created_at, updated_at::text AS updated_at`;

export interface ReportRecord {
  report_id: string;
  created_by: string;
  /** The year the period starts in (kept for step 13's tools). */
  year: number;
  /** The first and last month of the period, such as 2025-01 and 2025-12. */
  period_from: string;
  period_to: string;
  status: ReportStatus;
  stage: string;
  pages_read: number;
  /** Step 14: how many orders the period has, counted before reading them (null until then). */
  orders_in_period: number | null;
  totals: ReportTotals | null;
  reason: string | null;
  decided_by: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Step 14: how many orders the company has in the period. One quick count, done in Postgres. */
export async function countOrders(db: Client, orgId: string, period: ReportPeriod): Promise<number> {
  const { start, end } = periodDates(period);
  const { rows } = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date",
    [orgId, start, end],
  );
  return rows[0]?.n ?? 0;
}

/** Step 14: records the count, so the confirmation form and the progress message can use it. Setting it twice is harmless. */
export async function setOrderCount(db: Client, orgId: string, reportId: string, orders: number): Promise<void> {
  await db.query("UPDATE sales_reports SET orders_in_period = $3, updated_at = now() WHERE org_id = $1 AND report_id = $2", [orgId, reportId, orders]);
}

/** Records a new report as queued. A second call with the same ID does nothing. */
export async function insertReport(db: Client, orgId: string, reportId: string, createdBy: string, period: ReportPeriod): Promise<void> {
  const { start, end } = periodDates(period);
  await db.query(
    `INSERT INTO sales_reports (org_id, report_id, created_by, year, period_start, period_end)
     VALUES ($1, $2, $3, $4, $5::date, $6::date)
     ON CONFLICT (org_id, report_id) DO NOTHING`,
    [orgId, reportId, createdBy, periodYear(period), start, end],
  );
}

export async function loadReport(db: Client, orgId: string, reportId: string): Promise<ReportRecord | undefined> {
  const { rows } = await db.query<ReportRecord>(
    `SELECT ${REPORT_COLUMNS}
       FROM sales_reports WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId],
  );
  return rows[0];
}

/**
 * Moves a report from one status to another (and sets its stage). Returns
 * false when the report wasn't in `from`, which on a retried step means "a
 * previous attempt already did this".
 */
export async function moveReport(
  db: Client,
  orgId: string,
  reportId: string,
  from: ReportStatus[],
  to: { status: ReportStatus; stage: string; reason?: string },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE sales_reports SET status = $4, stage = $5, reason = COALESCE($6, reason), updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = ANY($3::text[])`,
    [orgId, reportId, from, to.status, to.stage, to.reason ?? null],
  );
  return (rowCount ?? 0) > 0;
}

/** Records how many pages have been read. Setting a number is the same however often it runs. */
export async function setProgress(db: Client, orgId: string, reportId: string, pagesRead: number): Promise<void> {
  await db.query(
    `UPDATE sales_reports SET pages_read = GREATEST(pages_read, $3), updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'building'`,
    [orgId, reportId, pagesRead],
  );
}

/** Saves the finished totals and makes the report ready. Only from building, so only once. */
export async function saveTotals(db: Client, orgId: string, reportId: string, totals: ReportTotals): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE sales_reports SET totals = $3::jsonb, status = 'ready', stage = 'waiting_for_approval', updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'building'`,
    [orgId, reportId, JSON.stringify(totals)],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * One page of the period's orders: up to PAGE_SIZE orders with an order_id
 * after `afterOrderId`, added up in SQL by month (YYYY-MM), product and customer.
 *
 * Keyset paging (order_id > the last one seen) rather than OFFSET: a page is
 * pinned to the IDs it covers, so an order added while the report runs can't
 * shift every later page and be counted twice or skipped. The adding up is
 * done by Postgres, not JavaScript: a Workflow step on the free plan gets
 * 10 ms of CPU, and waiting for the database doesn't count against it.
 */
export async function readOrdersPage(db: Client, orgId: string, period: ReportPeriod, afterOrderId: number): Promise<PageTotals> {
  const { start: from, end: to } = periodDates(period);
  const page = `
    WITH page AS (
      SELECT order_id, customer_id, order_date FROM orders
       WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date AND order_id > $4
       ORDER BY order_id LIMIT ${PAGE_SIZE}
    ),
    lines AS (
      SELECT p.order_id, p.customer_id, p.order_date, i.product_id, i.quantity,
             round(i.quantity * i.unit_price * 100)::bigint AS cents
        FROM page p JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
    )`;
  const args = [orgId, from, to, afterOrderId];

  const head = await db.query<{ orders: string; last_order_id: number | null }>(
    `${page} SELECT count(*) AS orders, max(order_id) AS last_order_id FROM page`,
    args,
  );
  const orders = Number(head.rows[0]?.orders ?? 0);
  const lastOrderId = head.rows[0]?.last_order_id ?? null;
  if (orders === 0) return { lastOrderId: null, done: true, orders: 0, byMonth: [], byProduct: [], byCustomer: [] };

  const byMonth = await db.query<{ month: string; orders: string; units: string; cents: string }>(
    `${page} SELECT to_char(p.order_date, 'YYYY-MM') AS month, count(DISTINCT p.order_id) AS orders,
                    coalesce(sum(l.quantity), 0) AS units, coalesce(sum(l.cents), 0) AS cents
               FROM page p LEFT JOIN lines l ON l.order_id = p.order_id
              GROUP BY 1 ORDER BY 1`,
    args,
  );
  const byProduct = await db.query<{ product_id: number; name: string; units: string; cents: string }>(
    `${page} SELECT l.product_id, pr.name, sum(l.quantity) AS units, sum(l.cents) AS cents
               FROM lines l JOIN products pr ON pr.org_id = $1 AND pr.product_id = l.product_id
              GROUP BY 1, 2 ORDER BY 1`,
    args,
  );
  const byCustomer = await db.query<{ customer_id: number; name: string; orders: string; cents: string }>(
    `${page} SELECT p.customer_id, c.name, count(DISTINCT p.order_id) AS orders, coalesce(sum(l.cents), 0) AS cents
               FROM page p JOIN customers c ON c.org_id = $1 AND c.customer_id = p.customer_id
               LEFT JOIN lines l ON l.order_id = p.order_id
              GROUP BY 1, 2 ORDER BY 1`,
    args,
  );

  return {
    lastOrderId,
    done: orders < PAGE_SIZE,
    orders,
    byMonth: byMonth.rows.map((r) => ({ month: r.month, orders: Number(r.orders), units: Number(r.units), revenueCents: Number(r.cents) })),
    byProduct: byProduct.rows.map((r) => ({ productId: r.product_id, name: r.name, units: Number(r.units), revenueCents: Number(r.cents) })),
    byCustomer: byCustomer.rows.map((r) => ({ customerId: r.customer_id, name: r.name, orders: Number(r.orders), revenueCents: Number(r.cents) })),
  };
}

/**
 * A caller's latest reports, newest first: their own, or with `everyone` (an
 * admin) every report in the company. Row-level security keeps it to the
 * company either way.
 */
export async function recentReports(db: Client, orgId: string, userId: string, everyone: boolean, limit = 5): Promise<ReportRecord[]> {
  const { rows } = await db.query<ReportRecord>(
    `SELECT ${REPORT_COLUMNS}
       FROM sales_reports
      WHERE org_id = $1 AND ($3 OR created_by = $2)
      ORDER BY created_at DESC LIMIT $4`,
    [orgId, userId, everyone, limit],
  );
  return rows;
}

/**
 * Records an admin's decision on a ready report: published or rejected, by
 * whom and when. Only from ready, so a repeat (a retried step, a second
 * approval) finds nothing to change.
 */
export async function decideReport(db: Client, orgId: string, reportId: string, decision: "published" | "rejected", approverId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE sales_reports SET status = $3, stage = $3, decided_by = $4, decided_at = now(), updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'ready'`,
    [orgId, reportId, decision, approverId],
  );
  return (rowCount ?? 0) > 0;
}
