import { beforeAll, describe, expect, it, vi } from "vitest";
import { safeErrorSummary } from "../src/safe-error";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, SLOW, useToken } from "./mcp";
import { TABLES } from "./matrix";
import { withOwnerDb } from "./owner-db";
import { seed } from "./seed";

// What can still go wrong when the rows themselves are safe (book lesson 19.10),
// and the data matrix (lesson 19.12) run through the real tools over /mcp.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

const MARK_A = "Alpha Only Traders";
const MARK_B = "Beta Only Traders";

let alpha: TestUser;
let beta: TestUser;

beforeAll(async () => {
  alpha = await signUpAndConnect("Alpha Matrix");
  beta = await signUpAndConnect("Beta Matrix");
  await seed(orgIdOf(alpha), MARK_A);
  await seed(orgIdOf(beta), MARK_B);
}, 120_000);

/** Calls a tool as one of the two companies and returns everything the model would see. */
async function asUser(user: TestUser, tool: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; all: string }> {
  useToken(user.token);
  const reply = await callTool(tool, args);
  const result = reply.result ?? {};
  return {
    isError: Boolean(result.isError ?? reply.error),
    text: result.content?.[0]?.text ?? "",
    all: JSON.stringify(reply.error ?? result),
  };
}

describe("the data matrix, through the real tools", () => {
  // Every tool that reads company data, with arguments that put the marker row on the page.
  const READS: [string, Record<string, unknown>][] = [
    ["list_suppliers", {}],
    ["get_stock_levels", {}],
    ["get_stock_levels", { low_only: true }],
    ["list_low_stock", {}],
    ["find_products", { query: "Crate" }],
    ["list_purchase_orders", {}],
    ["get_purchase_order", { po_no: "PO-9001" }],
  ];

  for (const [tool, args] of READS) {
    it(`${tool} ${JSON.stringify(args).slice(0, 50)}: each company sees its own marker and never the other's`, async () => {
      for (const [me, mine, theirs] of [[alpha, MARK_A, MARK_B], [beta, MARK_B, MARK_A]] as const) {
        const seen = await asUser(me, tool, args);
        expect(seen.isError, seen.text).toBe(false);
        expect(seen.all, `${tool} should show ${mine}`).toContain(mine);
        expect(seen.all, `${tool} must not show ${theirs}`).not.toContain(theirs);
      }
    }, SLOW);
  }

  it("get_inventory_kpis counts only the caller's rows", async () => {
    for (const me of [alpha, beta]) {
      const seen = await asUser(me, "get_inventory_kpis", {});
      // 12 sample products + this company's marker product; 2 open orders (PO-1001 and PO-9001).
      expect(JSON.parse(seen.all).structuredContent).toMatchObject({ products: 13, open_purchase_orders: 2 });
    }
  }, SLOW);

  it("create_purchase_order writes into the caller's company only", async () => {
    const made = await asUser(alpha, "create_purchase_order", { supplier: MARK_A, lines: [{ sku: "MK-ALPHA", qty: 2 }] });
    expect(made.isError, made.text).toBe(false);
    const poNo = JSON.parse(made.all).structuredContent.po_no as string;
    expect((await asUser(alpha, "list_purchase_orders", {})).all).toContain(poNo);
    expect((await asUser(beta, "list_purchase_orders", {})).all).not.toContain(poNo);
  }, SLOW);
});

describe("a 'not found' looks the same whether the row is missing or belongs to someone else", () => {
  const strip = (text: string, name: string) => text.split(name).join("<name>");

  it("create_purchase_order: another company's supplier gets the same refusal as one that never existed", async () => {
    const lines = [{ sku: "SG-1K", qty: 1 }];
    const theirs = await asUser(beta, "create_purchase_order", { supplier: MARK_A, lines }); // exists, but only in Alpha's company
    const nobody = await asUser(beta, "create_purchase_order", { supplier: "Nobody Anywhere Ltd", lines }); // exists nowhere
    expect(theirs.isError).toBe(true);
    expect(nobody.isError).toBe(true);
    expect(strip(theirs.text, MARK_A)).toBe(strip(nobody.text, "Nobody Anywhere Ltd"));
  }, SLOW);

  it("record_stock_movement: another company's SKU gets the same refusal as one that never existed", async () => {
    const args = { reason: "received", quantity: 1, idempotency_key: `gaps-${crypto.randomUUID()}` };
    const theirs = await asUser(beta, "record_stock_movement", { ...args, sku: "MK-ALPHA" });
    const nobody = await asUser(beta, "record_stock_movement", { ...args, sku: "MK-NOBODY" });
    expect(theirs.isError).toBe(true);
    expect(strip(theirs.text, "MK-ALPHA")).toBe(strip(nobody.text, "MK-NOBODY"));
  }, SLOW);

  it("get_purchase_order: another company's order number reads as missing", async () => {
    const made = await asUser(alpha, "create_purchase_order", { supplier: MARK_A, lines: [{ sku: "MK-ALPHA", qty: 1 }] });
    const poNo = JSON.parse(made.all).structuredContent.po_no as string;
    const theirs = await asUser(beta, "get_purchase_order", { po_no: poNo });
    const nobody = await asUser(beta, "get_purchase_order", { po_no: "PO-99999" });
    expect(theirs.isError).toBe(true);
    expect(theirs.all).not.toContain(MARK_A);
    expect(strip(theirs.text, poNo)).toBe(strip(nobody.text, "PO-99999"));
  }, SLOW);
});

describe("the connector role cannot reach what row-level security does not cover", () => {
  async function catalog<T>(sql: string): Promise<T[]> {
    return withOwnerDb(async (db) => (await db.query(sql)).rows as T[]);
  }

  it("no SECURITY DEFINER function is executable by it except step 20's two narrow billing lookups (a definer function runs as its owner and skips every policy)", async () => {
    const reachable = await catalog<{ fn: string; result: string }>(`
      SELECT n.nspname || '.' || p.proname AS fn, pg_get_function_result(p.oid) AS result
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')
      ORDER BY 1`);
    // The Stripe webhook has no signed-in company, so these two (migration
    // 0018) are the one door past the policies: each takes a Stripe ID and
    // returns a single company ID (text), never rows. Anything else here is a leak.
    expect(reachable).toEqual([
      { fn: "public.billing_org_for_checkout_session", result: "text" },
      { fn: "public.billing_org_for_subscription", result: "text" },
    ]);
  });

  it("every view in the data schemas is security_invoker (a normal view runs as its owner and skips the policy)", async () => {
    const risky = await catalog<{ view: string }>(`
      SELECT n.nspname || '.' || c.relname AS view
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'v' AND n.nspname IN ('public', 'staging')
        AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)`);
    expect(risky).toEqual([]);
  });

  it("no materialized view is readable by it (a materialized view stores rows of every company, with no policy)", async () => {
    const reachable = await catalog<{ view: string }>(`
      SELECT n.nspname || '.' || c.relname AS view
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'm' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND has_table_privilege('stockroom_app', c.oid, 'SELECT')`);
    expect(reachable).toEqual([]);
  });

  it("neither the connector role nor the owner may TRUNCATE a company table (row-level security does not apply to TRUNCATE)", async () => {
    const owner = (await catalog<{ me: string }>("SELECT current_user AS me"))[0]!.me;
    for (const table of TABLES) {
      const can = await catalog<{ connector: boolean; owner: boolean }>(
        `SELECT has_table_privilege('stockroom_app', '${table}', 'TRUNCATE') AS connector, has_table_privilege('${owner}', '${table}', 'TRUNCATE') AS owner`,
      );
      expect(can[0], table).toEqual({ connector: false, owner: false });
    }
    // And the statement itself is refused, not merely the privilege bit unset.
    const code = await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("TRUNCATE public.purchase_order_lines");
        return "it ran";
      } catch (error) {
        return (error as { code?: string }).code;
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(code).toBe("42501");
  });
});

describe("rows stay out of logs and errors", () => {
  it("a Postgres error is logged as its code and table, never its message or detail", () => {
    const unique = Object.assign(new Error('duplicate key value violates unique constraint "orders_org_id_order_no_key"'), {
      code: "23505",
      severity: "ERROR",
      schema: "public",
      table: "orders",
      constraint: "orders_org_id_order_no_key",
      detail: "Key (org_id, order_no)=(org_secret_company, SO-1042) already exists.",
    });
    const line = safeErrorSummary(unique);
    expect(line).toBe("postgres error 23505, table public.orders, constraint orders_org_id_order_no_key");
    expect(line).not.toMatch(/org_secret_company|SO-1042|Key \(/);
  });

  it("other errors are logged by name only, and a non-error as 'unknown error'", () => {
    expect(safeErrorSummary(new TypeError("customer 'Khyber Wholesale' is broken"))).toBe("TypeError");
    expect(safeErrorSummary("a string with a row: 42")).toBe("unknown error");
  });

  it("a failing tool call writes no row values to the log and none to the model", async () => {
    // A trigger whose message and detail quote the row, like a real constraint error would.
    await withOwnerDb(async (db) => {
      await db.query(`CREATE OR REPLACE FUNCTION public.test_leaky_error() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.qty = 888 THEN
            RAISE EXCEPTION 'bad row for customer Khyber Wholesale' USING DETAIL = 'Key (qty)=(888) is secret-row-value', ERRCODE = 'P0001';
          END IF;
          RETURN NEW;
        END $$`);
      await db.query("CREATE TRIGGER test_leaky_error BEFORE INSERT ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION public.test_leaky_error()");
    });
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" "));
    });
    try {
      const reply = await asUser(alpha, "create_purchase_order", { supplier: MARK_A, lines: [{ sku: "MK-ALPHA", qty: 888 }] });
      expect(reply.isError).toBe(true);
      expect(reply.all).not.toMatch(/secret-row-value|Khyber|888 is/);
      const log = logged.join("\n");
      expect(log, "the failure should have been logged").toMatch(/create_purchase_order failed: postgres error P0001/);
      expect(log).not.toMatch(/secret-row-value|Khyber|bad row/);
    } finally {
      spy.mockRestore();
      await withOwnerDb(async (db) => {
        await db.query("DROP TRIGGER IF EXISTS test_leaky_error ON purchase_order_lines");
        await db.query("DROP FUNCTION IF EXISTS public.test_leaky_error()");
      });
    }
  }, SLOW);
});
