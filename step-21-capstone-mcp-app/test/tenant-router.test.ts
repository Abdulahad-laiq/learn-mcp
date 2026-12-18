import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, mcpRequest, SLOW, useToken } from "./mcp";
import { asTenant, withOwnerDb } from "./owner-db";

// The tenant router (step 7). Stockroom Inventory starts with every company on
// the shared tier (NOTES.md: no enterprise client yet), so this Worker has no
// HYPERDRIVE_TENANT_* binding. The router stays, and these tests prove its two
// promises still hold: no row means shared, and a company marked dedicated is
// refused rather than ever served from the shared database.

const BINDING = "HYPERDRIVE_TENANT_BIGRETAIL";

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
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

let ayesha: TestUser;
let zara: TestUser;

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha Shared");
  zara = await signUpAndConnect("Zara Explicit");
  await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [orgIdOf(ayesha)]));
  // Zara's company has an explicit shared row in the directory.
  await setTier(orgIdOf(zara), "shared", null);
}, SLOW);

afterEach(() => useToken(undefined));

describe("the tenants table", () => {
  it("routes a company with no row to the shared tier", async () => {
    useToken(ayesha.token);
    const reply = await callTool("get_stock_levels", {});
    expect((reply.result.structuredContent.rows as unknown[]).length).toBe(12);
  }, SLOW);

  it("lets the Worker's role read only its own company's row, and never write", async () => {
    const own = await forTenant({ orgId: orgIdOf(zara) }, async (db) => (await db.query("SELECT org_id FROM tenants")).rows);
    expect(own).toEqual([{ org_id: orgIdOf(zara) }]);
    // Zara's row exists, but Ayesha's transaction can't see it.
    const other = await forTenant({ orgId: orgIdOf(ayesha) }, async (db) => (await db.query("SELECT org_id FROM tenants")).rows);
    expect(other).toEqual([]);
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

describe("a dedicated company whose database isn't configured", () => {
  it("is refused, never served from the shared database", async () => {
    const yusuf = await signUpAndConnect("Yusuf Misrouted");
    // Give him rows in the SHARED database, then point his company at a binding
    // this Worker doesn't have. If the router fell back to shared, he'd see them.
    await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [orgIdOf(yusuf)]));
    await setTier(orgIdOf(yusuf), "dedicated", "HYPERDRIVE_TENANT_NOT_DEPLOYED");
    useToken(yusuf.token);
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/call", { name: "get_stock_levels", arguments: {} }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toMatch(/Basmati|BR-5K/);
  }, SLOW);
});
