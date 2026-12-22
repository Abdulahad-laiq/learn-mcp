import type { Client } from "pg";

// Stockroom Inventory's queries (migration 0020). Every function takes a
// connection that forTenant() (src/db.ts) opened for ONE company, plus that
// company's ID, and filters on org_id itself as well: row-level security is
// the second wall, not the only one. Fixed SQL with parameters only; no tool
// input is ever put into the SQL text.

export interface StockRow {
  sku: string;
  name: string;
  unit: string;
  location: string;
  on_hand: number;
  reorder_point: number;
  reorder_qty: number;
  supplier: string | null;
  low: boolean;
}

export interface ProductRow {
  sku: string;
  name: string;
  unit: string;
  unit_cost: number;
  reorder_point: number;
  reorder_qty: number;
  supplier: string | null;
  on_hand: number;
  description: string | null;
}

export interface SupplierRow {
  name: string;
  email: string | null;
  lead_time_days: number;
  min_order_value: number;
  products: number;
}

export interface PurchaseOrderLine {
  sku: string;
  name: string;
  qty: number;
  unit_cost: number;
  line_total: number;
}

export interface PurchaseOrder {
  po_no: string;
  supplier: string;
  location: string;
  status: "draft" | "approved" | "sent" | "received" | "cancelled";
  note: string | null;
  created_at: string;
  approved_at: string | null;
  total: number;
  lines: PurchaseOrderLine[];
}

/** Products whose name or SKU contains the text (case does not matter), with stock on hand across locations. */
export async function findProductsByText(db: Client, orgId: string, text: string, limit: number): Promise<ProductRow[]> {
  const { rows } = await db.query<ProductRow>(
    `SELECT p.sku, p.name, p.unit, p.unit_cost::float8 AS unit_cost, p.reorder_point, p.reorder_qty,
            s.name AS supplier, coalesce(sum(sl.on_hand), 0)::int AS on_hand, p.description
       FROM products p
       LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
       LEFT JOIN stock_levels sl ON sl.org_id = p.org_id AND sl.product_id = p.product_id
      WHERE p.org_id = $1 AND (p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
      GROUP BY p.product_id, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, s.name, p.description
      ORDER BY p.name
      LIMIT $3`,
    [orgId, escapeLike(text), limit],
  );
  return rows;
}

/** Stock per product and location, optionally only what is at or below its reorder point. */
export async function stockLevels(db: Client, orgId: string, opts: { lowOnly: boolean; location?: string | undefined; limit: number; offset: number }): Promise<StockRow[]> {
  const { rows } = await db.query<StockRow>(
    `SELECT p.sku, p.name, p.unit, l.name AS location, sl.on_hand, p.reorder_point, p.reorder_qty,
            s.name AS supplier, (sl.on_hand <= p.reorder_point) AS low
       FROM stock_levels sl
       JOIN products p  ON p.org_id = sl.org_id AND p.product_id = sl.product_id
       JOIN locations l ON l.org_id = sl.org_id AND l.location_id = sl.location_id
       LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
      WHERE sl.org_id = $1
        AND ($2::boolean IS FALSE OR sl.on_hand <= p.reorder_point)
        AND ($3::text IS NULL OR l.name = $3)
      ORDER BY (sl.on_hand <= p.reorder_point) DESC, p.name, l.name
      LIMIT $4 OFFSET $5`,
    [orgId, opts.lowOnly, opts.location ?? null, opts.limit, opts.offset],
  );
  return rows;
}

export async function listSuppliers(db: Client, orgId: string): Promise<SupplierRow[]> {
  const { rows } = await db.query<SupplierRow>(
    `SELECT s.name, s.email, s.lead_time_days, s.min_order_value::float8 AS min_order_value,
            count(p.product_id)::int AS products
       FROM suppliers s
       LEFT JOIN products p ON p.org_id = s.org_id AND p.preferred_supplier_id = s.supplier_id
      WHERE s.org_id = $1
      GROUP BY s.supplier_id, s.name, s.email, s.lead_time_days, s.min_order_value
      ORDER BY s.name`,
    [orgId],
  );
  return rows;
}

export type MovementReason = "received" | "sold" | "adjusted" | "returned";

export type MovementResult =
  | { status: "recorded" | "already_recorded"; sku: string; location: string; on_hand: number }
  | { status: "unknown_product" }
  | { status: "unknown_location" };

/**
 * Records one stock movement and changes the level in the same transaction.
 * The idempotency key makes a retry harmless: the second call finds the first
 * movement and changes nothing. A level never goes below zero.
 */
export async function recordMovement(
  db: Client,
  orgId: string,
  m: { sku: string; location: string; qtyChange: number; reason: MovementReason; note?: string | undefined; userId: string; idempotencyKey: string },
): Promise<MovementResult> {
  const ids = await db.query<{ product_id: number | null; location_id: number | null }>(
    `SELECT (SELECT product_id FROM products WHERE org_id = $1 AND sku = $2) AS product_id,
            (SELECT location_id FROM locations WHERE org_id = $1 AND name = $3) AS location_id`,
    [orgId, m.sku, m.location],
  );
  const { product_id, location_id } = ids.rows[0]!;
  if (product_id === null) return { status: "unknown_product" };
  if (location_id === null) return { status: "unknown_location" };

  const inserted = await db.query(
    `INSERT INTO stock_movements (org_id, product_id, location_id, qty_change, reason, note, created_by, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (org_id, idempotency_key) DO NOTHING`,
    [orgId, product_id, location_id, m.qtyChange, m.reason, m.note ?? null, m.userId, m.idempotencyKey],
  );
  if (inserted.rowCount === 0) {
    const level = await currentLevel(db, orgId, product_id, location_id);
    return { status: "already_recorded", sku: m.sku, location: m.location, on_hand: level };
  }

  // Lock the level row (or create it at 0), then apply the change.
  await db.query(
    "INSERT INTO stock_levels (org_id, product_id, location_id, on_hand) VALUES ($1, $2, $3, 0) ON CONFLICT DO NOTHING",
    [orgId, product_id, location_id],
  );
  const before = await db.query<{ on_hand: number }>(
    "SELECT on_hand FROM stock_levels WHERE org_id = $1 AND product_id = $2 AND location_id = $3 FOR UPDATE",
    [orgId, product_id, location_id],
  );
  const onHand = before.rows[0]!.on_hand + m.qtyChange;
  if (onHand < 0) {
    // Throwing rolls back the whole transaction, the movement row included.
    throw new NotEnoughStock(before.rows[0]!.on_hand);
  }
  await db.query("UPDATE stock_levels SET on_hand = $4 WHERE org_id = $1 AND product_id = $2 AND location_id = $3", [orgId, product_id, location_id, onHand]);
  return { status: "recorded", sku: m.sku, location: m.location, on_hand: onHand };
}

/** Thrown inside the transaction so the movement is rolled back with it. */
export class NotEnoughStock extends Error {
  constructor(readonly onHand: number) {
    super("not enough stock");
  }
}

async function currentLevel(db: Client, orgId: string, productId: number, locationId: number): Promise<number> {
  const { rows } = await db.query<{ on_hand: number }>(
    "SELECT on_hand FROM stock_levels WHERE org_id = $1 AND product_id = $2 AND location_id = $3",
    [orgId, productId, locationId],
  );
  return rows[0]?.on_hand ?? 0;
}

/** Adds a product or changes one (by SKU). Returns whether it was created. */
export async function upsertProduct(
  db: Client,
  orgId: string,
  p: { sku: string; name: string; unit: string; unitCost: number; reorderPoint: number; reorderQty: number; supplier?: string | undefined; description?: string | undefined },
): Promise<{ status: "created" | "updated" } | { status: "unknown_supplier" } | { status: "name_taken" }> {
  let supplierId: number | null = null;
  if (p.supplier !== undefined) {
    const s = await db.query<{ supplier_id: number }>("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = $2", [orgId, p.supplier]);
    if (s.rows.length === 0) return { status: "unknown_supplier" };
    supplierId = s.rows[0]!.supplier_id;
  }
  const clash = await db.query("SELECT 1 FROM products WHERE org_id = $1 AND name = $2 AND sku <> $3", [orgId, p.name, p.sku]);
  if (clash.rows.length > 0) return { status: "name_taken" };
  // A changed description clears its embedding, so search never uses an old one (npm run embed makes a new one).
  const { rows } = await db.query<{ created: boolean }>(
    `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id, description)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (org_id, sku) DO UPDATE SET
       name = EXCLUDED.name, unit = EXCLUDED.unit, unit_cost = EXCLUDED.unit_cost,
       reorder_point = EXCLUDED.reorder_point, reorder_qty = EXCLUDED.reorder_qty,
       preferred_supplier_id = coalesce(EXCLUDED.preferred_supplier_id, products.preferred_supplier_id),
       description = coalesce(EXCLUDED.description, products.description),
       description_embedding = CASE WHEN EXCLUDED.description IS DISTINCT FROM NULL AND EXCLUDED.description IS DISTINCT FROM products.description THEN NULL ELSE products.description_embedding END,
       description_embedding_model = CASE WHEN EXCLUDED.description IS DISTINCT FROM NULL AND EXCLUDED.description IS DISTINCT FROM products.description THEN NULL ELSE products.description_embedding_model END
     RETURNING (xmax = 0) AS created`,
    [orgId, p.sku, p.name, p.unit, p.unitCost, p.reorderPoint, p.reorderQty, supplierId, p.description ?? null],
  );
  return { status: rows[0]!.created ? "created" : "updated" };
}

/** Adds a supplier or changes one (by name). */
export async function upsertSupplier(
  db: Client,
  orgId: string,
  s: { name: string; email?: string | undefined; leadTimeDays: number; minOrderValue: number },
): Promise<{ status: "created" | "updated" }> {
  const { rows } = await db.query<{ created: boolean }>(
    `INSERT INTO suppliers (org_id, name, email, lead_time_days, min_order_value)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, name) DO UPDATE SET
       email = coalesce(EXCLUDED.email, suppliers.email),
       lead_time_days = EXCLUDED.lead_time_days, min_order_value = EXCLUDED.min_order_value
     RETURNING (xmax = 0) AS created`,
    [orgId, s.name, s.email ?? null, s.leadTimeDays, s.minOrderValue],
  );
  return { status: rows[0]!.created ? "created" : "updated" };
}

export type CreatePoResult =
  | { status: "created"; order: PurchaseOrder }
  | { status: "unknown_supplier" }
  | { status: "unknown_location" }
  | { status: "unknown_products"; skus: string[] };

/** Creates a DRAFT purchase order at each product's current cost. */
export async function createPurchaseOrder(
  db: Client,
  orgId: string,
  po: { supplier: string; location: string; lines: { sku: string; qty: number }[]; note?: string | undefined; userId: string },
): Promise<CreatePoResult> {
  const s = await db.query<{ supplier_id: number }>("SELECT supplier_id FROM suppliers WHERE org_id = $1 AND name = $2", [orgId, po.supplier]);
  if (s.rows.length === 0) return { status: "unknown_supplier" };
  const l = await db.query<{ location_id: number }>("SELECT location_id FROM locations WHERE org_id = $1 AND name = $2", [orgId, po.location]);
  if (l.rows.length === 0) return { status: "unknown_location" };
  const skus = po.lines.map((line) => line.sku);
  const found = await db.query<{ sku: string }>("SELECT sku FROM products WHERE org_id = $1 AND sku = ANY($2::text[])", [orgId, skus]);
  const missing = skus.filter((sku) => !found.rows.some((r) => r.sku === sku));
  if (missing.length > 0) return { status: "unknown_products", skus: missing };

  // The next number, PO-1001 upwards, per company. The unique key catches a race.
  const next = await db.query<{ n: number }>(
    "SELECT coalesce(max(substring(po_no FROM 4)::int), 1000) + 1 AS n FROM purchase_orders WHERE org_id = $1",
    [orgId],
  );
  const poNo = `PO-${next.rows[0]!.n}`;
  const created = await db.query<{ po_id: number }>(
    `INSERT INTO purchase_orders (org_id, po_no, supplier_id, location_id, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING po_id`,
    [orgId, poNo, s.rows[0]!.supplier_id, l.rows[0]!.location_id, po.note ?? null, po.userId],
  );
  for (const line of po.lines) {
    await db.query(
      `INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost)
       SELECT $1, $2, product_id, $4, unit_cost FROM products WHERE org_id = $1 AND sku = $3`,
      [orgId, created.rows[0]!.po_id, line.sku, line.qty],
    );
  }
  return { status: "created", order: (await getPurchaseOrder(db, orgId, poNo))! };
}

export async function getPurchaseOrder(db: Client, orgId: string, poNo: string): Promise<PurchaseOrder | null> {
  const head = await db.query<Omit<PurchaseOrder, "lines" | "total"> & { po_id: number }>(
    `SELECT po.po_id, po.po_no, s.name AS supplier, l.name AS location, po.status, po.note,
            to_char(po.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            to_char(po.approved_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS approved_at
       FROM purchase_orders po
       JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
       JOIN locations l ON l.org_id = po.org_id AND l.location_id = po.location_id
      WHERE po.org_id = $1 AND po.po_no = $2`,
    [orgId, poNo],
  );
  const order = head.rows[0];
  if (!order) return null;
  const lines = await db.query<PurchaseOrderLine>(
    `SELECT p.sku, p.name, pl.qty, pl.unit_cost::float8 AS unit_cost, (pl.qty * pl.unit_cost)::float8 AS line_total
       FROM purchase_order_lines pl
       JOIN products p ON p.org_id = pl.org_id AND p.product_id = pl.product_id
      WHERE pl.org_id = $1 AND pl.po_id = $2
      ORDER BY p.name`,
    [orgId, order.po_id],
  );
  const { po_id: _poId, ...rest } = order;
  const total = Math.round(lines.rows.reduce((sum, line) => sum + line.line_total, 0) * 100) / 100;
  return { ...rest, total, lines: lines.rows };
}

export interface PurchaseOrderSummary {
  po_no: string;
  supplier: string;
  status: PurchaseOrder["status"];
  created_at: string;
  total: number;
}

export async function listPurchaseOrders(
  db: Client,
  orgId: string,
  opts: { status?: PurchaseOrder["status"] | undefined; limit: number; offset: number },
): Promise<PurchaseOrderSummary[]> {
  const { rows } = await db.query<PurchaseOrderSummary>(
    `SELECT po.po_no, s.name AS supplier, po.status,
            to_char(po.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            coalesce(sum(pl.qty * pl.unit_cost), 0)::float8 AS total
       FROM purchase_orders po
       JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
       LEFT JOIN purchase_order_lines pl ON pl.org_id = po.org_id AND pl.po_id = po.po_id
      WHERE po.org_id = $1 AND ($2::text IS NULL OR po.status = $2)
      GROUP BY po.po_id, po.po_no, s.name, po.status, po.created_at
      ORDER BY po.created_at DESC, po.po_no DESC
      LIMIT $3 OFFSET $4`,
    [orgId, opts.status ?? null, opts.limit, opts.offset],
  );
  return rows;
}

export type StatusChange = { status: "changed"; order: PurchaseOrder } | { status: "already"; order: PurchaseOrder } | { status: "not_found" } | { status: "wrong_status"; current: PurchaseOrder["status"] };

/** draft -> approved (approve) or draft/approved -> cancelled (cancel). Any other move is refused. */
export async function changePurchaseOrderStatus(db: Client, orgId: string, poNo: string, to: "approved" | "cancelled", userId: string): Promise<StatusChange> {
  const current = await db.query<{ status: PurchaseOrder["status"] }>(
    "SELECT status FROM purchase_orders WHERE org_id = $1 AND po_no = $2 FOR UPDATE",
    [orgId, poNo],
  );
  const status = current.rows[0]?.status;
  if (!status) return { status: "not_found" };
  // Approving twice, or cancelling twice, changes nothing and says so: a retry is safe.
  if (status === to) return { status: "already", order: (await getPurchaseOrder(db, orgId, poNo))! };
  const allowed = to === "approved" ? status === "draft" : status === "draft" || status === "approved";
  if (!allowed) return { status: "wrong_status", current: status };
  if (to === "approved") {
    await db.query("UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND po_no = $2", [orgId, poNo, userId]);
  } else {
    await db.query("UPDATE purchase_orders SET status = 'cancelled' WHERE org_id = $1 AND po_no = $2", [orgId, poNo]);
  }
  return { status: "changed", order: (await getPurchaseOrder(db, orgId, poNo))! };
}

export interface InventoryKpis {
  stock_value: number;
  products: number;
  low_stock: number;
  out_of_stock: number;
  open_purchase_orders: number;
  open_purchase_value: number;
}

export async function inventoryKpis(db: Client, orgId: string): Promise<InventoryKpis> {
  const { rows } = await db.query<InventoryKpis>(
    `WITH per_product AS (
       SELECT p.product_id, p.unit_cost, p.reorder_point, coalesce(sum(sl.on_hand), 0) AS on_hand
         FROM products p
         LEFT JOIN stock_levels sl ON sl.org_id = p.org_id AND sl.product_id = p.product_id
        WHERE p.org_id = $1
        GROUP BY p.product_id, p.unit_cost, p.reorder_point
     ), open_po AS (
       SELECT po.po_id, coalesce(sum(pl.qty * pl.unit_cost), 0) AS value
         FROM purchase_orders po
         LEFT JOIN purchase_order_lines pl ON pl.org_id = po.org_id AND pl.po_id = po.po_id
        WHERE po.org_id = $1 AND po.status IN ('draft', 'approved', 'sent')
        GROUP BY po.po_id
     )
     SELECT coalesce((SELECT sum(on_hand * unit_cost) FROM per_product), 0)::float8 AS stock_value,
            (SELECT count(*) FROM per_product)::int AS products,
            (SELECT count(*) FROM per_product WHERE on_hand <= reorder_point)::int AS low_stock,
            (SELECT count(*) FROM per_product WHERE on_hand = 0)::int AS out_of_stock,
            (SELECT count(*) FROM open_po)::int AS open_purchase_orders,
            coalesce((SELECT sum(value) FROM open_po), 0)::float8 AS open_purchase_value`,
    [orgId],
  );
  return rows[0]!;
}

export interface ReorderLine {
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  reorder_point: number;
  suggested_qty: number;
  unit_cost: number;
  supplier: string | null;
}

export interface ReorderSupplier {
  name: string;
  lead_time_days: number;
  min_order_value: number;
}

/**
 * What the reorder form opens with: the low products at one location (with
 * their cost and preferred supplier), every supplier, and the location names.
 * Null when the company has no location by that name.
 */
export async function reorderCandidates(
  db: Client,
  orgId: string,
  location: string,
): Promise<{ lines: ReorderLine[]; suppliers: ReorderSupplier[]; locations: string[] } | null> {
  const locations = (await db.query<{ name: string }>("SELECT name FROM locations WHERE org_id = $1 ORDER BY location_id", [orgId])).rows.map((r) => r.name);
  if (!locations.includes(location)) return null;
  const { rows: lines } = await db.query<ReorderLine>(
    `SELECT p.sku, p.name, p.unit, sl.on_hand, p.reorder_point, p.reorder_qty AS suggested_qty,
            p.unit_cost::float8 AS unit_cost, s.name AS supplier
       FROM stock_levels sl
       JOIN products p  ON p.org_id = sl.org_id AND p.product_id = sl.product_id
       JOIN locations l ON l.org_id = sl.org_id AND l.location_id = sl.location_id
       LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.preferred_supplier_id
      WHERE sl.org_id = $1 AND l.name = $2 AND sl.on_hand <= p.reorder_point
      ORDER BY s.name NULLS LAST, p.name
      LIMIT 100`,
    [orgId, location],
  );
  const { rows: suppliers } = await db.query<ReorderSupplier>(
    "SELECT name, lead_time_days, min_order_value::float8 AS min_order_value FROM suppliers WHERE org_id = $1 ORDER BY name",
    [orgId],
  );
  return { lines, suppliers, locations };
}

/** The company's currency code from its settings, or null when none are saved. */
export async function companyCurrency(db: Client, orgId: string): Promise<string | null> {
  const { rows } = await db.query<{ currency: string }>("SELECT currency FROM company_settings WHERE org_id = $1", [orgId]);
  return rows[0]?.currency ?? null;
}

/** Escapes % and _ so a user's text is matched literally inside ILIKE. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}
