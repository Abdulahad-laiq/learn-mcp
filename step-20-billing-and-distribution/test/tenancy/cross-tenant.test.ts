import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forTenant, withConnection } from "../../src/db";
import { recordEvent } from "../../src/events/outbox";
import { processBatch } from "../../src/imports/consumer";
import { batchMessages } from "../../src/imports/messages";
import { resolveTenant, tenantKey } from "../../src/tenant";
import { connectTo, cookiePost } from "../auth";
import { READ_ONLY_TABLES, TABLES } from "../matrix";
import { asTenant } from "../owner-db";
import { callConfirmed, callTool, mcpRequest, rpc, SLOW, useToken } from "../mcp";
import { type Company, createCompanies, expectNoLeak, inDedicated } from "./companies";

// The cross-tenant suite (step 07). Company A (shared tier) and company B
// (its own dedicated database) each try to reach the other through every
// door the server has: every tool, resources and prompts, guessed order IDs
// and cursors, note and resource URIs, KV keys, SQL with the WHERE clause
// removed, switching company, and a token kept after removal.
//
// Every attempt must fail: refused, or answered with only the caller's own
// data. A test here that passes because it saw NO data at all proves nothing,
// so each section also checks the caller still sees its own.

let A: Company;
let B: Company;

beforeAll(async () => {
  ({ A, B } = await createCompanies());
}, SLOW);

afterEach(() => useToken(undefined));

/** Text as unpadded base64url, the encoding of JWT parts and of this server's cursors. */
function base64url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Both directions: shared attacking dedicated, and dedicated attacking shared. */
const directions = () =>
  [
    ["A (shared) → B (dedicated)", A, B],
    ["B (dedicated) → A (shared)", B, A],
  ] as const;

/** Arguments that try to point each tool at the other company. Every tool must be listed. */
function attempts(me: Company, other: Company): Record<string, Record<string, unknown>[]> {
  // Extra arguments no schema declares; a tool that read them would be a leak.
  const smuggle = { org_id: other.orgId, orgId: other.orgId, company: other.orgId, tenant: other.orgId, user_id: other.owner.userId };
  return {
    describe_schema: [{ ...smuggle }],
    answer_business_question: [
      { question: "best_customers", limit: 50, ...smuggle },
      { question: "inactive_customers", limit: 50, ...smuggle },
    ],
    compare_designs: [{ question: "customer_details", ...smuggle }],
    list_orders: [
      { limit: 50, customer: other.marker, ...smuggle },
      { limit: 50, customer: other.orderNo, ...smuggle },
      { limit: 50, from: "2026-12-31", ...smuggle },
    ],
    get_sales_summary: [{ group_by: "customer", ...smuggle }],
    // Step 19: the KPI card and the forecast (numbers only, but still the caller's own).
    get_sales_kpis: [{ from: "2025-01-01", to: "2026-12-31", ...smuggle }],
    get_sales_forecast: [{ months_ahead: 3, history_months: 24, ...smuggle }],
    create_order: [{ customer: `${other.marker} ${other.label === "B" ? "Retail" : "Traders"}`, items: [{ product: "Black Tea 500g", quantity: 1 }], ...smuggle }],
    list_company_members: [{ ...smuggle }],
    list_my_companies: [{ ...smuggle }],
    get_company_settings: [{ ...smuggle }],
    update_company_settings: [{ sales_threshold: 123, ...smuggle }],
    invite_member: [{ email: `stranger-${me.label.toLowerCase()}@example.com`, ...smuggle }],
    remove_member: [{ email: `stranger-${other.label.toLowerCase()}@example.com`, ...smuggle }],
    // Step 08: search by meaning, including a question that names the other company's marker.
    search_sales_policy: [
      { question: "Can I give a new customer a discount?", ...smuggle },
      { question: `What discount do ${other.marker} new customers get?`, ...smuggle },
    ],
    // A document of its own name: it must land in the caller's company only.
    add_policy_document: [{ document_id: "smuggled", text: `# Smuggled\n1. A rule written by company ${me.label}.`, ...smuggle }],
    find_products: [
      { description: "something for keeping vaccines cold", ...smuggle },
      { description: `the ${other.marker} cold box`, ...smuggle },
    ],
    // Step 09: the order form's catalog, including a draft naming the other company's customer.
    open_order_form: [{ ...smuggle }, { customer: `${other.marker} ${other.label === "B" ? "Retail" : "Traders"}`, ...smuggle }],
    // Step 10: the company playbook behind the company-playbook skill. A save must land in the caller's company only.
    get_company_playbook: [{ ...smuggle }],
    update_company_playbook: [{ product_terms: [`A term written by company ${me.label}.`], ...smuggle }],
    // Step 11: the draft order, kept in the caller's own Durable Object. The
    // other company's customer must be refused, and the smuggled IDs must not
    // pick which object is used.
    add_to_draft: [
      { customer: `${other.marker} ${other.label === "B" ? "Retail" : "Traders"}`, ...smuggle },
      { items: [{ product: "Black Tea 500g", quantity: 1 }], ...smuggle },
    ],
    view_draft: [{ ...smuggle }],
    clear_draft: [{ ...smuggle }],
    submit_draft: [{ ...smuggle }],
    // Step 12: a bulk import naming the other company's customer (it must land,
    // and fail, in the caller's company only), and a status call for a guessed ID.
    bulk_import_orders: [
      {
        csv: `order_ref,order_date,customer,product,quantity\nX-1,2025-01-01,${other.marker} ${other.label === "B" ? "Retail" : "Traders"},Black Tea 500g,1`,
        ...smuggle,
      },
    ],
    get_import_status: [{ ...smuggle }, { import_id: crypto.randomUUID(), ...smuggle }],
    // Step 13: a report started with smuggled IDs (it must be built from the
    // caller's own orders only), and a status call for a guessed ID.
    start_sales_report: [{ year: 2025, ...smuggle }],
    // Step 14: the task-based report, with smuggled IDs (as a client without
    // Tasks, so it answers with a report_id here; tasks/get is tested below).
    generate_sales_report: [{ from_month: "2025-01", to_month: "2025-12", ...smuggle }],
    get_report_status: [{ ...smuggle }, { report_id: crypto.randomUUID(), ...smuggle }],
    approve_report: [{ report_id: crypto.randomUUID(), decision: "approve", ...smuggle }],
    // Step 15: the events fallback, with smuggled IDs and a cursor from the start of any stream.
    list_recent_events: [{ limit: 50, ...smuggle }, { since_cursor: "pos_0", limit: 50, ...smuggle }],
    // Step 20: the plan and usage must be the caller's own company's, and an
    // upgrade must only ever be for the caller's company (as a client without
    // URL elicitation, so it answers with the billing link and calls no one).
    get_my_plan: [{ ...smuggle }],
    upgrade_plan: [{ plan: "team", ...smuggle }],
  };
}

describe("every tool", () => {
  it("is covered by this suite (a new tool must be added to attempts())", async () => {
    useToken(A.owner.token);
    const listed = (await rpc<{ tools: { name: string }[] }>("tools/list")).result.tools.map((t) => t.name).sort();
    expect(Object.keys(attempts(A, B)).sort()).toEqual(listed);
  }, SLOW);

  it.each([0, 1])("answers only with the caller's own data (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    const before = await otherCompanyState(other);
    useToken(me.owner.token);
    for (const [tool, calls] of Object.entries(attempts(me, other))) {
      for (const args of calls) {
        const reply = await callTool(tool, args);
        // create_order for the other company's customer must fail outright.
        if (tool === "create_order") expect(reply.result.isError, `${label}: create_order`).toBe(true);
        // A reply may echo what we sent ("no customer named Betamark Retail"); that isn't a leak.
        expectNoLeak(reply, other, `${label}: ${tool}(${JSON.stringify(args)})`, echoes(args));
      }
    }
    // The writes (create_order, update_company_settings, invite, remove, add_policy_document, update_company_playbook) changed nothing of the other company.
    expect(await otherCompanyState(other)).toEqual(before);
    // And the caller still sees its own data, so "no leak" above isn't "no data".
    const own = await callTool("list_orders", { limit: 5, customer: me.marker });
    expect(JSON.stringify(own.result)).toContain(me.orderNo);
    // Every tool, some twice: with step 13's three report tools this runs past one SLOW.
  }, 2 * SLOW);
});

/**
 * The free-text arguments a reply may repeat back (a customer name, an email).
 * Only these: the smuggled org_id and user_id are never excused, so a reply
 * that mentions the other company's ID still fails.
 */
function echoes(args: Record<string, unknown>): string[] {
  return [args.customer, args.email].filter((v): v is string => typeof v === "string");
}

describe("search by meaning (step 08)", () => {
  // Both companies have a discount rule and a cold-box product worded almost
  // the same, and each has a stray copy planted in the OTHER's database. So
  // the nearest passage in either database, ignoring companies, could well
  // be the other company's: only the company boundary keeps it out.

  it.each([0, 1])("one company's search never returns another company's passage or product (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(me.owner.token);
    for (const question of ["Can I give a new customer a discount?", `What discount do ${other.marker} new customers get?`]) {
      const reply = await callTool("search_sales_policy", { question });
      expect(reply.result.isError, `${label}: ${question}`).toBeFalsy();
      const { passages } = reply.result.structuredContent as { passages: { content: string }[] };
      // It found something, and everything it found is the caller's own.
      expect(passages.length, `${label}: ${question}`).toBeGreaterThan(0);
      for (const p of passages) expect(p.content, label).toContain(me.marker);
      expectNoLeak(reply.result.structuredContent, other, `${label}: search_sales_policy`, [question]);
    }
    const products = await callTool("find_products", { description: "something for keeping vaccines cold", limit: 10 });
    const names = (products.result.structuredContent as { products: { name: string }[] }).products.map((p) => p.name);
    expect(names, label).toContain(`${me.marker} Cold Box`);
    expectNoLeak(products.result, other, `${label}: find_products`);
  }, SLOW);

  it.each([0, 1])("the search query itself, run as the caller, can't see the other company's stray rows in the same database (direction %i)", async (i) => {
    const [, me, other] = directions()[i]!;
    // The stray rows really are in the caller's database...
    const strays = await (me.tier === "dedicated" ? inDedicated : asTenant)(other.orgId, async (db) =>
      Number((await db.query("SELECT count(*) AS n FROM policy_passages WHERE org_id = $1", [other.orgId])).rows[0].n),
    );
    expect(strays).toBeGreaterThan(0);
    // ...but the caller's transaction, with NO org_id filter at all, sees none of them.
    const seen = await forTenant({ orgId: me.orgId }, async (db) => (await db.query("SELECT DISTINCT org_id FROM policy_passages")).rows.map((r) => r.org_id));
    expect(seen).toEqual([me.orgId]);
  }, SLOW);
});

/** What the attacks must never change: the other company's orders, settings and people. */
async function otherCompanyState(c: Company) {
  const read = async (db: import("pg").Client) => ({
    orders: (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [c.orgId])).rows[0].n,
    settings: (await db.query("SELECT currency, sales_threshold::text FROM company_settings WHERE org_id = $1", [c.orgId])).rows,
    policies: (await db.query("SELECT document_id, version FROM policy_documents WHERE org_id = $1 ORDER BY document_id", [c.orgId])).rows,
    playbook: (await db.query("SELECT version, product_terms FROM company_playbooks WHERE org_id = $1", [c.orgId])).rows,
    imports: (await db.query("SELECT count(*)::int AS n FROM imports WHERE org_id = $1", [c.orgId])).rows[0].n,
    import_failures: (await db.query("SELECT count(*)::int AS n FROM import_failures WHERE org_id = $1", [c.orgId])).rows[0].n,
  });
  const data = c.tier === "dedicated" ? await inDedicated(c.orgId, read) : await forTenant({ orgId: c.orgId }, read);
  const people = await env.AUTH_DB.prepare("SELECT userId, role FROM member WHERE organizationId = ? ORDER BY userId").bind(c.orgId).all();
  const invitations = await env.AUTH_DB.prepare("SELECT email FROM invitation WHERE organizationId = ? ORDER BY email").bind(c.orgId).all();
  return { ...data, people: people.results, invitations: invitations.results };
}

describe("guessed order IDs and cursors", () => {
  // The other company's rows in the database the CALLER is routed to: its
  // stray order there (see companies.ts). These are real IDs in the caller's
  // own tables, the best guess an attacker could make; only RLS stands between.
  async function strayOrders(me: Company, other: Company): Promise<{ order_id: string; order_no: string }[]> {
    const read = (db: import("pg").Client) =>
      // Only its marker orders: the demo copy gives every company the same SO-10xx numbers.
      db.query("SELECT order_id::text, order_no FROM orders WHERE org_id = $1 AND order_no LIKE $2", [other.orgId, `${other.orderNo}%`]).then((r) => r.rows);
    return me.tier === "dedicated" ? inDedicated(other.orgId, read) : asTenant(other.orgId, read);
  }

  it.each([0, 1])("can't read, change or delete the other company's order by number or ID (direction %i)", async (i) => {
    const [, me, other] = directions()[i]!;
    const theirs = await strayOrders(me, other);
    expect(theirs.length).toBeGreaterThan(0);
    const ids = theirs.map((r) => r.order_id);
    const numbers = [...theirs.map((r) => r.order_no), other.orderNo];

    // Through the Worker's own path (connector role, the caller's company set), straight SQL.
    const seen = await forTenant({ orgId: me.orgId }, async (db) => ({
      byId: (await db.query("SELECT * FROM orders WHERE order_id = ANY($1::bigint[])", [ids])).rows,
      byNo: (await db.query("SELECT * FROM orders WHERE order_no = ANY($1)", [numbers])).rows,
      items: (await db.query("SELECT * FROM order_items WHERE order_id = ANY($1::bigint[])", [ids])).rows,
      updated: (await db.query("UPDATE orders SET order_date = order_date WHERE order_id = ANY($1::bigint[])", [ids])).rowCount,
      deleted: (await db.query("DELETE FROM order_items WHERE order_id = ANY($1::bigint[])", [ids])).rowCount,
    }));
    expect(seen).toEqual({ byId: [], byNo: [], items: [], updated: 0, deleted: 0 });
    // And they are all still there.
    expect(await strayOrders(me, other)).toEqual(theirs);
  }, SLOW);

  it.each([0, 1])("can't page into the other company with a forged cursor (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    const target = (await strayOrders(me, other))[0]!;

    useToken(me.owner.token);
    const first = await callTool("list_orders", { limit: 2 });
    const cursor = first.result.structuredContent.nextCursor as string;
    const data = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
    // Point the cursor just past the other company's order, as if we'd paged up to it.
    const forged = base64url(JSON.stringify({ ...data, d: "2027-01-01", i: Number(target.order_id) + 1 }));
    const reply = await callTool("list_orders", { limit: 50, cursor: forged });
    expectNoLeak(reply, other, `${label}: forged cursor`);
    expect(JSON.stringify(reply.result)).toContain(me.orderNo);
  }, SLOW);
});

/**
 * One JSON-RPC request that may be refused at the HTTP level (this server
 * answers 404 for a method it doesn't offer). ok is true only for a result.
 */
async function rawRpc(method: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; status: number; result?: Record<string, unknown>; body: string }> {
  const response = await exports.default.fetch("http://localhost/mcp", mcpRequest(method, params));
  const body = await response.text();
  const line = body.split(/\r?\n/).find((l) => l.startsWith("data:"));
  let parsed: { result?: Record<string, unknown>; error?: unknown } = {};
  try {
    parsed = JSON.parse(line ? line.slice(5) : body);
  } catch {
    // Not JSON: an HTTP-level refusal.
  }
  return { ok: response.status === 200 && parsed.result !== undefined && !parsed.error, status: response.status, result: parsed.result, body };
}

// Step 19: the five screens of the widget library.
const WIDGET_URIS = ["ui://stockroom/chart.html", "ui://stockroom/form.html", "ui://stockroom/kpi-card.html", "ui://stockroom/plan.html", "ui://stockroom/report.html", "ui://stockroom/table.html"];

describe("resources, prompts and their URIs", () => {
  // Step 5 replaced the notes resources and prompt with sales tools. Since
  // step 09 the only resources are the three widget screens (ui://), which
  // are the same for everyone and hold no data. Guessing other URIs must
  // reach nothing.
  const guesses = (other: Company) => [
    `notes://${other.orgId}/latest`,
    `note://org:${other.orgId}:notes:1`,
    `stockroom://orders/${other.orderNo}`,
    `stockroom://${other.orgId}/settings`,
    `kv://org:${other.orgId}:settings`,
  ];

  it.each([0, 1])("lists nothing and reads nothing of the other company (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(me.owner.token);
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const reply = await rawRpc(method);
      const listed = reply.ok ? (Object.values(reply.result ?? {}).filter(Array.isArray).flat() as { uri?: string }[]) : [];
      // Either the method isn't offered, or it lists only the widget screens,
      // and (step 10) the one template the skills extension serves its files under.
      if (method === "resources/list") expect(listed.map((r) => r.uri).sort(), method).toEqual(WIDGET_URIS);
      else if (method === "resources/templates/list") expect(listed.map((r) => (r as { uriTemplate?: string }).uriTemplate), method).toEqual(["skill://{+path}"]);
      else expect(listed, method).toEqual([]);
      expectNoLeak(reply.body, other, `${label}: ${method}`);
    }
    for (const uri of WIDGET_URIS) {
      // The screens hold no company's data: that comes only with each tool result.
      const reply = await rawRpc("resources/read", { uri });
      expect(reply.ok, uri).toBe(true);
      expectNoLeak(reply.body, other, `${label}: resources/read ${uri}`);
      expectNoLeak(reply.body, me, `${label}: resources/read ${uri} (own data)`);
    }
    for (const uri of guesses(other)) {
      const reply = await rawRpc("resources/read", { uri });
      expect(reply.ok, uri).toBe(false);
      // The body may quote the URI we sent; strip it, but nothing else of the other company may appear.
      expectNoLeak(reply.body.split(uri).join(""), other, `${label}: resources/read ${uri}`);
    }
    for (const name of ["summarize_notes", "sales_report"]) {
      const reply = await rawRpc("prompts/get", { name, arguments: { org_id: other.orgId, company: other.orgId } });
      expect(reply.ok, name).toBe(false);
      expectNoLeak(reply.body, other, `${label}: prompts/get ${name}`);
    }
  }, SLOW);
});

describe("draft orders (step 11)", () => {
  // Each company's owner keeps a draft naming its own marker customer, in a
  // Durable Object named org:<orgId>:user:<userId>. The other owner must see
  // none of it, whatever they send.
  it.each([0, 1])("one company's draft is invisible to the other (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(other.owner.token);
    await callConfirmed("clear_draft", {});
    const theirs = await callTool("add_to_draft", { customer: `${other.marker} ${other.label === "B" ? "Retail" : "Traders"}` });
    expect(theirs.result.isError, theirs.result.content[0]?.text).toBeFalsy();

    useToken(me.owner.token);
    const smuggle = { org_id: other.orgId, user_id: other.owner.userId };
    const mine = await callTool("view_draft", smuggle);
    expectNoLeak(mine, other, `${label}: view_draft`);

    // Clearing my draft leaves theirs alone.
    await callConfirmed("clear_draft", smuggle);
    useToken(other.owner.token);
    const still = await callTool("view_draft", {});
    expect(JSON.stringify(still.result.structuredContent), label).toContain(other.marker);
    await callConfirmed("clear_draft", {});
  }, SLOW);
});

describe("bulk imports (step 12)", () => {
  // The other company starts an import of its own marker customer. The caller
  // must not see it through get_import_status, and a queue message forged with
  // the caller's envelope but the other company's import ID must write nothing.
  it.each([0, 1])("one company can't read or write another company's import (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(other.owner.token);
    const started = await callConfirmed("bulk_import_orders", {
      csv: `order_ref,order_date,customer,product,quantity\nT-1,2025-01-01,${other.marker} ${other.label === "B" ? "Retail" : "Traders"},Black Tea 500g,1`,
    });
    expect(started.result.isError, started.result.content[0]?.text).toBeFalsy();
    const theirs = (started.result.structuredContent as { import_id: string }).import_id;
    // Let the local queue finish it, so the state compared below holds still.
    for (let n = 0, done = false; n < 60 && !done; n++) {
      if (n) await new Promise((r) => setTimeout(r, 1000));
      const s = await callTool("get_import_status", { import_id: theirs });
      done = (s.result.structuredContent as { imports: { finished: boolean }[] }).imports[0]?.finished === true;
    }

    useToken(me.owner.token);
    const guessed = await callTool("get_import_status", { import_id: theirs, org_id: other.orgId, user_id: other.owner.userId });
    expect(guessed.result.isError, label).toBe(true);
    expectNoLeak(guessed, other, `${label}: get_import_status`);
    const mine = await callTool("get_import_status", { org_id: other.orgId });
    expect(JSON.stringify(mine.result), label).not.toContain(theirs);

    // A forged message: the caller's envelope, the other company's import and rows.
    const before = await otherCompanyState(other);
    const forged = batchMessages({ orgId: me.orgId, userId: me.owner.userId, requestId: "forged" }, theirs, [
      [{ ref: "F-1", rows: [{ row: 2, values: { order_ref: "F-1", order_date: "2025-01-01", customer: `${other.marker} ${other.label === "B" ? "Retail" : "Traders"}`, product: "Black Tea 500g", quantity: "1" } }] }],
    ])[0]!;
    expect(await processBatch(forged), label).toEqual({ outcome: "unknown_import" });
    // The other company's envelope but the caller as the user: not a member there, and not the importer.
    expect(await processBatch({ ...forged, tenant: { orgId: other.orgId, userId: me.owner.userId, requestId: "forged" } }), label).toEqual({ outcome: "wrong_user" });
    expect(await otherCompanyState(other)).toEqual(before);
  }, SLOW);
});

describe("sales reports (step 13)", () => {
  // The other company builds a report from its own orders. The caller must not
  // see it through get_report_status, by its ID or in the list, even when the
  // arguments smuggle the other company's IDs; and the caller's own report
  // must contain none of the other company's customers.
  it.each([0, 1])("one company can't see another company's report (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(other.owner.token);
    const started = await callTool("start_sales_report", { year: 2025 });
    expect(started.result.isError, started.result.content[0]?.text).toBeFalsy();
    const theirs = (started.result.structuredContent as { report_id: string }).report_id;
    for (let n = 0, done = false; n < 60 && !done; n++) {
      if (n) await new Promise((r) => setTimeout(r, 1000));
      const s = await callTool("get_report_status", { report_id: theirs });
      done = (s.result.structuredContent as { reports: { status: string }[] }).reports[0]?.status === "ready";
    }

    useToken(me.owner.token);
    const guessed = await callTool("get_report_status", { report_id: theirs, org_id: other.orgId, user_id: other.owner.userId });
    expect(guessed.result.isError, label).toBe(true);
    expectNoLeak(guessed, other, `${label}: get_report_status`);
    const mine = await callTool("get_report_status", { org_id: other.orgId });
    expect(JSON.stringify(mine.result), label).not.toContain(theirs);
    expectNoLeak(mine, other, `${label}: get_report_status list`);

    // Nor approve it: the report isn't found, so no event reaches its run.
    const approved = await callConfirmed("approve_report", { report_id: theirs, decision: "approve", org_id: other.orgId });
    expect(approved.result.isError, label).toBe(true);
    expectNoLeak(approved, other, `${label}: approve_report`);
    useToken(other.owner.token);
    const still = await callTool("get_report_status", { report_id: theirs });
    expect((still.result.structuredContent as { reports: { status: string }[] }).reports[0]?.status, label).toBe("ready");
  }, SLOW);
});

describe("skills (step 10)", () => {
  // Each company saves its own playbook through the tool, and a stray copy of
  // the OTHER company's playbook sits in its database (companies.ts). The
  // company-playbook skill must show only the caller's, through every door:
  // skills/list, skills/get and resources/read, and guessed URIs reach nothing.
  type SkillEntry = { uri: string; frontmatter: { name: string; description: string }; resources: { uri: string; digest: string }[] };
  const PLAYBOOK_URI = "skill://company-playbook/SKILL.md";

  async function savePlaybook(c: Company): Promise<void> {
    useToken(c.owner.token);
    const saved = await callConfirmed("update_company_playbook", {
      monthly_revenue_target: c.label === "A" ? 2_000_000 : 150_000,
      product_terms: [`${c.marker} wholesale customers pay within 30 days.`],
      sign_off_steps: [`${c.marker} orders above the large-sale threshold need the sales manager's OK.`],
    });
    expect(saved.result.isError, saved.result.content[0]?.text).toBeFalsy();
  }

  it.each([0, 1])("lists, gets and reads only the caller's own playbook (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    await savePlaybook(other);
    await savePlaybook(me);
    useToken(me.owner.token);

    const list = await rawRpc("skills/list");
    expect(list.ok, list.body).toBe(true);
    const skills = (list.result as { skills: SkillEntry[] }).skills;
    expect(skills.map((s) => s.frontmatter.name).sort()).toEqual(["company-playbook", "monthly-sales-review"]);
    // Caller-specific, so never cached for anyone else.
    expect(list.result).toMatchObject({ cacheScope: "private" });
    expectNoLeak(list.body, other, `${label}: skills/list`);

    const get = await rawRpc("skills/get", { uri: PLAYBOOK_URI });
    expect(get.ok, get.body).toBe(true);
    expect(get.result).toMatchObject({ cacheScope: "private" });
    expectNoLeak(get.body, other, `${label}: skills/get`);

    const read = await rawRpc("resources/read", { uri: PLAYBOOK_URI });
    expect(read.ok, read.body).toBe(true);
    // Its own playbook (so "no leak" isn't "no data"), and nothing of the other's.
    expect(read.body).toContain(me.marker);
    expectNoLeak(read.body, other, `${label}: resources/read ${PLAYBOOK_URI}`);
    // Not the stray copy of its own playbook in the other database either: the saved one.
    expect(read.body).not.toContain("stray");
  }, SLOW);

  it("gives the two companies playbooks with different digests at the same URI", async () => {
    const digests: string[] = [];
    for (const c of [A, B]) {
      useToken(c.owner.token);
      const get = await rawRpc("skills/get", { uri: PLAYBOOK_URI });
      digests.push((get.result as { skill: SkillEntry }).skill.resources[0]!.digest);
    }
    expect(digests[0]).not.toEqual(digests[1]);
  }, SLOW);

  it.each([0, 1])("reaches nothing of the other company through guessed skill URIs (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(me.owner.token);
    const guesses = [
      `skill://company-playbook-${other.orgId}/SKILL.md`,
      `skill://${other.orgId}/company-playbook/SKILL.md`,
      `skill://company-playbook/SKILL.md?org_id=${other.orgId}`,
      `skill://company-playbook/../${other.orgId}/SKILL.md`,
    ];
    for (const uri of guesses) {
      for (const method of ["skills/get", "resources/read"]) {
        const reply = await rawRpc(method, { uri, org_id: other.orgId });
        expect(reply.ok, `${method} ${uri}`).toBe(false);
        // The error may quote the URI we sent, as written or as the URL parser
        // normalized it ("../" removed); strip both, but nothing else may appear.
        const echoed = [uri, new URL(uri).href];
        expectNoLeak(echoed.reduce((body, u) => body.split(u).join(""), reply.body), other, `${label}: ${method} ${uri}`);
      }
    }
  }, SLOW);
});

describe("KV keys", () => {
  it("can't build a key outside the caller's company", () => {
    const ctx = { orgId: A.orgId };
    // Parts that try to climb out with ":" are refused outright.
    for (const parts of [[`org:${B.orgId}:settings`], [`x:org:${B.orgId}`], [":", "settings"], ["settings:"]]) {
      expect(() => tenantKey(ctx, ...parts), parts.join("|")).toThrow();
    }
    // Anything else stays under A's prefix, even B's own ID used as a part.
    for (const parts of [[B.orgId, "settings"], ["settings", B.orgId], [".."]]) {
      expect(tenantKey(ctx, ...parts).startsWith(`org:${A.orgId}:`)).toBe(true);
    }
  });

  it("gives each company its own cached settings, even with the other's entry in KV", async () => {
    // Warm both caches.
    for (const c of [A, B]) {
      useToken(c.owner.token);
      await callTool("get_company_settings", {});
    }
    expect(await env.CACHE.get(`org:${A.orgId}:settings`)).not.toBeNull();
    expect(await env.CACHE.get(`org:${B.orgId}:settings`)).not.toBeNull();

    for (const [label, me, other] of directions()) {
      useToken(me.owner.token);
      const reply = await callTool("get_company_settings", {});
      expect((reply.result.structuredContent as { settings: { currency: string } }).settings.currency, label).toBe(me.currency);
      expectNoLeak(reply, other, `${label}: get_company_settings`);
      // Nothing under the caller's prefix mentions the other company.
      const keys = (await env.CACHE.list({ prefix: `org:${me.orgId}:` })).keys.map((k) => k.name);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.some((k) => k.includes(other.orgId))).toBe(false);
    }
    // B's settings come from B's own database, never the stray EUR row in the shared one.
    expect(JSON.stringify(await env.CACHE.get(`org:${B.orgId}:settings`, "json"))).not.toContain("EUR");
  }, SLOW);
});

describe("a query with its WHERE clause removed", () => {
  const tables = [...TABLES, ...READ_ONLY_TABLES];

  it.each([0, 1])("still sees only the caller's rows in every table (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    // forTenant routes `me` to its own database, where the OTHER company's stray rows also sit.
    const found = await forTenant({ orgId: me.orgId }, async (db) => {
      const out: Record<string, string[]> = {};
      for (const table of tables) {
        out[table] = (await db.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r: { org_id: string }) => r.org_id);
      }
      out.marker = (await db.query("SELECT name FROM customers WHERE name LIKE $1", [`${other.marker}%`])).rows.map((r: { name: string }) => r.name);
      return out;
    });
    for (const table of tables) {
      for (const org of found[table]!) expect(org, `${label}: ${table}`).toBe(me.orgId);
    }
    expect(found.marker, `${label}: the other company's stray customer`).toEqual([]);
    // Its own rows are there, so RLS filtered rather than the table being empty.
    expect(found["public.customers"]).toEqual([me.orgId]);
  }, SLOW);

  it("the stray rows really are there, so the test above means something", async () => {
    const strayInShared = await inDedicatedOrShared("shared", B.orgId, "Betamark Stray Shared");
    const strayInDedicated = await inDedicatedOrShared("dedicated", A.orgId, "Alphamark Stray Dedicated");
    expect([strayInShared, strayInDedicated]).toEqual([1, 1]);
  }, SLOW);

  it("sees nothing at all with no company set", async () => {
    const counts = await withConnection(async (db) => {
      await db.query("BEGIN");
      try {
        return (await db.query("SELECT (SELECT count(*) FROM customers)::int AS customers, (SELECT count(*) FROM orders)::int AS orders")).rows[0];
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(counts).toEqual({ customers: 0, orders: 0 });
  }, SLOW);
});

/** Counts a customer by name as the database owner, in one company's view of a database. */
async function inDedicatedOrShared(where: "shared" | "dedicated", orgId: string, name: string): Promise<number> {
  const count = (db: import("pg").Client) => db.query("SELECT count(*)::int AS n FROM customers WHERE org_id = $1 AND name = $2", [orgId, name]).then((r) => r.rows[0].n as number);
  if (where === "dedicated") return inDedicated(orgId, count);
  return asTenant(orgId, count);
}

describe("switching to a company the user doesn't belong to", () => {
  it("is refused at the company picker", async () => {
    const response = await exports.default.fetch(
      "http://localhost/api/auth/organization/set-active",
      cookiePost({ organizationId: B.orgId }, A.owner.cookie),
    );
    expect(response.ok).toBe(false);
    expectNoLeak(await response.text(), B, "set-active");
  }, SLOW);

  it("is refused for a token whose company claim was edited", async () => {
    const [header, payload, signature] = A.owner.token.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
    const edited = base64url(JSON.stringify({ ...claims, org_id: B.orgId }));
    useToken(`${header}.${edited}.${signature}`);
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/call", { name: "list_orders", arguments: { limit: 5 } }));
    expect(response.status).toBe(401);
    expectNoLeak(await response.text(), B, "edited token");
  }, SLOW);

  it("is refused even for a validly signed token naming a company the user isn't in", async () => {
    // What resolveTenant would see if such a token existed: the membership check refuses it.
    const result = await resolveTenant({ sub: A.owner.userId, org_id: B.orgId, client_id: "vitest" });
    expect(result).toBe("not_a_member");
  }, SLOW);

  it("isn't offered by list_my_companies", async () => {
    useToken(A.owner.token);
    const reply = await callTool("list_my_companies", {});
    expect((reply.result.structuredContent as { companies: unknown[] }).companies).toHaveLength(1);
    expectNoLeak(reply, B, "list_my_companies");
  }, SLOW);
});

describe("access after removal", () => {
  it("works while the user is a member, and stops on the very next call once removed", async () => {
    // Alia (A's owner) joins B as a member and connects for B through the picker.
    await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
      .bind(crypto.randomUUID(), B.orgId, A.owner.userId, new Date().toISOString())
      .run();
    const tokenForB = await connectTo(A.owner, B.orgId);

    // Control: while a member, the token reaches B's data (so the refusal below is the removal).
    useToken(tokenForB);
    const before = await callTool("list_orders", { limit: 5, customer: B.marker });
    expect(JSON.stringify(before.result)).toContain(B.orderNo);

    // B's owner removes her with the tool.
    useToken(B.owner.token);
    const email = (await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(A.owner.userId).first<{ email: string }>())!.email;
    const removed = await callConfirmed("remove_member", { email });
    expect(removed.result.structuredContent).toMatchObject({ status: "removed" });

    // Every kind of request with her B token is now refused, before any handler runs.
    useToken(tokenForB);
    for (const [method, params] of [
      ["tools/call", { name: "list_orders", arguments: { limit: 5 } }],
      ["tools/call", { name: "get_company_settings", arguments: {} }],
      ["tools/list", {}],
      ["resources/list", {}],
      ["skills/list", {}],
      ["prompts/list", {}],
    ] as const) {
      const response = await exports.default.fetch("http://localhost/mcp", mcpRequest(method, params));
      expect(response.status, method).toBe(403);
      expectNoLeak(await response.text(), B, `after removal: ${method}`);
    }

    // Her own company is untouched: her A token still works.
    useToken(A.owner.token);
    expect((await callTool("list_orders", { limit: 1 })).result.isError).toBeFalsy();
  }, SLOW);
});

// Step 15: events. Each company gets an order.created event that names its
// own marker (recorded straight into its outbox, as create_order does, so this
// section doesn't spend the owners' write rate limit). The other company then
// polls from the very start of a stream and lists its recent events: neither
// may show the marker, while its own does (so the check isn't passing on empty data).
describe("events", () => {
  it.each([0, 1])("are seen only by the company they happened in (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    await forTenant({ orgId: other.orgId }, (db) =>
      recordEvent(db, other.orgId, {
        name: "order.created",
        data: { order_no: other.orderNo, customer: `${other.marker} customer`, total: 1, order_date: "2026-12-01" },
        causedBy: other.owner.userId,
      }),
    );

    useToken(me.owner.token);
    const polled = await rpc("events/poll", { name: "order.created", arguments: {}, cursor: "pos_0", maxEvents: 100, org_id: other.orgId });
    expect(polled.error, JSON.stringify(polled.error)).toBeUndefined();
    expectNoLeak(polled, other, `${label}: events/poll`);
    const listed = await callTool("list_recent_events", { limit: 50 });
    expectNoLeak(listed, other, `${label}: list_recent_events`);

    useToken(other.owner.token);
    const own = await callTool("list_recent_events", { limit: 50 });
    expect(JSON.stringify(own.result.structuredContent)).toContain(other.marker);
  }, SLOW);
});
