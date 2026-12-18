import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { connectTo, cookiePost, signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, mcpRequest, SLOW, useToken } from "./mcp";

// The step 07 company tools: list_my_companies, get/update_company_settings,
// invite_member and remove_member, plus the accept-invitation page.

function orgIdOf(token: string): string {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

async function emailOf(user: TestUser): Promise<string> {
  return (await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(user.userId).first<{ email: string }>())!.email;
}

async function addMember(orgId: string, user: TestUser, role: string): Promise<void> {
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), orgId, user.userId, role, new Date().toISOString())
    .run();
}

async function setRole(orgId: string, user: TestUser, role: string): Promise<void> {
  await env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, user.userId, orgId).run();
}

const text = (reply: Awaited<ReturnType<typeof callTool>>) => reply.result.content[0]!.text;

// Omar owns company O. Mina owns her own company but is demoted to member in it.
let omar: TestUser;
let mina: TestUser;
let O: string;

beforeAll(async () => {
  omar = await signUpAndConnect("Omar Owner");
  mina = await signUpAndConnect("Mina Member");
  O = orgIdOf(omar.token);
  await setRole(orgIdOf(mina.token), mina, "member");
}, SLOW);

afterEach(() => useToken(undefined));

describe("list_my_companies", () => {
  it("lists every company the user is in, marks this connection's, and says how to switch", async () => {
    const other = await signUpAndConnect("Other Owner");
    await addMember(orgIdOf(other.token), omar, "member");
    useToken(omar.token);
    const reply = await callTool("list_my_companies", {});
    expect(reply.result.isError).toBeFalsy();
    const out = reply.result.structuredContent as { companies: { name: string; role: string; current: boolean }[]; how_to_switch: string };
    expect(out.companies).toHaveLength(2);
    expect(out.companies.filter((c) => c.current)).toEqual([expect.objectContaining({ role: "owner" })]);
    expect(out.how_to_switch).toMatch(/connect it again/);
    // Listing doesn't switch anything: the token still works in its own company.
    expect((await callTool("list_my_companies", {})).result.structuredContent).toEqual(out);
  }, SLOW);
});

describe("company settings", () => {
  it("reads as 'none saved yet' before an admin saves any, with no shared default", async () => {
    useToken(omar.token);
    const reply = await callTool("get_company_settings", {});
    expect(reply.result.structuredContent).toEqual({ settings: null, updated_at: null });
    expect(text(reply)).toMatch(/no settings saved yet/);
  }, SLOW);

  it("needs all three settings for the first save", async () => {
    useToken(omar.token);
    const reply = await callConfirmed("update_company_settings", { currency: "PKR" });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toMatch(/Missing: fiscal_year_start_month, sales_threshold/);
  }, SLOW);

  it("saves in Neon, caches in KV under org:<orgId>:settings, and clears the cache on update", async () => {
    useToken(omar.token);
    const key = `org:${O}:settings`;
    const saved = await callConfirmed("update_company_settings", { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 });
    expect(saved.result.isError, text(saved)).toBeFalsy();

    const first = await callTool("get_company_settings", {});
    expect((first.result.structuredContent as { settings: unknown }).settings).toEqual({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 });
    expect(await env.CACHE.get(key, "json")).toMatchObject({ settings: { currency: "PKR" } });

    // A partial update changes only what was given, and drops the cached copy.
    const changed = await callConfirmed("update_company_settings", { sales_threshold: 75000.5 });
    expect(changed.result.isError, text(changed)).toBeFalsy();
    expect(await env.CACHE.get(key)).toBeNull();
    const after = await callTool("get_company_settings", {});
    expect((after.result.structuredContent as { settings: unknown }).settings).toEqual({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 75000.5 });
  }, SLOW);

  it("keeps each company's cache entry to itself", async () => {
    // Omar's settings are cached by now; Mina's company has none, and must not see his.
    useToken(omar.token);
    await callTool("get_company_settings", {});
    useToken(mina.token);
    const reply = await callTool("get_company_settings", {});
    expect(reply.result.structuredContent).toEqual({ settings: null, updated_at: null });
    expect(await env.CACHE.get(`org:${orgIdOf(mina.token)}:settings`)).toBeNull();
  }, SLOW);

  it("ignores a cache entry that doesn't match the schema and reads the database instead", async () => {
    await env.CACHE.put(`org:${O}:settings`, JSON.stringify({ settings: { currency: "HACKED" }, updated_at: null }));
    useToken(omar.token);
    const reply = await callTool("get_company_settings", {});
    expect((reply.result.structuredContent as { settings: { currency: string } }).settings.currency).toBe("PKR");
  }, SLOW);

  it("refuses values that don't make sense", async () => {
    useToken(omar.token);
    for (const bad of [{ currency: "pkr" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }, { sales_threshold: 1.234 }, {}]) {
      const reply = await callConfirmed("update_company_settings", bad);
      const refused = reply.error !== undefined || reply.result?.isError === true;
      expect(refused, JSON.stringify(bad)).toBe(true);
    }
  }, SLOW);
});

describe("admin-only tools refuse members with a clear 403", () => {
  it.each([
    ["update_company_settings", { currency: "USD", fiscal_year_start_month: 1, sales_threshold: 10 }],
    ["invite_member", { email: "someone@example.com" }],
    ["remove_member", { email: "someone@example.com" }],
  ])("%s", async (tool, args) => {
    useToken(mina.token);
    const reply = await callTool(tool, args);
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toMatch(/^Forbidden \(403\): .* your role in this company is member\. .*Retrying won't help\.$/s);
  }, SLOW);

  it("but any member may read the settings", async () => {
    useToken(mina.token);
    expect((await callTool("get_company_settings", {})).result.isError).toBeFalsy();
  }, SLOW);
});

describe("invitations", () => {
  let ivan: TestUser;
  let ivanEmail: string;
  let acceptUrl: string;

  beforeAll(async () => {
    ivan = await signUpAndConnect("Ivan Invitee");
    ivanEmail = await emailOf(ivan);
  }, SLOW);

  it("creates one invitation for the caller's company, and inviting again returns it", async () => {
    useToken(omar.token);
    const first = await callTool("invite_member", { email: ivanEmail.toUpperCase(), role: "member" });
    expect(first.result.isError, text(first)).toBeFalsy();
    const out = first.result.structuredContent as { status: string; accept_url: string };
    expect(out.status).toBe("invited");
    acceptUrl = out.accept_url;
    expect(acceptUrl).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);

    const again = await callTool("invite_member", { email: ivanEmail, role: "member" });
    expect(again.result.structuredContent).toMatchObject({ status: "already_invited", accept_url: acceptUrl });

    const rows = await env.AUTH_DB.prepare("SELECT organizationId, status, inviterId FROM invitation WHERE email = ?").bind(ivanEmail).all();
    expect(rows.results).toEqual([{ organizationId: O, status: "pending", inviterId: omar.userId }]);
  }, SLOW);

  it("says so when the person is already a member", async () => {
    useToken(omar.token);
    const reply = await callTool("invite_member", { email: await emailOf(omar) });
    expect(reply.result.structuredContent).toMatchObject({ status: "already_member" });
  }, SLOW);

  const page = (cookie?: string) =>
    exports.default.fetch(acceptUrl.replace("http://localhost", "http://localhost"), { headers: cookie ? { cookie } : {} });
  const accept = (cookie: string) =>
    exports.default.fetch("http://localhost/api/auth/organization/accept-invitation", cookiePost({ invitationId: new URL(acceptUrl).searchParams.get("id") }, cookie));

  it("asks a visitor who isn't signed in to sign in, and shows nothing about the invitation", async () => {
    const response = await page();
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("Omar");
  }, SLOW);

  it("refuses someone signed in with a different (even verified) email", async () => {
    const eve = await signUpAndConnect("Eve Wrong Email");
    await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(eve.userId).run();
    const response = await page(eve.cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain("Omar");
    expect((await accept(eve.cookie)).status).toBe(403);
  }, SLOW);

  it("refuses the right email while it is not verified (the server sends no email to verify it)", async () => {
    const response = await page(ivan.cookie);
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/isn't verified/);
    // The plugin's own endpoint refuses too, not just our page.
    expect((await accept(ivan.cookie)).status).toBe(403);
    const memberships = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE userId = ? AND organizationId = ?").bind(ivan.userId, O).first<{ n: number }>();
    expect(memberships!.n).toBe(0);
  }, SLOW);

  it("lets the invitee in once their verified email matches", async () => {
    await env.AUTH_DB.prepare("UPDATE user SET emailVerified = 1 WHERE id = ?").bind(ivan.userId).run();
    const response = await page(ivan.cookie);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Join Omar Owner");
    expect((await accept(ivan.cookie)).status).toBe(200);
    const member = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?").bind(ivan.userId, O).first<{ role: string }>();
    expect(member?.role).toBe("member");
    // Used once: the link is now closed.
    expect((await page(ivan.cookie)).status).toBe(404);
  }, SLOW);
});

describe("remove_member", () => {
  let rami: TestUser;
  let ramiToken: string;
  let ramiEmail: string;

  beforeAll(async () => {
    // Rami joins Omar's company and connects for it (the company picker).
    rami = await signUpAndConnect("Rami Removed");
    ramiEmail = await emailOf(rami);
    await addMember(O, rami, "member");
    ramiToken = await connectTo(rami, O);
    expect(orgIdOf(ramiToken)).toBe(O);
  }, SLOW);

  it("removes a member, who loses access on their very next call", async () => {
    useToken(ramiToken);
    expect((await callTool("list_orders", { limit: 1 })).result.isError).toBeFalsy();

    useToken(omar.token);
    const reply = await callConfirmed("remove_member", { email: ramiEmail });
    expect(reply.result.structuredContent).toEqual({ status: "removed", email: ramiEmail.toLowerCase(), role: "member" });

    useToken(ramiToken);
    const after = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/call", { name: "list_orders", arguments: { limit: 1 } }));
    expect(after.status).toBe(403);
    // His own company is untouched.
    const own = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE userId = ?").bind(rami.userId).first<{ n: number }>();
    expect(own!.n).toBe(1);
  }, SLOW);

  it("can't reach a member of another company", async () => {
    useToken(omar.token);
    const reply = await callConfirmed("remove_member", { email: await emailOf(mina) });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toMatch(/not a member of your company/);
    const still = await env.AUTH_DB.prepare("SELECT count(*) AS n FROM member WHERE userId = ?").bind(mina.userId).first<{ n: number }>();
    expect(still!.n).toBe(1);
  }, SLOW);

  it("won't remove yourself or an owner, and an admin can't remove an admin", async () => {
    // Rami comes back as an admin, with a fresh connection for Omar's company.
    await addMember(O, rami, "admin");
    const adminToken = await connectTo(rami, O);
    const sara = await signUpAndConnect("Sara Admin");
    await addMember(O, sara, "admin");

    useToken(adminToken);
    expect(text(await callConfirmed("remove_member", { email: ramiEmail }))).toMatch(/can't remove yourself/);
    expect(text(await callConfirmed("remove_member", { email: await emailOf(omar) }))).toMatch(/is an owner/);
    expect(text(await callConfirmed("remove_member", { email: await emailOf(sara) }))).toMatch(/^Forbidden \(403\)/);

    // The owner may remove an admin.
    useToken(omar.token);
    expect((await callConfirmed("remove_member", { email: await emailOf(sara) })).result.structuredContent).toMatchObject({ status: "removed", role: "admin" });
  }, SLOW);
});
