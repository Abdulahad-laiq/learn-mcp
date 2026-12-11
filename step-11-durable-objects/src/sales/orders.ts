import type { Client } from "pg";
import type { Row } from "./questions";

// The query behind list_orders: one row per order, newest first, one page at a
// time. Like the ten questions, it is fixed SQL written here. The model only
// supplies filter values and a cursor, which travel as parameters ($2...),
// never as SQL. $1 is the caller's company from the verified token.

/** What the model may filter by. Every field is optional. */
export interface OrderFilters {
  /** First day included (YYYY-MM-DD). */
  from?: string | undefined;
  /** Last day included (YYYY-MM-DD). */
  to?: string | undefined;
  /** Part of a customer's name, any capitals. */
  customer?: string | undefined;
  /** Part of a product's name, any capitals: orders with a line for it. */
  product?: string | undefined;
}

export interface OrderPage {
  rows: Row[];
  /** Pass this back as `cursor` for the next page; null when this was the last. */
  nextCursor: string | null;
}

/** Thrown for a cursor that is malformed or belongs to a different search. */
export class BadCursorError extends Error {}

// Why a cursor and not "page 2": OFFSET makes Postgres count and throw away
// every earlier row on each call, and a new order arriving between two calls
// shifts every page. "Orders older than the last one you saw" (keyset
// pagination) stays fast and stable. The sort key (order_date, order_id) is
// unique, so no order is skipped or repeated.
interface CursorData {
  d: string; // order_date of the last row on the previous page
  i: number; // its order_id
  f: number; // fingerprint of the filters, to catch a cursor reused with other filters
}

/** A small stable hash of the filters. Not security: only catches honest mix-ups. */
function fingerprint(filters: OrderFilters): number {
  const text = JSON.stringify([filters.from ?? "", filters.to ?? "", filters.customer ?? "", filters.product ?? ""]);
  let hash = 5381;
  for (let n = 0; n < text.length; n++) hash = ((hash * 33) ^ text.charCodeAt(n)) >>> 0;
  return hash;
}

function encodeCursor(data: CursorData): string {
  // The payload is ASCII (a date and two numbers), so btoa is safe.
  return btoa(JSON.stringify(data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string, filters: OrderFilters): CursorData {
  let data: unknown;
  try {
    data = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    throw new BadCursorError("The cursor is not one this tool returned.");
  }
  const c = data as Partial<CursorData> | null;
  if (!c || typeof c.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.d) || !Number.isInteger(c.i) || typeof c.f !== "number") {
    throw new BadCursorError("The cursor is not one this tool returned.");
  }
  if (c.f !== fingerprint(filters)) {
    throw new BadCursorError("The cursor was made for a different search (other filters).");
  }
  return c as CursorData;
}

/** % and _ are wildcards in LIKE; a customer called "100%" must match literally. */
function likePattern(text: string | undefined): string | null {
  return text ? `%${text.replace(/[\\%_]/g, "\\$&")}%` : null;
}

/** The statement behind list_orders. Exported so test/query-checks.test.ts can inspect and run it. */
export const LIST_ORDERS_SQL = `
  SELECT o.order_id, o.order_no, o.order_date::text AS order_date,
         cu.name AS customer, cu.city,
         count(i.product_id)::int AS lines,
         sum(i.quantity)::int AS units,
         round(sum(i.quantity * i.unit_price), 2)::float8 AS total
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND o.order_date BETWEEN $2::date AND $3::date
    AND ($4::text IS NULL OR cu.name ILIKE $4)
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1 FROM order_items pi
          JOIN products p ON p.org_id = pi.org_id AND p.product_id = pi.product_id
          WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $5))
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::int))
  GROUP BY o.order_id, o.order_no, o.order_date, cu.name, cu.city
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

/** One page of a company's orders, newest first. Fetches one extra row to know whether another page exists. */
export async function listOrders(
  db: Client,
  orgId: string,
  filters: OrderFilters,
  options: { limit: number; cursor?: string | undefined },
): Promise<OrderPage> {
  const after = options.cursor ? decodeCursor(options.cursor, filters) : undefined;
  const values: unknown[] = [
    orgId,
    filters.from ?? "-infinity",
    filters.to ?? "infinity",
    likePattern(filters.customer),
    likePattern(filters.product),
    after?.d ?? null,
    after?.i ?? null,
    options.limit + 1,
  ];
  const fetched = (await db.query<Row & { order_id: number; order_date: string }>(LIST_ORDERS_SQL, values)).rows;
  const hasMore = fetched.length > options.limit;
  const page = fetched.slice(0, options.limit);
  const last = page[page.length - 1];
  return {
    // order_id is only the cursor's tiebreaker; the model has order_no.
    rows: page.map(({ order_id: _id, ...row }) => row),
    nextCursor: hasMore && last ? encodeCursor({ d: last.order_date, i: last.order_id, f: fingerprint(filters) }) : null,
  };
}
