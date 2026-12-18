import { describe, expect, it } from "vitest";
import { forTenant, withConnection } from "../src/db";
import { withOwnerDb } from "./owner-db";

// The Worker connects as the connector role stockroom_app (migration 0006),
// never as the owner. These tests prove what that role is, and is not.

/** The Postgres error code a statement run as the Worker fails with. */
async function codeOf(sql: string): Promise<string> {
  try {
    await withConnection((db) => db.query(sql));
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  throw new Error(`expected the Worker's role to be refused: ${sql}`);
}

describe("the connector role", () => {
  it("is the role the Worker signs in as, and is not the owner", async () => {
    const row = await withConnection(async (db) => (await db.query<{ me: string }>("SELECT current_user AS me")).rows[0]);
    expect(row?.me).toBe("stockroom_app");
  });

  it("does not bypass row-level security, and has no other powers", async () => {
    // Read from the catalog as the owner. A role made in the Neon console or API
    // would show rolbypassrls = true here, and would skip every policy.
    const role = await withOwnerDb(
      async (db) =>
        (
          await db.query(
            "SELECT rolbypassrls, rolsuper, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname = 'stockroom_app'",
          )
        ).rows[0],
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
  });

  it("is not a member of neon_superuser or any other role", async () => {
    const memberships = await withOwnerDb(
      async (db) =>
        (
          await db.query(
            "SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'stockroom_app'",
          )
        ).rows,
    );
    expect(memberships).toEqual([]);
  });

  it("can read and write business rows, as a company", async () => {
    // Inside forTenant (a transaction that sets the company) it may insert, read
    // and update. The throw rolls the whole thing back, leaving no row behind.
    class Undo {
      constructor(readonly seen: unknown) {}
    }
    const seen = await forTenant({ orgId: "org_app_role_probe" }, async (db) => {
      await db.query("INSERT INTO locations (org_id, name) VALUES ('org_app_role_probe', 'Probe')");
      const read = (await db.query("SELECT count(*)::int AS n FROM locations")).rows[0];
      const removed = (await db.query("UPDATE locations SET name = 'Probe 2' WHERE name = 'Probe'")).rowCount;
      throw new Undo({ read, removed });
    }).catch((error: unknown) => {
      if (error instanceof Undo) return error.seen;
      throw error;
    });
    expect(seen).toEqual({ read: { n: 1 }, removed: 1 });
  });

  it("cannot change the schema", async () => {
    // 42501 = insufficient_privilege (and 42P07/42501 style refusals), never success.
    expect(await codeOf("CREATE TABLE sneaky (id int)")).toBe("42501");
    expect(await codeOf("ALTER TABLE purchase_orders ADD COLUMN sneaky int")).toBe("42501");
    expect(await codeOf("DROP TABLE purchase_order_lines")).toBe("42501");
    expect(await codeOf("CREATE SCHEMA sneaky")).toBe("42501");
  });

  it("cannot TRUNCATE, because row-level security does not apply to TRUNCATE", async () => {
    expect(await codeOf("TRUNCATE stock_movements")).toBe("42501");
  });

  it("cannot touch the migration record or run the seed function", async () => {
    expect(await codeOf("SELECT * FROM schema_migrations")).toBe("42501");
    expect(await codeOf("SELECT seed_inventory_demo('org_x')")).toBe("42501");
  });

  it("can't rewrite or delete the stock movement log, which is append-only", async () => {
    expect(await codeOf("UPDATE stock_movements SET qty_change = 1")).toBe("42501");
    expect(await codeOf("DELETE FROM stock_movements")).toBe("42501");
    expect(await codeOf("DELETE FROM purchase_orders")).toBe("42501");
  });
});
