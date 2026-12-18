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
    ["list_orders", { limit: 50 }],
    ["get_sales_summary", { group_by: "customer", limit: 50 }],
    ["answer_business_question", { question: "best_customers", limit: 50 }],
    ["answer_business_question", { question: "inactive_customers", from: "2027-01-01", to: "2027-12-31" }],
    ["compare_designs", { question: "customer_details" }],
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

  it("describe_schema counts only the caller's rows", async () => {
    for (const me of [alpha, beta]) {
      const seen = await asUser(me, "describe_schema", {});
      const customers = JSON.parse(seen.all).structuredContent.tables.find((t: { table: string }) => t.table === "customers");
      expect(customers.rowsInYourCompany).toBe(12); // 11 demo customers + this company's marker
    }
  }, SLOW);

  it("create_order writes into the caller's company only", async () => {
    const made = await asUser(alpha, "create_order", { customer: MARK_A, items: [{ product: "Black Tea 900g", quantity: 2 }] });
    expect(made.isError, made.text).toBe(false);
    const orderNo = JSON.parse(made.all).structuredContent.order_no as string;
    expect((await asUser(alpha, "list_orders", { customer: "Alpha", limit: 50 })).all).toContain(orderNo);
    expect((await asUser(beta, "list_orders", { limit: 50 })).all).not.toContain(orderNo);
  }, SLOW);
});

describe("a 'not found' looks the same whether the row is missing or belongs to someone else", () => {
  it("create_order: another company's customer gets the same refusal as one that never existed", async () => {
    const items = [{ product: "Black Tea 900g", quantity: 1 }];
    const theirs = await asUser(beta, "create_order", { customer: MARK_A, items }); // exists, but only in Alpha's company
    const nobody = await asUser(beta, "create_order", { customer: "Nobody Anywhere Ltd", items }); // exists nowhere
    expect(theirs.isError).toBe(true);
    expect(nobody.isError).toBe(true);
    // Same words once the name the model typed is taken out: no hint that the
    // name exists elsewhere, and the suggestions come from Beta's own customers.
    const strip = (text: string, name: string) => text.split(name).join("<name>");
    expect(strip(theirs.text, MARK_A)).toBe(strip(nobody.text, "Nobody Anywhere Ltd"));
    expect(strip(theirs.text, MARK_A)).not.toContain("Alpha");
  }, SLOW);

  it("list_orders: another company's customer filter returns the same empty page as one that never existed", async () => {
    const theirs = await asUser(beta, "list_orders", { customer: "Alpha Only" });
    const nobody = await asUser(beta, "list_orders", { customer: "Nobody Anywhere" });
    expect(theirs.text).toBe(nobody.text);
  }, SLOW);

  it("a cursor from another company's search cannot be used to read it", async () => {
    // A cursor holds a date and an order id, never a company, and the next page is
    // still read as the caller's company: handing Alpha's cursor to Beta shows Beta's rows only.
    const page = JSON.parse((await asUser(alpha, "list_orders", { limit: 1 })).all).structuredContent as { nextCursor: string };
    const asBeta = await asUser(beta, "list_orders", { limit: 50, cursor: page.nextCursor });
    expect(asBeta.all).not.toContain(MARK_A);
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
        await db.query("TRUNCATE public.order_items");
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
          IF NEW.quantity = 888 THEN
            RAISE EXCEPTION 'bad row for customer Khyber Wholesale' USING DETAIL = 'Key (quantity)=(888) is secret-row-value', ERRCODE = 'P0001';
          END IF;
          RETURN NEW;
        END $$`);
      await db.query("CREATE TRIGGER test_leaky_error BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION public.test_leaky_error()");
    });
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" "));
    });
    try {
      const reply = await asUser(alpha, "create_order", { customer: MARK_A, items: [{ product: "Black Tea 900g", quantity: 888 }] });
      expect(reply.isError).toBe(true);
      expect(reply.all).not.toMatch(/secret-row-value|Khyber|888 is/);
      const log = logged.join("\n");
      expect(log, "the failure should have been logged").toMatch(/create_order failed: postgres error P0001/);
      expect(log).not.toMatch(/secret-row-value|Khyber|bad row/);
    } finally {
      spy.mockRestore();
      await withOwnerDb(async (db) => {
        await db.query("DROP TRIGGER IF EXISTS test_leaky_error ON order_items");
        await db.query("DROP FUNCTION IF EXISTS public.test_leaky_error()");
      });
    }
  }, SLOW);
});
