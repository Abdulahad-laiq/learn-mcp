import { asTenant, withOwnerDb } from "./owner-db";

// Test data for the row-level security and cross-tenant tests: a company with
// the sample stockroom (migration 0020's seed_inventory_demo) in every
// inventory table, plus rows that only it has, named after its marker: a
// supplier called the marker, a product from that supplier with stock and a
// movement, and a draft purchase order whose note names the marker.

/** The SKU of a company's marker product, from its marker ("Alpha Only Traders" -> MK-ALPHA). */
export function markerSku(marker: string): string {
  return `MK-${marker.split(" ")[0]!.toUpperCase()}`;
}

export async function seed(org: string, marker: string): Promise<void> {
  await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [org]));
  const sku = markerSku(marker);
  await asTenant(org, async (db) => {
    // Its own settings row (migration 0009), so the matrix has a row to attack.
    await db.query("INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 50000, 'seed') ON CONFLICT DO NOTHING", [org]);
    // A supplier terms document with one passage (migration 0010). Any 1,024 numbers will do for the vector here.
    await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'seed-terms', 'Seed terms', 'seed') ON CONFLICT DO NOTHING", [org]);
    await db.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'seed-terms', 1, $2, array_fill(0.01::real, ARRAY[1024])::vector, 'seed') ON CONFLICT DO NOTHING",
      [org, `Seed rule for ${marker}.`],
    );
    // Its plan and one Checkout session (migration 0018, step 20). No subscription ID: it must be unique.
    await db.query("INSERT INTO company_plans (org_id, plan_id, status, last_event_at) VALUES ($1, 'team', 'active', now()) ON CONFLICT DO NOTHING", [org]);
    await db.query("INSERT INTO checkout_sessions (session_id, org_id, plan_id, created_by) VALUES ($1, $2, 'team', 'seed')", [
      `cs_seed_${crypto.randomUUID().replace(/-/g, "")}`,
      org,
    ]);
    // The marker rows: a supplier, a product (below its reorder point, so it is "low"), its stock and movement, and a PO.
    await db.query("INSERT INTO suppliers (org_id, name, lead_time_days) VALUES ($1, $2, 4) ON CONFLICT DO NOTHING", [org, marker]);
    await db.query(
      `INSERT INTO products (org_id, sku, name, unit_cost, reorder_point, reorder_qty, preferred_supplier_id, description)
       SELECT $1, $2, $3, 100, 10, 20, supplier_id, $4 FROM suppliers WHERE org_id = $1 AND name = $5
       ON CONFLICT DO NOTHING`,
      [org, sku, `${marker} Crate`, `A wooden crate sold only by ${marker}.`, marker],
    );
    await db.query(
      `INSERT INTO stock_levels (org_id, product_id, location_id, on_hand)
       SELECT $1, p.product_id, l.location_id, 3 FROM products p JOIN locations l ON l.org_id = p.org_id AND l.name = 'Main stockroom'
        WHERE p.org_id = $1 AND p.sku = $2 ON CONFLICT DO NOTHING`,
      [org, sku],
    );
    await db.query(
      `INSERT INTO stock_movements (org_id, product_id, location_id, qty_change, reason, note, created_by, idempotency_key)
       SELECT $1, p.product_id, l.location_id, 3, 'received', $3, 'seed', $4 FROM products p JOIN locations l ON l.org_id = p.org_id AND l.name = 'Main stockroom'
        WHERE p.org_id = $1 AND p.sku = $2 ON CONFLICT DO NOTHING`,
      [org, sku, `Delivery from ${marker}`, `seed-marker-${sku}`],
    );
    await db.query(
      `INSERT INTO purchase_orders (org_id, po_no, supplier_id, location_id, note, created_by)
       SELECT $1, 'PO-9001', s.supplier_id, l.location_id, $2, 'seed' FROM suppliers s JOIN locations l ON l.org_id = s.org_id AND l.name = 'Main stockroom'
        WHERE s.org_id = $1 AND s.name = $3 ON CONFLICT DO NOTHING`,
      [org, `Restock for ${marker}`, marker],
    );
    await db.query(
      `INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost)
       SELECT $1, po.po_id, p.product_id, 20, 100 FROM purchase_orders po JOIN products p ON p.org_id = po.org_id AND p.sku = $2
        WHERE po.org_id = $1 AND po.po_no = 'PO-9001' ON CONFLICT DO NOTHING`,
      [org, sku],
    );
  });
}
