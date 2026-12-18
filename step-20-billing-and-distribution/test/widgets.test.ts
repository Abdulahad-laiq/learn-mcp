import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, rpc, SLOW, useToken } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Step 09: the widgets (MCP Apps). The tests check what the server promises
// the host: which tool shows which screen, that each screen is one
// self-contained HTML file, and that the order form's data is the caller's
// own. How a screen looks is checked by hand in Claude and ChatGPT.

const MCP_APP_MIME = "text/html;profile=mcp-app";

// Step 19: the widget library (src/widgets/resources.ts). Which tool shows
// which of the five screens (DASHBOARD.md maps the intents to them).
const LINKS = {
  get_sales_kpis: "ui://stockroom/kpi-card.html",
  get_sales_summary: "ui://stockroom/chart.html",
  get_sales_forecast: "ui://stockroom/chart.html",
  list_orders: "ui://stockroom/table.html",
  answer_business_question: "ui://stockroom/table.html",
  open_order_form: "ui://stockroom/form.html",
  get_report_status: "ui://stockroom/report.html",
  get_import_status: "ui://stockroom/report.html",
  // Step 20: the plan and this month's usage.
  get_my_plan: "ui://stockroom/plan.html",
} as const;
const SCREENS = [...new Set(Object.values(LINKS))];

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
    expect(resources.map((r) => r.uri).sort()).toEqual([...SCREENS].sort());
    for (const r of resources) expect(r.mimeType, r.uri).toBe(MCP_APP_MIME);
  }, SLOW);

  it.each(SCREENS)("serves %s as one self-contained page", async (uri) => {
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

describe("the library's views (step 19)", () => {
  it("tells the model when each screen fits, in the resource and in the tool", async () => {
    useToken(ayesha.token);
    const { resources } = (await rpc<{ resources: { uri: string; description?: string }[] }>("resources/list")).result;
    for (const r of resources) expect(r.description, r.uri).toMatch(/For |Only for /);
    const { tools } = (await rpc<{ tools: (ListedTool & { description?: string })[] }>("tools/list")).result;
    for (const name of Object.keys(LINKS)) expect(tools.find((t) => t.name === name)?.description, name).toContain("Shows the ");
  }, SLOW);

  it("gives get_sales_summary a chart view: a line by month, headline tiles, and switch buttons that call the same tool", async () => {
    useToken(ayesha.token);
    const reply = await callTool("get_sales_summary", { group_by: "month", from: "2025-01-01" });
    const s = reply.result.structuredContent as {
      totals: { orders: number };
      groups: unknown[];
      view: { kind: string; shape: string; series: { points: unknown[] }[]; headline: { label: string; value: number }[]; options: { tool: string; selected: boolean; arguments: Record<string, unknown> }[] };
    };
    expect(s.view.kind).toBe("chart");
    expect(s.view.shape).toBe("line");
    expect(s.view.series[0]!.points).toHaveLength(s.groups.length);
    expect(s.view.headline.find((k) => k.label === "Orders")?.value).toBe(s.totals.orders);
    expect(s.view.options.map((o) => o.arguments.group_by)).toEqual(["month", "product", "customer"]);
    expect(s.view.options.every((o) => o.tool === "get_sales_summary" && o.arguments.from === "2025-01-01")).toBe(true);
    // The options name no company: the server takes it from the token on every call.
    expect(JSON.stringify(s.view.options)).not.toMatch(/org/i);
  }, SLOW);

  it("gives list_orders a table view whose Load more call carries the cursor and the same filters", async () => {
    useToken(ayesha.token);
    const reply = await callTool("list_orders", { customer: "madina", limit: 2 });
    const s = reply.result.structuredContent as {
      orders: unknown[];
      nextCursor: string | null;
      view: { kind: string; rows: unknown[] | null; rowsFrom: string | null; columns: { key: string; format: string }[]; more: { tool: string; arguments: Record<string, unknown> } | null };
    };
    expect(s.view.kind).toBe("table");
    // The rows aren't copied: the view points at `orders`, which keeps the result small.
    expect(s.view.rows).toBeNull();
    expect(s.view.rowsFrom).toBe("orders");
    expect(s.view.columns.find((c) => c.key === "total")?.format).toBe("money");
    if (s.nextCursor) expect(s.view.more).toEqual({ tool: "list_orders", arguments: { customer: "madina", limit: 2, cursor: s.nextCursor } });
    else expect(s.view.more).toBeNull();
  }, SLOW);
});

describe("the dashboard's new tools (step 19)", () => {
  it("get_sales_kpis compares a period with the one before, on the KPI card", async () => {
    useToken(ayesha.token);
    const reply = await callTool("get_sales_kpis", { from: "2026-07-01", to: "2026-09-30" });
    expect(reply.result.isError).toBeFalsy();
    const s = reply.result.structuredContent as {
      previous_period: { from: string; to: string };
      current: { revenue: number; orders: number };
      view: { kind: string; items: { label: string; value: number; change: number | null }[] };
    };
    // A quarter is compared with the quarter before.
    expect(s.previous_period).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(s.current.orders).toBeGreaterThan(0);
    expect(s.view.kind).toBe("kpi");
    expect(s.view.items.find((i) => i.label === "Revenue")?.value).toBe(s.current.revenue);
  }, SLOW);

  it("get_sales_kpis gives a company with no sales zeros, never someone else's numbers", async () => {
    useToken(bilal.token);
    const reply = await callTool("get_sales_kpis", { from: "2025-01-01", to: "2026-12-31" });
    expect((reply.result.structuredContent as { current: { orders: number; revenue: number } }).current).toMatchObject({ orders: 0, revenue: 0 });
  }, SLOW);

  it("get_sales_forecast draws the real months and a dashed estimate after them", async () => {
    useToken(ayesha.token);
    const reply = await callTool("get_sales_forecast", { months_ahead: 2 });
    expect(reply.result.isError).toBeFalsy();
    const s = reply.result.structuredContent as {
      history: { month: string }[];
      forecast: { month: string; revenue: number }[];
      view: { kind: string; series: { name: string; estimate: boolean; points: { label: string }[] }[] };
    };
    expect(s.forecast).toHaveLength(2);
    expect(s.forecast.every((p) => p.month > s.history.at(-1)!.month && p.revenue >= 0)).toBe(true);
    expect(s.view.series.map((x) => x.estimate)).toEqual([false, true]);
    expect(reply.result.content[0]?.text).toMatch(/estimate/i);
  }, SLOW);

  it("get_sales_forecast refuses, with a way forward, when there are too few months", async () => {
    useToken(bilal.token);
    const reply = await callTool("get_sales_forecast", {});
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]?.text).toMatch(/at least 3 months/);
  }, SLOW);

  it("answer_business_question shows its rows in the table, with money columns marked", async () => {
    useToken(ayesha.token);
    const reply = await callTool("answer_business_question", { question: "revenue_by_city" });
    const s = reply.result.structuredContent as { rows: unknown[]; view: { kind: string; rowsFrom: string; columns: { key: string; format: string }[] } };
    expect(s.rows.length).toBeGreaterThan(0);
    expect(s.view).toMatchObject({ kind: "table", rowsFrom: "rows" });
    expect(s.view.columns.find((c) => c.key === "revenue")?.format).toBe("money");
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
