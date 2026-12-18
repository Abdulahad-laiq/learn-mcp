import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connectTo, signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Step 17: two users of ONE company, over MCP. The cross-tenant suite proves
// companies stay apart; here both users are in the same company, so the
// database can't tell them apart by org_id. What keeps them apart is the user
// ID from the verified token: in the Durable Object's name (rate
// limits), in created_by (stock movements, purchase orders) and in the role check.

function orgIdOf(token: string): string {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

let owner: TestUser; // Omar, owner of company O
let member: TestUser; // Nadia, a member of company O
let memberToken: string; // Nadia's token for company O
let O: string;

beforeAll(async () => {
  owner = await signUpAndConnect("Omar TwoUsers");
  O = orgIdOf(owner.token);
  await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [O]));
  member = await signUpAndConnect("Nadia TwoUsers");
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), O, member.userId, "member", new Date().toISOString())
    .run();
  memberToken = await connectTo(member, O);
  expect(orgIdOf(memberToken)).toBe(O);
}, SLOW);

afterEach(() => {
  useToken(undefined);
  vi.restoreAllMocks();
});

describe("two users of one company", () => {
  it("both see the company's own stock: shared data is shared", async () => {
    useToken(owner.token);
    const mine = (await callTool("get_stock_levels", {})).result.structuredContent as { rows: { sku: string; on_hand: number }[] };
    useToken(memberToken);
    const theirs = (await callTool("get_stock_levels", {})).result.structuredContent as { rows: { sku: string; on_hand: number }[] };
    expect(mine.rows.length).toBe(12);
    expect(theirs.rows).toEqual(mine.rows);
    // The first Neon queries of the file; in the full suite they can be slow.
  }, SLOW * 2);

  it("a movement either of them records is the company's, and names who recorded it", async () => {
    useToken(memberToken);
    const reply = await callTool("record_stock_movement", { sku: "SG-1K", reason: "sold", quantity: 5, idempotency_key: `two-users-${crypto.randomUUID()}` });
    expect(reply.result.isError, reply.result.content[0]?.text).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ status: "recorded", on_hand: 145 });
    useToken(owner.token);
    const levels = (await callTool("get_stock_levels", {})).result.structuredContent as { rows: { sku: string; on_hand: number }[] };
    expect(levels.rows.find((r) => r.sku === "SG-1K")!.on_hand).toBe(145);
    const who = await withOwnerDb(async (db) => (await db.query("SELECT created_by FROM stock_movements WHERE org_id = $1 AND reason = 'sold'", [O])).rows);
    expect(who).toEqual([{ created_by: member.userId }]);
  }, SLOW);

  it("keeps the admin tools for the owner: the member is refused with a 403-style error", async () => {
    useToken(memberToken);
    for (const [tool, args] of [
      ["update_company_settings", { sales_threshold: 5000 }],
      ["approve_purchase_order", { po_no: "PO-1001" }],
      ["cancel_purchase_order", { po_no: "PO-1001" }],
      ["upsert_supplier", { name: "Sneaky Supplier" }],
    ] as const) {
      const reply = await callConfirmed(tool, args);
      expect(reply.result.isError, tool).toBe(true);
      expect(reply.result.content[0]!.text, tool).toMatch(/^Forbidden \(403\)/);
    }
    // ...while reading the settings is fine for any member.
    expect((await callTool("get_company_settings", {})).result.isError).toBeFalsy();
  }, SLOW);

  it("writes each user's own ID into the log line of their call", async () => {
    const log = vi.spyOn(console, "log");
    useToken(owner.token);
    await callTool("list_suppliers", {});
    useToken(memberToken);
    await callTool("list_suppliers", {});
    const entries = log.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('"audit":"tool_call"'))
      .map((l) => JSON.parse(l) as { user_id: string; org_id: string; role: string });
    expect(entries.map((e) => [e.user_id, e.org_id, e.role])).toEqual([
      [owner.userId, O, "owner"],
      [member.userId, O, "member"],
    ]);
  }, SLOW);
});
