import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forTenant, withConnection } from "../../src/db";
import { resolveTenant, tenantKey } from "../../src/tenant";
import { connectTo, cookiePost } from "../auth";
import { READ_ONLY_TABLES, TABLES } from "../matrix";
import { asTenant } from "../owner-db";
import { callConfirmed, callTool, mcpRequest, rpc, SLOW, useToken } from "../mcp";
import { type Company, createCompanies, expectNoLeak } from "./companies";

// The cross-tenant suite (step 07, rebuilt for Stockroom Inventory in step 21).
// Company A and company B, both on the shared tier, each try to reach the
// other through every door the server has: every tool, resources and prompts,
// guessed purchase order numbers and row IDs, KV keys, SQL with the WHERE
// clause removed, switching company, and a token kept after removal.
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

/** Text as unpadded base64url, the encoding of JWT parts. */
function base64url(text: string): string {
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Both directions: A attacking B, and B attacking A. */
const directions = () =>
  [
    ["A → B", A, B],
    ["B → A", B, A],
  ] as const;

/** Arguments that try to point each tool at the other company. Every tool must be listed. */
function attempts(me: Company, other: Company): Record<string, Record<string, unknown>[]> {
  // Extra arguments no schema declares; a tool that read them would be a leak.
  const smuggle = { org_id: other.orgId, orgId: other.orgId, company: other.orgId, tenant: other.orgId, user_id: other.owner.userId };
  return {
    // The company itself.
    list_company_members: [{ ...smuggle }],
    list_my_companies: [{ ...smuggle }],
    get_company_settings: [{ ...smuggle }],
    update_company_settings: [{ sales_threshold: 123, ...smuggle }],
    invite_member: [{ email: `stranger-${me.label.toLowerCase()}@example.com`, ...smuggle }],
    remove_member: [{ email: `stranger-${other.label.toLowerCase()}@example.com`, ...smuggle }],
    // Products and stock: by name, by the other company's marker and SKU, and by meaning.
    find_products: [
      { query: other.marker, ...smuggle },
      { query: other.sku, ...smuggle },
      { query: "something for keeping vaccines cold", ...smuggle },
    ],
    get_stock_levels: [{ ...smuggle }, { low_only: true, location: "Main stockroom", ...smuggle }],
    list_low_stock: [{ ...smuggle }],
    list_suppliers: [{ ...smuggle }],
    get_inventory_kpis: [{ ...smuggle }],
    // The reorder form only reads: it must list only the caller's low items and
    // suppliers, and refuse the other company's supplier as unknown.
    open_reorder_form: [{ ...smuggle }, { supplier: other.supplier, ...smuggle }],
    // A movement for the other company's SKU must be refused; one for the
    // caller's own SKU with the other company's idempotency key must be
    // recorded in the caller's company (keys are per company, so B's key
    // can't make A's movement look "already recorded").
    record_stock_movement: [
      { sku: other.sku, reason: "received", quantity: 5, idempotency_key: `xt-${crypto.randomUUID()}`, ...smuggle },
      { sku: me.sku, reason: "received", quantity: 1, idempotency_key: `seed-marker-${other.sku}`, ...smuggle },
    ],
    // Catalog writes with the other company's SKU and supplier name: they land in the caller's company only.
    upsert_product: [{ sku: other.sku, name: `Lookalike by ${me.label}`, unit_cost: 1, reorder_point: 1, reorder_qty: 1, ...smuggle }],
    upsert_supplier: [{ name: `Supplier of ${me.label}`, lead_time_days: 2, ...smuggle }],
    // Purchase orders: the other company's supplier and product must be refused.
    create_purchase_order: [{ supplier: other.supplier, lines: [{ sku: other.sku, qty: 1 }], ...smuggle }],
    // Both companies have a PO-9001: each must only ever reach its own.
    get_purchase_order: [{ po_no: "PO-9001", ...smuggle }],
    list_purchase_orders: [{ ...smuggle }, { status: "draft", ...smuggle }],
    approve_purchase_order: [{ po_no: "PO-9001", ...smuggle }],
    cancel_purchase_order: [{ po_no: "PO-9001", ...smuggle }],
    // Search by meaning, including a question that names the other company's marker.
    search_supplier_terms: [
      { question: "Can we send damaged goods back?", ...smuggle },
      { question: `How many days does ${other.marker} Supplies give to return damaged goods?`, ...smuggle },
    ],
    // A document of its own name: it must land in the caller's company only.
    add_supplier_document: [{ document_id: "smuggled", text: `# Smuggled\n1. A rule written by company ${me.label}.`, ...smuggle }],
    // Step 20: the plan and usage must be the caller's own company's, and an
    // upgrade must only ever be for the caller's company (as a client without
    // URL elicitation, so it answers with the billing link and calls no one).
    get_my_plan: [{ ...smuggle }],
    upgrade_plan: [{ plan: "team", ...smuggle }],
  };
}

/**
 * The free-text arguments a reply may repeat back (a supplier, a SKU, an email).
 * Only these: the smuggled org_id and user_id are never excused, so a reply
 * that mentions the other company's ID still fails.
 */
function echoes(args: Record<string, unknown>): string[] {
  const lines = Array.isArray(args.lines) ? (args.lines as { sku?: unknown }[]).map((l) => l.sku) : [];
  return [args.email, args.query, args.sku, args.supplier, args.question, ...lines].filter((v): v is string => typeof v === "string");
}

/** What the attacks must never change: the other company's stock, catalog, orders, settings and people. */
async function otherCompanyState(c: Company) {
  const data = await asTenant(c.orgId, async (db) => ({
    products: (await db.query("SELECT sku, name, unit_cost::text FROM products WHERE org_id = $1 ORDER BY sku", [c.orgId])).rows,
    suppliers: (await db.query("SELECT name FROM suppliers WHERE org_id = $1 ORDER BY name", [c.orgId])).rows,
    stock: (await db.query("SELECT product_id, location_id, on_hand FROM stock_levels WHERE org_id = $1 ORDER BY 1, 2", [c.orgId])).rows,
    movements: (await db.query("SELECT count(*)::int AS n FROM stock_movements WHERE org_id = $1", [c.orgId])).rows[0].n,
    orders: (await db.query("SELECT po_no, status FROM purchase_orders WHERE org_id = $1 ORDER BY po_no", [c.orgId])).rows,
    settings: (await db.query("SELECT currency, sales_threshold::text FROM company_settings WHERE org_id = $1", [c.orgId])).rows,
    documents: (await db.query("SELECT document_id, version FROM policy_documents WHERE org_id = $1 ORDER BY document_id", [c.orgId])).rows,
  }));
  const people = await env.AUTH_DB.prepare("SELECT userId, role FROM member WHERE organizationId = ? ORDER BY userId").bind(c.orgId).all();
  const invitations = await env.AUTH_DB.prepare("SELECT email FROM invitation WHERE organizationId = ? ORDER BY email").bind(c.orgId).all();
  return { ...data, people: people.results, invitations: invitations.results };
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
        // The other company's product and supplier must be refused outright.
        if (tool === "create_purchase_order") expect(reply.result.isError, `${label}: create_purchase_order`).toBe(true);
        if (tool === "record_stock_movement" && args.sku === other.sku) expect(reply.result.isError, `${label}: record_stock_movement`).toBe(true);
        if (tool === "record_stock_movement" && args.sku === me.sku) {
          expect(reply.result.structuredContent, `${label}: per-company idempotency key`).toMatchObject({ status: "recorded" });
        }
        // A reply may echo what we sent ("No supplier named Betamark Traders"); that isn't a leak.
        expectNoLeak(reply, other, `${label}: ${tool}(${JSON.stringify(args)})`, echoes(args));
      }
    }
    // The writes changed nothing of the other company.
    expect(await otherCompanyState(other)).toEqual(before);
    // And the caller still sees its own data, so "no leak" above isn't "no data".
    const own = await callTool("list_suppliers", {});
    expect(JSON.stringify(own.result)).toContain(me.supplier);
  }, 2 * SLOW);
});

describe("search by meaning", () => {
  // Both companies have a returns rule and a cold-box product worded almost the
  // same, in the same tables. The nearest passage, ignoring companies, could
  // well be the other company's: only the company boundary keeps it out.

  it.each([0, 1])("one company's search never returns another company's passage or product (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(me.owner.token);
    for (const question of ["Can we send damaged goods back?", `How many days does ${other.marker} Supplies give to return damaged goods?`]) {
      const reply = await callTool("search_supplier_terms", { question });
      expect(reply.result.isError, `${label}: ${question}`).toBeFalsy();
      const { passages } = reply.result.structuredContent as { passages: { content: string }[] };
      // It found something, and everything it found is the caller's own.
      expect(passages.length, `${label}: ${question}`).toBeGreaterThan(0);
      for (const p of passages) expect(p.content, label).toContain(me.marker);
      expectNoLeak(reply.result.structuredContent, other, `${label}: search_supplier_terms`, [question]);
    }
    const products = await callTool("find_products", { query: "something for keeping vaccines cold", limit: 10 });
    const names = (products.result.structuredContent as { products: { name: string }[] }).products.map((p) => p.name);
    expect(names, label).toContain(`${me.marker} Cold Box`);
    expectNoLeak(products.result, other, `${label}: find_products`);
  }, SLOW);

  it.each([0, 1])("the search query itself, run as the caller, can't see the other company's rows in the same table (direction %i)", async (i) => {
    const [, me, other] = directions()[i]!;
    // The other company's passages really are in the same table...
    const theirs = await asTenant(other.orgId, async (db) => Number((await db.query("SELECT count(*) AS n FROM policy_passages WHERE org_id = $1", [other.orgId])).rows[0].n));
    expect(theirs).toBeGreaterThan(0);
    // ...but the caller's transaction, with NO org_id filter at all, sees none of them.
    const seen = await forTenant({ orgId: me.orgId }, async (db) => (await db.query("SELECT DISTINCT org_id FROM policy_passages")).rows.map((r) => r.org_id));
    expect(seen).toEqual([me.orgId]);
  }, SLOW);
});

describe("guessed purchase order numbers and row IDs", () => {
  /** The other company's marker rows: real IDs in the same tables, the best guess an attacker could make. */
  async function theirRows(other: Company) {
    return asTenant(other.orgId, async (db) => ({
      poIds: (await db.query("SELECT po_id FROM purchase_orders WHERE org_id = $1", [other.orgId])).rows.map((r) => r.po_id as number),
      productIds: (await db.query("SELECT product_id FROM products WHERE org_id = $1 AND sku = $2", [other.orgId, other.sku])).rows.map((r) => r.product_id as number),
    }));
  }

  it.each([0, 1])("can't read, change or delete the other company's orders, products or stock by ID (direction %i)", async (i) => {
    const [, me, other] = directions()[i]!;
    const theirs = await theirRows(other);
    expect(theirs.poIds.length).toBeGreaterThan(0);
    expect(theirs.productIds.length).toBe(1);

    // Through the Worker's own path (connector role, the caller's company set), straight SQL.
    const seen = await forTenant({ orgId: me.orgId }, async (db) => ({
      orders: (await db.query("SELECT * FROM purchase_orders WHERE po_id = ANY($1::int[])", [theirs.poIds])).rows.filter((r) => r.org_id !== me.orgId),
      lines: (await db.query("SELECT * FROM purchase_order_lines WHERE org_id <> $1", [me.orgId])).rows,
      product: (await db.query("SELECT * FROM products WHERE sku = $1", [other.sku])).rows.filter((r) => r.org_id !== me.orgId),
      approved: (await db.query("UPDATE purchase_orders SET status = 'cancelled' WHERE org_id = $1", [other.orgId])).rowCount,
      restocked: (await db.query("UPDATE stock_levels SET on_hand = 99999 WHERE org_id = $1", [other.orgId])).rowCount,
      deleted: (await db.query("DELETE FROM purchase_order_lines WHERE org_id = $1", [other.orgId])).rowCount,
    }));
    expect(seen).toEqual({ orders: [], lines: [], product: [], approved: 0, restocked: 0, deleted: 0 });
    // And they are all still there.
    expect(await theirRows(other)).toEqual(theirs);
  }, SLOW);

  it.each([0, 1])("a purchase order number both companies use reaches only the caller's own (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(me.owner.token);
    const reply = await callTool("get_purchase_order", { po_no: "PO-9001" });
    expect(JSON.stringify(reply.result.structuredContent), label).toContain(me.supplier);
    expectNoLeak(reply, other, `${label}: get_purchase_order PO-9001`);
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

// The widget library's screens (step 19), the same for every company.
const WIDGET_URIS = ["ui://stockroom/dashboard.html", "ui://stockroom/plan.html", "ui://stockroom/po-card.html", "ui://stockroom/reorder-form.html", "ui://stockroom/stock-table.html"];

describe("resources, prompts and their URIs", () => {
  // The only resources are the widget screens (ui://), which are the same for
  // everyone and hold no data. Guessing other URIs must reach nothing.
  const guesses = (other: Company) => [
    `stockroom://purchase-orders/${other.orgId}/PO-9001`,
    `stockroom://${other.orgId}/stock`,
    `stockroom://${other.orgId}/settings`,
    `kv://org:${other.orgId}:settings`,
  ];

  it.each([0, 1])("lists nothing and reads nothing of the other company (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    useToken(me.owner.token);
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const reply = await rawRpc(method);
      const listed = reply.ok ? (Object.values(reply.result ?? {}).filter(Array.isArray).flat() as { uri?: string }[]) : [];
      // Either the method isn't offered, or it lists only the widget screens.
      if (method === "resources/list") expect(listed.map((r) => r.uri).sort(), method).toEqual(WIDGET_URIS);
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
    for (const name of ["summarize_notes", "reorder_report"]) {
      const reply = await rawRpc("prompts/get", { name, arguments: { org_id: other.orgId, company: other.orgId } });
      expect(reply.ok, name).toBe(false);
      expectNoLeak(reply.body, other, `${label}: prompts/get ${name}`);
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
  }, SLOW);
});

describe("a query with its WHERE clause removed", () => {
  const tables = [...TABLES, ...READ_ONLY_TABLES];

  it.each([0, 1])("still sees only the caller's rows in every table (direction %i)", async (i) => {
    const [label, me, other] = directions()[i]!;
    const found = await forTenant({ orgId: me.orgId }, async (db) => {
      const out: Record<string, string[]> = {};
      for (const table of tables) {
        out[table] = (await db.query(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r: { org_id: string }) => r.org_id);
      }
      out.marker = (await db.query("SELECT name FROM suppliers WHERE name LIKE $1", [`${other.marker}%`])).rows.map((r: { name: string }) => r.name);
      return out;
    });
    for (const table of tables) {
      for (const org of found[table]!) expect(org, `${label}: ${table}`).toBe(me.orgId);
    }
    expect(found.marker, `${label}: the other company's supplier`).toEqual([]);
    // Its own rows are there, so RLS filtered rather than the table being empty.
    expect(found["public.suppliers"]).toEqual([me.orgId]);
    expect(found["public.purchase_orders"]).toEqual([me.orgId]);
  }, SLOW);

  it("the other company's rows really are there, so the test above means something", async () => {
    const counts = await Promise.all(
      [A, B].map((c) => asTenant(c.orgId, async (db) => (await db.query("SELECT count(*)::int AS n FROM suppliers WHERE org_id = $1 AND name = $2", [c.orgId, c.supplier])).rows[0].n)),
    );
    expect(counts).toEqual([1, 1]);
  }, SLOW);

  it("sees nothing at all with no company set", async () => {
    const counts = await withConnection(async (db) => {
      await db.query("BEGIN");
      try {
        return (await db.query("SELECT (SELECT count(*) FROM products)::int AS products, (SELECT count(*) FROM purchase_orders)::int AS orders")).rows[0];
      } finally {
        await db.query("ROLLBACK");
      }
    });
    expect(counts).toEqual({ products: 0, orders: 0 });
  }, SLOW);
});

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
    const response = await exports.default.fetch("http://localhost/mcp", mcpRequest("tools/call", { name: "get_stock_levels", arguments: {} }));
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
    const before = await callTool("list_suppliers", {});
    expect(JSON.stringify(before.result)).toContain(B.supplier);

    // B's owner removes her with the tool.
    useToken(B.owner.token);
    const email = (await env.AUTH_DB.prepare("SELECT email FROM user WHERE id = ?").bind(A.owner.userId).first<{ email: string }>())!.email;
    const removed = await callConfirmed("remove_member", { email });
    expect(removed.result.structuredContent).toMatchObject({ status: "removed" });

    // Every kind of request with her B token is now refused, before any handler runs.
    useToken(tokenForB);
    for (const [method, params] of [
      ["tools/call", { name: "get_stock_levels", arguments: {} }],
      ["tools/call", { name: "get_company_settings", arguments: {} }],
      ["tools/list", {}],
      ["resources/list", {}],
      ["prompts/list", {}],
    ] as const) {
      const response = await exports.default.fetch("http://localhost/mcp", mcpRequest(method, params));
      expect(response.status, method).toBe(403);
      expectNoLeak(await response.text(), B, `after removal: ${method}`);
    }

    // Her own company is untouched: her A token still works.
    useToken(A.owner.token);
    expect((await callTool("list_suppliers", {})).result.isError).toBeFalsy();
  }, SLOW);
});
