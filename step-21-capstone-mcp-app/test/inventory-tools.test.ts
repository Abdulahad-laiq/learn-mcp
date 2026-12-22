import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectTo, signUpAndConnect, type TestUser } from "./auth";
import { callConfirmed, callTool, SLOW, useToken, type ToolResult } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Integration tests: the inventory tools end to end, through /mcp, the tenant
// module, row-level security and Neon, as a manager (the company's owner) and
// as staff (a member). Each risk in SECURITY.md that these tools carry is
// named in the describe line.

function orgIdOf(token: string): string {
  return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).org_id;
}

const text = (r: { result: ToolResult }) => r.result.content.map((c) => c.text).join("\n");
const data = <T>(r: { result: ToolResult }) => r.result.structuredContent as unknown as T;

let manager: TestUser;
let staffToken: string;
let O: string;

beforeAll(async () => {
  manager = await signUpAndConnect("Maya Manager");
  O = orgIdOf(manager.token);
  await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [O]));
  const staff = await signUpAndConnect("Sami Staff");
  await env.AUTH_DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), O, staff.userId, new Date().toISOString())
    .run();
  staffToken = await connectTo(staff, O);
}, SLOW);

/** Stock on hand at the Main stockroom, read straight from Neon (the truth the tools must keep). */
async function onHand(sku: string): Promise<number> {
  const { rows } = await withOwnerDb((db) =>
    db.query<{ on_hand: number }>(
      `SELECT s.on_hand FROM stock_levels s
         JOIN products p ON p.org_id = s.org_id AND p.product_id = s.product_id
         JOIN locations l ON l.org_id = s.org_id AND l.location_id = s.location_id
        WHERE s.org_id = $1 AND p.sku = $2 AND l.name = 'Main stockroom'`,
      [O, sku],
    ),
  );
  return Number(rows[0]!.on_hand);
}

describe("stock movements (R11: stock counts can't be inflated, doubled or driven below zero)", () => {
  it("records a delivery once, even when the same movement is retried", async () => {
    useToken(staffToken);
    const before = await onHand("SG-1K");
    const key = `test-${crypto.randomUUID()}`;
    const first = await callTool("record_stock_movement", { sku: "SG-1K", reason: "received", quantity: 25, idempotency_key: key });
    expect(data<{ status: string; on_hand: number }>(first)).toMatchObject({ status: "recorded", on_hand: before + 25 });
    const retry = await callTool("record_stock_movement", { sku: "SG-1K", reason: "received", quantity: 25, idempotency_key: key });
    expect(data<{ status: string }>(retry).status).toBe("already_recorded");
    expect(await onHand("SG-1K")).toBe(before + 25);
  }, SLOW);

  it("takes stock away for a sale even when the model sends a negative number", async () => {
    useToken(staffToken);
    const before = await onHand("SG-1K");
    await callTool("record_stock_movement", { sku: "SG-1K", reason: "sold", quantity: -3, idempotency_key: `test-${crypto.randomUUID()}` });
    expect(await onHand("SG-1K")).toBe(before - 3);
  }, SLOW);

  it("refuses a sale bigger than the stock on hand, and records nothing", async () => {
    useToken(staffToken);
    const before = await onHand("MJ-12");
    const reply = await callTool("record_stock_movement", { sku: "MJ-12", reason: "sold", quantity: before + 1, idempotency_key: `test-${crypto.randomUUID()}` });
    expect(reply.result.isError).toBe(true);
    expect(text(reply)).toMatch(/would go below zero\. Nothing was recorded/);
    expect(await onHand("MJ-12")).toBe(before);
  }, SLOW);

  it("refuses an unknown SKU or location with a recoverable message", async () => {
    useToken(staffToken);
    const sku = await callTool("record_stock_movement", { sku: "NO-SUCH", reason: "received", quantity: 1, idempotency_key: `test-${crypto.randomUUID()}` });
    expect(text(sku)).toMatch(/^No product with SKU NO-SUCH/);
    const place = await callTool("record_stock_movement", { sku: "SG-1K", location: "Roof", reason: "received", quantity: 1, idempotency_key: `test-${crypto.randomUUID()}` });
    expect(text(place)).toMatch(/^No location named "Roof"/);
  }, SLOW);
});

describe("purchase orders (R12: only a manager approves, cancelling needs the person, and retries are safe)", () => {
  let poNo: string;

  it("lets staff draft an order at the catalog's cost, numbered after the company's last one", async () => {
    useToken(staffToken);
    const made = await callTool("create_purchase_order", { supplier: "Indus Foods", lines: [{ sku: "BR-5K", qty: 4 }], note: "Weekly top-up" });
    expect(made.result.isError, text(made)).toBeFalsy();
    const order = data<{ po_no: string; status: string; lines: { unit_cost: number; qty: number; line_total: number }[]; total: number }>(made);
    poNo = order.po_no;
    expect(order.po_no).toBe("PO-1002"); // the sample stockroom already has PO-1001
    expect(order.status).toBe("draft");
    expect(order.total).toBe(order.lines[0]!.line_total);
    expect(order.lines[0]!.line_total).toBe(order.lines[0]!.unit_cost * 4);
  }, SLOW);

  it("refuses an order whose SKUs aren't in the catalog, and makes nothing", async () => {
    useToken(staffToken);
    const reply = await callTool("create_purchase_order", { supplier: "Indus Foods", lines: [{ sku: "BR-5K", qty: 1 }, { sku: "ZZ-99", qty: 1 }] });
    expect(text(reply)).toMatch(/These SKUs aren't in your catalog: ZZ-99/);
    const drafts = data<{ orders: { po_no: string }[] }>(await callTool("list_purchase_orders", { status: "draft" })).orders.map((o) => o.po_no);
    expect(drafts).not.toContain("PO-1003");
  }, SLOW);

  it("refuses staff who try to approve, with a 403 that says why", async () => {
    useToken(staffToken);
    const reply = await callTool("approve_purchase_order", { po_no: poNo });
    expect(text(reply)).toMatch(/^Forbidden \(403\): approve_purchase_order/);
    expect(data<{ status: string }>(await callTool("get_purchase_order", { po_no: poNo })).status).toBe("draft");
  }, SLOW);

  it("lets the manager approve, and a second approval changes nothing", async () => {
    useToken(manager.token);
    const first = await callTool("approve_purchase_order", { po_no: poNo });
    expect(data<{ status: string; approved_at: string | null }>(first)).toMatchObject({ status: "approved" });
    const again = await callTool("approve_purchase_order", { po_no: poNo });
    expect(again.result.isError).toBeFalsy();
    expect(text(again)).toMatch(/^Already approved; nothing changed\./);
  }, SLOW);

  it("cancels only after the manager confirms, and a cancelled order can't be approved", async () => {
    useToken(manager.token);
    const done = await callConfirmed("cancel_purchase_order", { po_no: poNo });
    expect(data<{ status: string }>(done).status).toBe("cancelled");
    const approve = await callTool("approve_purchase_order", { po_no: poNo });
    expect(text(approve)).toMatch(/is cancelled, so it can't be approved/);
  }, SLOW);
});

describe("the catalog (R2: managers change it, staff read it)", () => {
  it("refuses staff who try to change a product or a supplier", async () => {
    useToken(staffToken);
    const product = await callTool("upsert_product", { sku: "BR-5K", name: "Cheap rice", unit_cost: 1, reorder_point: 1, reorder_qty: 1 });
    expect(text(product)).toMatch(/^Forbidden \(403\)/);
    const supplier = await callTool("upsert_supplier", { name: "Indus Foods", lead_time_days: 99 });
    expect(text(supplier)).toMatch(/^Forbidden \(403\)/);
  }, SLOW);

  it("lets the manager add a product, and refuses a supplier that doesn't exist", async () => {
    useToken(manager.token);
    const added = await callTool("upsert_product", { sku: "TB-100", name: "Tea bags 100", unit_cost: 450, reorder_point: 10, reorder_qty: 40, supplier: "Indus Foods" });
    expect(data<{ status: string }>(added).status).toBe("created");
    const unknown = await callTool("upsert_product", { sku: "TB-200", name: "Tea bags 200", unit_cost: 800, reorder_point: 5, reorder_qty: 20, supplier: "Nobody Traders" });
    expect(unknown.result.isError).toBe(true);
  }, SLOW);
});

describe("the screens' data", () => {
  it("opens the reorder form on the supplier with the most low items, with suggested quantities", async () => {
    useToken(staffToken);
    const form = data<{ selected_supplier: string | null; suppliers: { name: string; lines: { sku: string; suggested_qty: number }[] }[] }>(
      await callTool("open_reorder_form", {}),
    );
    const most = Math.max(...form.suppliers.map((s) => s.lines.length));
    expect(form.suppliers.find((s) => s.name === form.selected_supplier)!.lines.length).toBe(most);
    expect(form.suppliers.flatMap((s) => s.lines).every((l) => l.suggested_qty >= 1)).toBe(true);
  }, SLOW);

  it("gives the dashboard the lowest items, at most five", async () => {
    useToken(staffToken);
    const kpis = data<{ low_stock: number; running_low: { low: boolean }[] }>(await callTool("get_inventory_kpis", {}));
    // low_stock also counts a product with no stock row yet (such as TB-100 above), which has nothing to list.
    expect(kpis.running_low.length).toBeGreaterThan(0);
    expect(kpis.running_low.length).toBeLessThanOrEqual(Math.min(5, kpis.low_stock));
    expect(kpis.running_low.every((r) => r.low)).toBe(true);
  }, SLOW);
});
