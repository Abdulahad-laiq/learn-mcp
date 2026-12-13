import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Step 09: the widgets (MCP Apps). The tests check what the server promises
// the host: which tool shows which screen, that each screen is one
// self-contained HTML file, and that the order form's data is the caller's
// own. How a screen looks is checked by hand in Claude and ChatGPT.

const MCP_APP_MIME = "text/html;profile=mcp-app";

const LINKS = {
  list_orders: "ui://stockroom/orders-table.html",
  get_sales_summary: "ui://stockroom/sales-chart.html",
  open_order_form: "ui://stockroom/order-form.html",
  get_report_status: "ui://stockroom/task-status.html",
} as const;

interface ListedTool {
  name: string;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string };
}

function orgIdOf(user: TestUser): string {
  const payload = user.token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload)).org_id;
}

let ayesha: TestUser;
let bilal: TestUser;

beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha Widgets");
  bilal = await signUpAndConnect("Bilal Widgets");
  // Ayesha's company gets the demo customers and products; Bilal's has none.
  await withOwnerDb((db) => db.query("SELECT staging.copy_demo_sales($1)", [orgIdOf(ayesha)]));
}, SLOW);

describe("which tool shows which screen", () => {
  it("links the table, chart, form and report-status tools to their ui:// resources, and nothing else", async () => {
    useToken(ayesha.token);
    const { tools } = (await rpc<{ tools: ListedTool[] }>("tools/list")).result;
    for (const [name, uri] of Object.entries(LINKS)) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.ui?.resourceUri, name).toBe(uri);
      // The older key some hosts still read, set by registerAppTool.
      expect(tool?._meta?.["ui/resourceUri"], name).toBe(uri);
    }
    const others = tools.filter((t) => !(t.name in LINKS) && t._meta?.ui?.resourceUri);
    expect(others.map((t) => t.name)).toEqual([]);
  }, SLOW);

  it("keeps open_order_form read-only: opening the form saves nothing", async () => {
    useToken(ayesha.token);
    const { tools } = (await rpc<{ tools: ListedTool[] }>("tools/list")).result;
    expect(tools.find((t) => t.name === "open_order_form")?.annotations?.readOnlyHint).toBe(true);
  }, SLOW);
});

describe("the screens", () => {
  it("lists one resource per screen, as MCP Apps HTML", async () => {
    useToken(ayesha.token);
    const { resources } = (await rpc<{ resources: { uri: string; mimeType?: string }[] }>("resources/list")).result;
    expect(resources.map((r) => r.uri).sort()).toEqual(Object.values(LINKS).sort());
    for (const r of resources) expect(r.mimeType, r.uri).toBe(MCP_APP_MIME);
  }, SLOW);

  it.each(Object.values(LINKS))("serves %s as one self-contained page", async (uri) => {
    useToken(ayesha.token);
    const reply = await rpc<{ contents: { uri: string; mimeType: string; text: string }[] }>("resources/read", { uri });
    const [page] = reply.result.contents;
    expect(page?.mimeType).toBe(MCP_APP_MIME);
    const html = page?.text ?? "";
    expect(html).toContain('<div id="root"></div>');
    // React and the MCP Apps client are inlined: the sandbox would block a
    // script or stylesheet from another site, and the page would be blank.
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=/i);
    // The payload budget: the page ships to the host for every chat that uses it.
    expect(html.length).toBeLessThan(600_000);
  }, SLOW);
});

describe("open_order_form", () => {
  it("returns the caller's own customers and products, and the model's draft", async () => {
    useToken(ayesha.token);
    const reply = await callTool("open_order_form", { customer: "madina traders", items: [{ product: "Black Tea 900g", quantity: 3 }] });
    expect(reply.result.isError).toBeFalsy();
    const form = reply.result.structuredContent as {
      customers: { name: string; city: string }[];
      products: { name: string; category: string; list_price: number }[];
      draft: { customer: string | null; items: { product: string; quantity: number }[] };
      truncated: boolean;
    };
    expect(form.customers.length).toBeGreaterThan(0);
    expect(form.products.map((p) => p.name)).toContain("Black Tea 900g");
    expect(form.products.every((p) => typeof p.list_price === "number")).toBe(true);
    expect(form.draft).toEqual({ customer: "madina traders", items: [{ product: "Black Tea 900g", quantity: 3 }] });
    expect(form.truncated).toBe(false);
    // The text answer behind the screen, for a client that shows no widgets.
    expect(reply.result.content[0]?.text).toContain("Black Tea 900g");
    expect(reply.result.content[0]?.text).toContain("Nothing is saved");
  }, SLOW);

  it("saves nothing: the order count is the same after opening it", async () => {
    useToken(ayesha.token);
    const count = async () => (await callTool("get_sales_summary", { group_by: "month" })).result.structuredContent as { totals: { orders: number } };
    const before = (await count()).totals.orders;
    await callTool("open_order_form", { customer: "Madina Traders", items: [{ product: "Black Tea 900g", quantity: 1 }] });
    expect((await count()).totals.orders).toBe(before);
  }, SLOW);

  it("shows a company with no catalog an empty form, not someone else's", async () => {
    useToken(bilal.token);
    const reply = await callTool("open_order_form", {});
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ customers: [], products: [], draft: { customer: null, items: [] } });
  }, SLOW);

  it("refuses a bad draft with a message the model can act on", async () => {
    useToken(ayesha.token);
    const reply = await rpc<{ isError?: boolean; content: { text: string }[] }>("tools/call", {
      name: "open_order_form",
      arguments: { items: [{ product: "Black Tea 900g", quantity: 0 }] },
    });
    const text = JSON.stringify(reply);
    expect(text).toMatch(/quantity|1 to 10000|greater/i);
  }, SLOW);
});
