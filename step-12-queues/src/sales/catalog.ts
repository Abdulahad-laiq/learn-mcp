import type { Client } from "pg";

// What the order form offers: the company's customers and products. Fixed SQL,
// with the company as a parameter, run inside forTenant (row-level security
// filters by company too, so a missing WHERE would still leak nothing).

/** At most this many of each, so the form's payload stays small (lesson 20.3). */
export const CATALOG_LIMIT = 200;

export interface Catalog {
  customers: { name: string; city: string }[];
  products: { name: string; category: string; list_price: number }[];
  /** True when a list was cut at CATALOG_LIMIT. */
  truncated: boolean;
}

export async function readCatalog(db: Client, orgId: string): Promise<Catalog> {
  // One more than the limit, to know whether anything was cut.
  const customers = await db.query<{ name: string; city: string }>(
    "SELECT name, city FROM customers WHERE org_id = $1 ORDER BY name LIMIT $2",
    [orgId, CATALOG_LIMIT + 1],
  );
  const products = await db.query<{ name: string; category: string; list_price: number }>(
    `SELECT p.name, c.name AS category, p.list_price::float8 AS list_price
       FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 ORDER BY p.name LIMIT $2`,
    [orgId, CATALOG_LIMIT + 1],
  );
  return {
    customers: customers.rows.slice(0, CATALOG_LIMIT),
    products: products.rows.slice(0, CATALOG_LIMIT),
    truncated: customers.rows.length > CATALOG_LIMIT || products.rows.length > CATALOG_LIMIT,
  };
}
