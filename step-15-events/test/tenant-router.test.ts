import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, mcpRequest, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// The tenant router: a shared-tier company's data is in the shared database,
// an enterprise company's in its own database (here, the test run's database
// for HYPERDRIVE_TENANT_BIGRETAIL), and the same tools serve both without
// knowing which.

const BINDING = "HYPERDRIVE_TENANT_BIGRETAIL";

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

/** As the owner of the dedicated test database, with one company set. */
async function inDedicated<T>(orgId: string, work: (db: Client) => Promise<T>): Promise<T> {
  const urls = JSON.parse((env as unknown as { TEST_TENANT_OWNER_URLS: string }).TEST_TENANT_OWNER_URLS) as Record<string, string>;
  const client = new Client({ connectionString: urls[BINDING] });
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

async function setTier(orgId: string, tier: "shared" | "dedicated", binding: string | null): Promise<void> {
  await asTenant(orgId, (db) =>
    db.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
      [orgId, tier, binding],
    ),
  );
}

const count = (db: Client, table: string, orgId: string) =>
  db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]).then((r) => r.rows[0].n as number);

const MARKER = "Big Retail Flagship Store";

// Ayesha's company is on the shared tier; Zara's is the enterprise company.
let ayesha: TestUser;
let zara: TestUser;

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha Shared");
  zara = await signUpAndConnect("Zara Enterprise");
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]));
  // Zara's company: the demo sales and one customer only it has, in ITS OWN database.
  await setTier(orgIdOf(zara), "dedicated", BINDING);
  await inDedicated(orgIdOf(zara), async (db) => {
    await db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(zara)]);
    await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, 'flagship@example.com', 'Karachi')", [orgIdOf(zara), MARKER]);
  });
}, SLOW);

afterEach(() => useToken(undefined));

describe("the tenants table", () => {
  it("routes a company with no row to the shared tier", async () => {
    useToken(ayesha.token);
    const reply = await callTool("list_orders", { limit: 50 });
    expect((reply.result.structuredContent.orders as unknown[]).length).toBe(50);
  }, SLOW);

  it("lets the Worker's role read only its own company's row, and never write", async () => {
    const seen = await forTenant({ orgId: orgIdOf(zara) }, async (db) => ({
      // forTenant routed Zara to her database, which has an (empty) tenants table of its own.
      rowsHere: (await db.query("SELECT count(*)::int AS n FROM tenants")).rows[0].n,
    }));
    expect(seen.rowsHere).toBe(0);

    const shared = await forTenant({ orgId: orgIdOf(ayesha) }, async (db) => (await db.query("SELECT org_id FROM tenants")).rows);
    // Zara's row exists in the shared database, but Ayesha's transaction can't see it.
    expect(shared).toEqual([]);

    await expect(
      forTenant({ orgId: orgIdOf(ayesha) }, (db) => db.query("INSERT INTO tenants (org_id, tier) VALUES ($1, 'shared')", [orgIdOf(ayesha)])),
    ).rejects.toMatchObject({ code: "42501" }); // permission denied
  }, SLOW);

  it("refuses a row that doesn't make sense", async () => {
    await expect(setTier("org_bad_row", "dedicated", null)).rejects.toMatchObject({ code: "23514" });
    await expect(setTier("org_bad_row", "shared", BINDING)).rejects.toMatchObject({ code: "23514" });
    await expect(setTier("org_bad_row", "dedicated", "HYPERDRIVE")).rejects.toMatchObject({ code: "23514" });
  }, SLOW);
});

describe("an enterprise company", () => {
  it("reads from its own database, through the same tools", async () => {
    useToken(zara.token);
    const orders = await callTool("list_orders", { limit: 50, customer: "Flagship" });
    expect(orders.result.isError).toBeFalsy();
    // The marker customer exists only in the dedicated database and has no orders yet.
    expect(orders.result.structuredContent.orders).toEqual([]);

    const summary = await callTool("get_sales_summary", { group_by: "month" });
    expect((summary.result.structuredContent as { totals: { orders: number } }).totals.orders).toBe(245);
  }, SLOW);

  it("writes to its own database, and nothing lands in the shared one", async () => {
    const product = await inDedicated(orgIdOf(zara), async (db) => (await db.query("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT 1", [orgIdOf(zara)])).rows[0].name as string);
    useToken(zara.token);
    const reply = await callTool("create_order", { customer: MARKER, items: [{ product, quantity: 2 }] });
    expect(reply.result.isError, reply.result.content[0]?.text).toBeFalsy();
    const orderNo = (reply.result.structuredContent as { order_no: string }).order_no;

    const inOwn = await inDedicated(orgIdOf(zara), async (db) => (await db.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_no = $2", [orgIdOf(zara), orderNo])).rowCount);
    expect(inOwn).toBe(1);
    const inShared = await asTenant(orgIdOf(zara), async (db) => ({
      orders: await count(db, "orders", orgIdOf(zara)),
      customers: await count(db, "customers", orgIdOf(zara)),
      products: await count(db, "products", orgIdOf(zara)),
    }));
    expect(inShared).toEqual({ orders: 0, customers: 0, products: 0 });
  }, SLOW);

  it("never shows up for a shared-tier company, and the shared company never shows up there", async () => {
    useToken(ayesha.token);
    const customers = await callTool("list_orders", { limit: 50, customer: "Flagship" });
    expect(customers.result.structuredContent.orders).toEqual([]);
    const ayeshaInDedicated = await inDedicated(orgIdOf(ayesha), (db) => count(db, "orders", orgIdOf(ayesha)));
    expect(ayeshaInDedicated).toBe(0);
  }, SLOW);

  it("gets replies that don't reveal the tier or the database", async () => {
    useToken(zara.token);
    for (const [tool, args] of [
      ["list_orders", { limit: 5 }],
      ["get_sales_summary", { group_by: "product" }],
      ["describe_schema", {}],
    ] as const) {
      const reply = await callTool(tool, args);
      expect(JSON.stringify(reply.result), tool).not.toMatch(/dedicated|HYPERDRIVE|bigretail/i);
    }
  }, SLOW);
});

describe("a dedicated company whose database isn't configured", () => {
  it("is refused, never served from the shared database", async () => {
    const yusuf = await signUpAndConnect("Yusuf Misrouted");
    // Give him rows in the SHARED database, then point his company at a binding
    // this Worker doesn't have. If the router fell back to shared, he'd see them.
    await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(yusuf)]));
    await setTier(orgIdOf(yusuf), "dedicated", "HYPERDRIVE_TENANT_NOT_DEPLOYED");
    useToken(yusuf.token);
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/call", { name: "list_orders", arguments: { limit: 5 } }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/SO-\d+/);
  }, SLOW);
});
