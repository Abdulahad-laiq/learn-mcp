import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connectTo, signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Step 17: two users of ONE company, over MCP. The cross-tenant suite proves
// companies stay apart; here both users are in the same company, so the
// database can't tell them apart by org_id. What keeps them apart is the user
// ID from the verified token: in the Durable Object's name (drafts, rate
// limits), in created_by (imports, reports) and in the role check.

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
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [O]));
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

type Draft = { customer: string | null; lines: { product: string; quantity: number }[] };
const draftOf = (reply: { result: { structuredContent: Record<string, unknown> } }) => reply.result.structuredContent as unknown as Draft;

describe("two users of one company", () => {
  it("both see the company's own orders: shared data is shared", async () => {
    useToken(owner.token);
    const mine = (await callTool("list_orders", { limit: 50 })).result.structuredContent as { orders: { order_no: string }[] };
    useToken(memberToken);
    const theirs = (await callTool("list_orders", { limit: 50 })).result.structuredContent as { orders: { order_no: string }[] };
    expect(mine.orders.length).toBeGreaterThan(0);
    expect(theirs.orders.map((o) => o.order_no)).toEqual(mine.orders.map((o) => o.order_no));
    // The first Neon queries of the file; in the full suite, with four files
    // on one test branch, they once took over 90 s. Alone they take about 4 s.
  }, SLOW * 2);

  it("each has their own draft order, though both are in the same company", async () => {
    useToken(owner.token);
    await callTool("add_to_draft", { customer: "Gulberg Superstore" });
    useToken(memberToken);
    const nadias = draftOf(await callTool("view_draft", {}));
    expect(nadias.customer).toBeNull();
    expect(nadias.lines).toEqual([]);
    // Nadia clearing hers leaves Omar's alone.
    expect((await callConfirmed("clear_draft", {})).result.isError).toBeFalsy();
    useToken(owner.token);
    expect(draftOf(await callTool("view_draft", {})).customer).toBe("Gulberg Superstore");
  }, SLOW);

  it("keeps the admin tools for the owner: the member is refused with a 403-style error", async () => {
    useToken(memberToken);
    for (const [tool, args] of [
      ["update_company_settings", { sales_threshold: 5000 }],
      ["bulk_import_orders", { csv: "order_ref,order_date,customer,product,quantity\nA,2025-01-01,Clifton Grocers,Sugar 1kg,1" }],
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
    await callTool("view_draft", {});
    useToken(memberToken);
    await callTool("view_draft", {});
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
