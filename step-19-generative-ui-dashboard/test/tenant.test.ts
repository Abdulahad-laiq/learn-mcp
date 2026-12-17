import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, mcpRequest, rpc, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";

// The tenant context, tested through /mcp the way Claude or ChatGPT call it.
// Membership decides which company's data a call may touch; the role decides
// what the call may do there; and nothing the model sends can change either.

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

async function setRole(user: TestUser, role: string): Promise<void> {
  await env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, user.userId, orgIdOf(user)).run();
}

/** One /mcp request with the current token, returning the raw HTTP response. */
function rawCall(name: string, args: Record<string, unknown>): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", mcpRequest("tools/call", { name, arguments: args }));
}

// Ayesha's company has the demo sales (245 orders); Bilal's has none.
let ayesha: TestUser;
let bilal: TestUser;

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha Tenant");
  bilal = await signUpAndConnect("Bilal Tenant");
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]));
}, SLOW);

afterEach(() => useToken(undefined));

describe("no tool takes a company or a user as input", () => {
  // Every property name in a JSON Schema, however deeply nested.
  function propertyNames(schema: unknown): string[] {
    if (typeof schema !== "object" || schema === null) return [];
    const s = schema as { properties?: Record<string, unknown>; items?: unknown };
    return [
      ...Object.keys(s.properties ?? {}),
      ...Object.values(s.properties ?? {}).flatMap(propertyNames),
      ...propertyNames(s.items),
    ];
  }

  it("has no org, company, tenant or user field in any tool's input schema", async () => {
    useToken(bilal.token);
    const { result } = await rpc<{ tools: { name: string; inputSchema: unknown }[] }>("tools/list");
    expect(result.tools.length).toBeGreaterThanOrEqual(7);
    const offenders = result.tools.flatMap((tool) =>
      propertyNames(tool.inputSchema)
        .filter((name) => /(^|_)(org|organization|company|tenant|user|member)(_?id)?$|^(org|tenant|user)id$/i.test(name))
        .map((name) => `${tool.name}.${name}`),
    );
    expect(offenders).toEqual([]);
  }, SLOW);
});

describe("a tool argument that names another company", () => {
  // The SDK checks arguments against each tool's Zod schema, which has no
  // company field, so the extra fields are dropped before the handler runs.
  // Either way the company comes from the token: Bilal still sees only
  // Bilal's (empty) company, never Ayesha's 245 orders.
  const sneaky = () => ({ org_id: orgIdOf(ayesha), orgId: orgIdOf(ayesha), company: orgIdOf(ayesha), user_id: ayesha.userId });

  it("list_orders still lists only the caller's company", async () => {
    useToken(bilal.token);
    const reply = await callTool("list_orders", { limit: 50, ...sneaky() });
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent.orders).toEqual([]);
    expect(reply.result.content[0]!.text).not.toMatch(/SO-\d+/);
  }, SLOW);

  it("get_sales_summary still sums only the caller's company", async () => {
    useToken(bilal.token);
    const reply = await callTool("get_sales_summary", { group_by: "customer", ...sneaky() });
    expect(reply.result.isError).toBeFalsy();
    const totals = (reply.result.structuredContent as { totals: { orders: number } }).totals;
    expect(totals.orders).toBe(0);
  }, SLOW);

  it("list_company_members still lists only the caller's company", async () => {
    useToken(bilal.token);
    const reply = await callTool("list_company_members", { ...sneaky() });
    expect(reply.result.isError).toBeFalsy();
    const members = (reply.result.structuredContent as { members: { email: string }[] }).members;
    expect(members).toHaveLength(1);
    expect(members[0]!.email).toMatch(/^bilal-tenant-/);
  }, SLOW);

  it("the same call with Ayesha's own token does see her orders (the control)", async () => {
    useToken(ayesha.token);
    const reply = await callTool("list_orders", { limit: 5 });
    expect((reply.result.structuredContent.orders as unknown[]).length).toBe(5);
  }, SLOW);
});

describe("a token speaks for one company for its whole life", () => {
  it("still serves the company it was issued for after the user joins another one", async () => {
    // Bilal joins Ayesha's company as a member. His existing token was issued
    // for his own company and stays that way: to work in Ayesha's company he
    // must reconnect and pick it.
    const memberId = crypto.randomUUID();
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(memberId, orgIdOf(ayesha), bilal.userId, new Date().toISOString())
      .run();
    try {
      useToken(bilal.token);
      const reply = await callTool("list_orders", { limit: 5 });
      expect(reply.result.structuredContent.orders).toEqual([]);
    } finally {
      await env.AUTH_DB.prepare("DELETE FROM member WHERE id = ?").bind(memberId).run();
    }
  }, SLOW);
});

describe("membership is checked on every request", () => {
  it("refuses a removed member's token on the very next tool call", async () => {
    const carol = await signUpAndConnect("Carol Removed");
    useToken(carol.token);
    expect((await rawCall("list_orders", { limit: 1 })).status).toBe(200);

    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(carol.userId, orgIdOf(carol)).run();

    // The token itself is still valid (signature, audience, expiry), but it no
    // longer speaks for anyone in that company.
    const after = await rawCall("list_orders", { limit: 1 });
    expect(after.status).toBe(403);
    const body = (await after.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/no longer a member/);
  }, SLOW);

  it("refuses a token whose user was moved to another company's membership only", async () => {
    // A membership in some other company doesn't count: it must be the token's company.
    const dan = await signUpAndConnect("Dan Moved");
    await env.AUTH_DB.prepare("UPDATE member SET organizationId = ? WHERE userId = ?").bind(orgIdOf(ayesha), dan.userId).run();
    useToken(dan.token);
    expect((await rawCall("list_orders", { limit: 1 })).status).toBe(403);
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(dan.userId).run();
  }, SLOW);
});

describe("the role is read on every request", () => {
  it("takes an admin tool away from a demoted admin on the next call", async () => {
    const erin = await signUpAndConnect("Erin Demoted");
    useToken(erin.token);

    await setRole(erin, "admin");
    const asAdmin = await callTool("list_company_members", {});
    expect(asAdmin.result.isError).toBeFalsy();

    await setRole(erin, "member");
    const asMember = await callTool("list_company_members", {});
    expect(asMember.result.isError).toBe(true);
    expect(asMember.result.content[0]!.text).toMatch(/Forbidden \(403\)/);

    // Demotion takes away admin tools, not membership: ordinary tools still work.
    const ordinary = await callTool("list_orders", { limit: 1 });
    expect(ordinary.result.isError).toBeFalsy();

    // And promotion back works just as fast.
    await setRole(erin, "owner");
    expect((await callTool("list_company_members", {})).result.isError).toBeFalsy();
  }, SLOW);
});
