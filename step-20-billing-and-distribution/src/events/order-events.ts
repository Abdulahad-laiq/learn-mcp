import type { Client } from "pg";
import { recordEvent, type StoredEvent } from "./outbox";

// Step 15: the events a new order causes, recorded INSIDE the order's own
// transaction (src/sales/create-order.ts calls this just before COMMIT).
// If the order rolls back, so do these rows: a failed order never announces
// itself. If it commits, they are safe in the outbox even if nothing after the
// commit (the queue send) works.

export interface OrderForEvents {
  order_no: string;
  customer: string;
  total: number;
  order_date: string;
}

/**
 * order.created, always; sales.threshold_reached when this order takes its
 * month to (or past) the company's monthly target and that hasn't been sent
 * for this month and target yet.
 */
export async function recordOrderEvents(db: Client, orgId: string, causedBy: string, order: OrderForEvents): Promise<StoredEvent[]> {
  const recorded: StoredEvent[] = [];

  // This takes the company's stream lock, held until COMMIT. Everything below
  // therefore runs one order at a time per company, so two orders that cross
  // the target together can't both decide they were the first.
  const created = await recordEvent(db, orgId, {
    name: "order.created",
    data: { order_no: order.order_no, customer: order.customer, total: order.total, order_date: order.order_date },
    causedBy,
  });
  if (created) recorded.push(created);

  // The target is the company's own playbook setting (step 10). No target, no event.
  const target = await db.query<{ t: string | null }>("SELECT monthly_revenue_target AS t FROM company_playbooks WHERE org_id = $1", [orgId]);
  const threshold = target.rows[0]?.t == null ? 0 : Number(target.rows[0].t);
  if (!(threshold > 0)) return recorded;

  // The month's sales, including this order (this transaction sees its own rows).
  const month = order.order_date.slice(0, 7);
  const { rows } = await db.query<{ total: string }>(
    `SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric(14,2)::text AS total
       FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`,
    [orgId, `${month}-01`],
  );
  const total = Number(rows[0]!.total);
  if (total < threshold) return recorded;

  // At or over the target: record it once per month AND target. If an admin
  // raises the target mid-month, reaching the new one is news again.
  const reached = await recordEvent(db, orgId, {
    name: "sales.threshold_reached",
    data: { month, total, threshold, order_no: order.order_no },
    causedBy,
    dedupKey: `${month}:${threshold.toFixed(2)}`,
  });
  if (reached) recorded.push(reached);
  return recorded;
}
