import { asTenant, withOwnerDb } from "./owner-db";

// Test data for the row-level security tests: a company with the demo sales
// in every table, plus one customer and one order that only it has (a marker).

/** Staging tables the copy function doesn't fill: give each company a copy of the demo rows. */
const DERIVED = ["staging.sales_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf"];

export async function seed(org: string, marker: string): Promise<void> {
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [org]));
  await asTenant(org, async (db) => {
    for (const table of DERIVED) {
      const cols = (
        await db.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema || '.' || table_name = $1 AND column_name <> 'org_id' ORDER BY ordinal_position",
          [table],
        )
      ).rows.map((r: { column_name: string }) => r.column_name);
      // Owner connection: on Neon it bypasses the policy, which is what lets one statement read demo and write org.
      await db.query(`INSERT INTO ${table} (org_id, ${cols.join(", ")}) SELECT $1, ${cols.join(", ")} FROM ${table} WHERE org_id = 'org_demo_stockroom' ON CONFLICT DO NOTHING`, [org]);
    }
    // Its own settings row (migration 0009), so the matrix has a row to attack.
    await db.query("INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 50000, 'seed') ON CONFLICT DO NOTHING", [org]);
    // Its own playbook row (migration 0012, step 10), for the same reason.
    await db.query(
      "INSERT INTO company_playbooks (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by) VALUES ($1, 100000, ARRAY[$2], '{}', 'seed') ON CONFLICT DO NOTHING",
      [org, `Seed term for ${marker}.`],
    );
    // A policy document with one passage (migration 0010), so the matrix has a
    // passage to attack. Any 1,024 numbers will do for the vector here.
    await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'seed-policy', 'Seed policy', 'seed') ON CONFLICT DO NOTHING", [org]);
    await db.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'seed-policy', 1, $2, array_fill(0.01::real, ARRAY[1024])::vector, 'seed') ON CONFLICT DO NOTHING",
      [org, `Seed rule for ${marker}.`],
    );
    // An import with one failed row (migration 0013, step 12), for the same reason.
    const importId = crypto.randomUUID();
    await db.query("INSERT INTO imports (org_id, import_id, created_by, rows_total, orders_total, batches_total) VALUES ($1, $2, 'seed', 1, 1, 1)", [org, importId]);
    await db.query("INSERT INTO import_failures (org_id, import_id, row_number, order_ref, problem, reason) VALUES ($1, $2, 2, 'SEED', 'bad_date', $3)", [org, importId, `Seed failure for ${marker}.`]);
    // A built sales report (migration 0014, step 13), whose totals name the marker.
    await db.query(
      "INSERT INTO sales_reports (org_id, report_id, created_by, year, period_start, period_end, status, stage, totals) VALUES ($1, $2, 'seed', 2025, '2025-01-01', '2026-01-01', 'ready', 'waiting_for_approval', $3::jsonb)",
      [org, crypto.randomUUID(), JSON.stringify({ period: { from: "2025-01", to: "2025-12" }, topCustomers: [{ name: marker }] })],
    );
    // Its event stream and one event (migration 0017, step 15), whose payload names the marker.
    await db.query("INSERT INTO event_streams (org_id, last_position) VALUES ($1, 1) ON CONFLICT DO NOTHING", [org]);
    await db.query(
      "INSERT INTO event_outbox (org_id, position, event_id, name, data, caused_by) VALUES ($1, 1, $2, 'order.created', $3::jsonb, 'seed') ON CONFLICT DO NOTHING",
      [org, crypto.randomUUID(), JSON.stringify({ order_no: "SO-SEED", customer: marker, total: 1, order_date: "2026-12-01" })],
    );
    // Its plan and one Checkout session (migration 0018, step 20), so the
    // matrix has billing rows to attack. No subscription ID: it must be unique.
    await db.query("INSERT INTO company_plans (org_id, plan_id, status, last_event_at) VALUES ($1, 'team', 'active', now()) ON CONFLICT DO NOTHING", [org]);
    await db.query("INSERT INTO checkout_sessions (session_id, org_id, plan_id, created_by) VALUES ($1, $2, 'team', 'seed')", [
      `cs_seed_${crypto.randomUUID().replace(/-/g, "")}`,
      org,
    ]);
    // A customer and the newest order that only this company has.
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore')", [org, marker, `${marker.split(" ")[0]!.toLowerCase()}@example.com`]);
    await db.query(
      "INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, $3, customer_id, '2026-12-31' FROM customers WHERE org_id = $1 AND name = $2",
      [org, marker, `SO-${marker.split(" ")[0]!.toUpperCase()}`],
    );
    await db.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) SELECT $1, o.order_id, p.product_id, 1, p.list_price FROM orders o, (SELECT product_id, list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 1) p WHERE o.org_id = $1 AND o.order_no = $2",
      [org, `SO-${marker.split(" ")[0]!.toUpperCase()}`],
    );
  });
}

