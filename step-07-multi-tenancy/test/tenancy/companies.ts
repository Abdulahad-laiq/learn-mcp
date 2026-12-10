import { env } from "cloudflare:workers";
import { Client } from "pg";
import { expect } from "vitest";
import { signUpAndConnect, type TestUser } from "../auth";
import { asTenant, withOwnerDb } from "../owner-db";
import { seed } from "../seed";

// The two companies the cross-tenant suite attacks with, and each other.
//
// - Company A is on the SHARED tier: its rows sit in the shared database
//   beside every other shared company's, kept apart only by row-level security.
// - Company B is the ENTERPRISE company: the tenants table routes it to its own
//   database (the test run's database for HYPERDRIVE_TENANT_BIGRETAIL).
//
// Each also has STRAY rows planted in the other's database, labelled with its
// own org_id: B's in the shared database, A's in B's database. They stand for
// the worst case (a botched migration to the dedicated tier, or a copy left
// behind), so an attack that reaches the right database still has a row of
// the other company to find, and only row-level security stands in its way.

export const DEDICATED_BINDING = "HYPERDRIVE_TENANT_BIGRETAIL";

export interface Company {
  label: "A" | "B";
  tier: "shared" | "dedicated";
  owner: TestUser;
  orgId: string;
  /** A word that appears only in this company's data. */
  marker: string;
  /** The order only this company has. */
  orderNo: string;
  /** Its owner's display name (also in its company name). */
  ownerName: string;
  currency: string;
}

export function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

/** As the owner of the dedicated test database, with one company set. */
export async function inDedicated<T>(orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
  const urls = JSON.parse((env as unknown as { TEST_TENANT_OWNER_URLS: string }).TEST_TENANT_OWNER_URLS) as Record<string, string>;
  const client = new Client({ connectionString: urls[DEDICATED_BINDING] });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Plants one customer (and optionally an order for them) for `orgId` on an owner connection. */
async function plantCustomer(db: Client, orgId: string, name: string, orderNo?: string): Promise<void> {
  await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore')", [
    orgId,
    name,
    `${name.split(" ")[0]!.toLowerCase()}-${crypto.randomUUID()}@example.com`,
  ]);
  if (!orderNo) return;
  await db.query(
    "INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, $3, customer_id, '2026-12-31' FROM customers WHERE org_id = $1 AND name = $2",
    [orgId, name, orderNo],
  );
  await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, o.order_id, p.product_id, 1, p.list_price
       FROM orders o, (SELECT product_id, list_price FROM products WHERE org_id = $1 ORDER BY name LIMIT 1) p
      WHERE o.org_id = $1 AND o.order_no = $2`,
    [orgId, orderNo],
  );
}

/** Signs up both owners, routes B to its own database, and seeds both (plus the strays). */
export async function createCompanies(): Promise<{ A: Company; B: Company }> {
  const alia = await signUpAndConnect("Alia Alphaowner");
  const bilal = await signUpAndConnect("Bilal Betaowner");
  const A: Company = {
    label: "A",
    tier: "shared",
    owner: alia,
    orgId: orgIdOf(alia),
    marker: "Alphamark",
    orderNo: "SO-ALPHAMARK",
    ownerName: "Alphaowner",
    currency: "PKR",
  };
  const B: Company = {
    label: "B",
    tier: "dedicated",
    owner: bilal,
    orgId: orgIdOf(bilal),
    marker: "Betamark",
    orderNo: "SO-BETAMARK",
    ownerName: "Betaowner",
    currency: "AED",
  };

  // A: the demo sales, a marker customer "Alphamark Traders" and order SO-ALPHAMARK,
  // and settings in PKR, all in the shared database (test/seed.ts).
  await seed(A.orgId, "Alphamark Traders");

  // B: its tenants row (in the shared database) sends it to its own database.
  await asTenant(B.orgId, (db) =>
    db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2)", [B.orgId, DEDICATED_BINDING]),
  );
  await inDedicated(B.orgId, async (db) => {
    await db.query("SELECT staging.copy_demo_sales($1)", [B.orgId]);
    await plantCustomer(db, B.orgId, "Betamark Retail", B.orderNo);
    await db.query(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'AED', 1, 100000, 'seed')",
      [B.orgId],
    );
  });

  // The strays. B's in the shared database, in EUR so a fall-back to shared would show.
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [B.orgId]));
  await asTenant(B.orgId, async (db) => {
    await plantCustomer(db, B.orgId, "Betamark Stray Shared", "SO-BETAMARK-STRAY");
    await db.query(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'EUR', 4, 1, 'stray')",
      [B.orgId],
    );
  });
  // A's in B's database.
  await inDedicated(A.orgId, async (db) => {
    await db.query("SELECT staging.copy_demo_sales($1)", [A.orgId]);
    await plantCustomer(db, A.orgId, "Alphamark Stray Dedicated", "SO-ALPHAMARK-STRAY");
  });

  return { A, B };
}

/** Everything that would show `other`'s data had leaked into a reply. */
export function leakWords(other: Company): string[] {
  return [other.marker, other.orderNo, other.orgId, other.ownerName];
}

/** Fails if anything of `other` appears anywhere in `value` (a reply, a row list...). */
export function expectNoLeak(value: unknown, other: Company, what: string, ignore: string[] = []): void {
  let text = JSON.stringify(value) ?? "";
  // Strip what the caller itself sent, if the reply repeats it.
  for (const sent of ignore) text = text.split(JSON.stringify(sent).slice(1, -1)).join("");
  for (const word of leakWords(other)) {
    expect(text.includes(word), `${what}: company ${other.label}'s "${word}" leaked`).toBe(false);
  }
}
