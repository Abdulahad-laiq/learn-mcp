import type { Client } from "pg";
import { forTenant, type TenantScope } from "../db";
import { recordOrderEvents } from "../events/order-events";
import { announceEvents } from "../events/publisher";
import type { TenantContext } from "../tenant";

// The write behind create_order. Everything the model can influence reaches
// Postgres as a parameter, and the order and all its lines are written in ONE
// transaction: either the whole order exists afterwards, or nothing does.

export interface NewOrder {
  /** A customer's name (any capitals). */
  customer: string;
  /** YYYY-MM-DD; today when omitted. */
  orderDate?: string | undefined;
  items: { product: string; quantity: number }[];
}

export interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
}

/** Either the order, or every problem found, so the model can fix them all in one go. */
export type CreateOrderResult = { ok: true; order: CreatedOrder } | { ok: false; problems: string[] };

const UNIQUE_VIOLATION = "23505";
/** Two orders created at the same moment can pick the same number; the loser tries again. */
const MAX_ATTEMPTS = 4;

/** Up to a handful of real names to suggest when a name matches nothing. */
export async function suggest(db: Client, table: "customers" | "products", orgId: string, wanted: string): Promise<string> {
  const escaped = wanted.replace(/[\\%_]/g, "\\$&");
  let { rows } = await db.query<{ name: string }>(
    `SELECT name FROM ${table} WHERE org_id = $1 AND name ILIKE '%' || $2 || '%' ORDER BY name LIMIT 5`,
    [orgId, escaped],
  );
  if (rows.length === 0) {
    ({ rows } = await db.query<{ name: string }>(`SELECT name FROM ${table} WHERE org_id = $1 ORDER BY name LIMIT 8`, [orgId]));
    return rows.length ? ` Some that exist: ${rows.map((r) => r.name).join(", ")}.` : " This company has none yet.";
  }
  return ` Did you mean: ${rows.map((r) => r.name).join(", ")}?`;
}

/** Who is creating the order: the company and, from step 15, the user and request for its events. */
export type OrderCaller = TenantScope & Pick<TenantContext, "userId" | "requestId">;

/** Creates the order in one transaction, as the caller's company, retrying if two orders picked the same number. */
export async function createOrder(ctx: OrderCaller, input: NewOrder): Promise<CreateOrderResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      // forTenant is the transaction: BEGIN, set the company, our work, COMMIT.
      const result = await forTenant(ctx, async (db) => {
        const written = await writeOrder(db, ctx.orgId, input);
        // Step 15: the order's events go into the outbox in THIS transaction,
        // so they commit with the order or not at all (src/events/order-events.ts).
        if (written.ok) await recordOrderEvents(db, ctx.orgId, ctx.userId, written.order);
        return written;
      });
      // After COMMIT: ask the queue to publish them. It never throws, and if
      // the send fails the events are still in the outbox (publisher.ts).
      if (result.ok) await announceEvents(ctx);
      return result;
    } catch (error) {
      // 23505 from orders_org_id_order_no_key: someone else took the number we chose.
      if ((error as { code?: string }).code === UNIQUE_VIOLATION && attempt < MAX_ATTEMPTS) continue;
      throw error;
    }
  }
}

async function writeOrder(db: Client, orgId: string, input: NewOrder): Promise<CreateOrderResult> {
  {
    {
      const problems: string[] = [];

      // Customer: exactly one row whose name matches, ignoring capitals.
      const customers = await db.query<{ customer_id: number; name: string }>(
        "SELECT customer_id, name FROM customers WHERE org_id = $1 AND lower(name) = lower($2)",
        [orgId, input.customer],
      );
      if (customers.rows.length !== 1) {
        problems.push(`No customer named "${input.customer}".${await suggest(db, "customers", orgId, input.customer)}`);
      }

      // Products: each name must match exactly one product, and appear once
      // (an order has one line per product; the quantity says how many).
      const wanted = input.items.map((item) => item.product.trim());
      const seen = new Set<string>();
      for (const name of wanted) {
        if (seen.has(name.toLowerCase())) problems.push(`"${name}" appears more than once. Use one item per product and add the quantities together.`);
        seen.add(name.toLowerCase());
      }
      const products = await db.query<{ product_id: number; name: string; list_price: string }>(
        "SELECT product_id, name, list_price FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
        [orgId, [...seen]],
      );
      const byName = new Map(products.rows.map((p) => [p.name.toLowerCase(), p]));
      for (const name of new Set(wanted)) {
        if (!byName.has(name.toLowerCase())) problems.push(`No product named "${name}".${await suggest(db, "products", orgId, name)}`);
      }

      if (problems.length > 0) {
        // Nothing has been written yet, so there is nothing to undo.
        return { ok: false, problems };
      }

      const customer = customers.rows[0]!;
      const lines = input.items.map((item) => ({ product: byName.get(item.product.trim().toLowerCase())!, quantity: item.quantity }));

      // The next order number: SO-<highest existing number + 1>. The UNIQUE
      // (org_id, order_no) constraint is the real guard if two run at once.
      const next = await db.query<{ n: number }>(
        "SELECT coalesce(max((substring(order_no from '^SO-(\\d+)$'))::int), 1000) + 1 AS n FROM orders WHERE org_id = $1",
        [orgId],
      );
      const orderNo = `SO-${next.rows[0]!.n}`;
      const date = input.orderDate ?? new Date().toISOString().slice(0, 10);

      const order = await db.query<{ order_id: number; order_date: string }>(
        "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, $4::date) RETURNING order_id, order_date::text",
        [orgId, orderNo, customer.customer_id, date],
      );
      const orderId = order.rows[0]!.order_id;

      // unit_price is copied from the catalog price NOW, in the same
      // statement that reads it: later price changes never touch this order
      // (step 5's design). One INSERT for all lines.
      const inserted = await db.query<{ product_id: number; quantity: number; unit_price: number }>(
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, $2, p.product_id, u.qty, p.list_price
         FROM unnest($3::int[], $4::int[]) AS u(pid, qty)
         JOIN products p ON p.org_id = $1 AND p.product_id = u.pid
         RETURNING product_id, quantity, unit_price::float8`,
        [orgId, orderId, lines.map((l) => l.product.product_id), lines.map((l) => l.quantity)],
      );
      if (inserted.rows.length !== lines.length) throw new Error("order lines were not all written");

      const priceOf = new Map(inserted.rows.map((r) => [r.product_id, r.unit_price]));
      const result = lines.map((l) => {
        const unit_price = priceOf.get(l.product.product_id)!;
        return { product: l.product.name, quantity: l.quantity, unit_price, line_total: Math.round(unit_price * l.quantity * 100) / 100 };
      });
      return {
        ok: true,
        order: {
          order_no: orderNo,
          order_date: order.rows[0]!.order_date,
          customer: customer.name,
          lines: result,
          total: Math.round(result.reduce((sum, l) => sum + l.line_total, 0) * 100) / 100,
        },
      };
    }
  }
}
