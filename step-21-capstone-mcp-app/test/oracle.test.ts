import { beforeAll, describe, expect, it } from "vitest";
import { signUpAndConnect, type TestUser } from "./auth";
import { callTool, SLOW, useToken, type ToolResult } from "./mcp";
import { withOwnerDb } from "./owner-db";

// Level 4 of VERIFICATION.md: the app's answers against verification/oracle.md.
// The expected values below are typed in from that file. Claude worked them out
// from the seed rows (migration 0020), never read from the app.

function orgIdOf(token: string): string {
  return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).org_id;
}
const text = (r: { result: ToolResult }) => r.result.content.map((c) => c.text).join("\n");
const data = <T>(r: { result: ToolResult }) => r.result.structuredContent as unknown as T;

interface LowItem { sku: string; on_hand: number; reorder_point: number; suggested_qty: number; supplier: string | null }

let companyA: TestUser;
let companyB: TestUser;

beforeAll(async () => {
  // Two freshly seeded companies: the oracle's answers only hold before anyone changes the stock.
  companyA = await signUpAndConnect("Oracle A");
  companyB = await signUpAndConnect("Oracle B");
  for (const user of [companyA, companyB]) {
    await withOwnerDb((db) => db.query("SELECT seed_inventory_demo($1)", [orgIdOf(user.token)]));
  }
}, 120_000);

async function lowItems(): Promise<LowItem[]> {
  useToken(companyA.token);
  return data<{ items: LowItem[] }>(await callTool("list_low_stock", {})).items;
}

describe("the business oracle (verification/oracle.md)", () => {
  it("case 1: the low items, by how many units they are short", async () => {
    const short = Object.fromEntries((await lowItems()).map((i) => [i.sku, i.reorder_point - i.on_hand]));
    expect(short).toEqual({ "SH-400": 9, "BR-5K": 8, "CO-5L": 6, "MJ-12": 6 });
  }, SLOW);

  it("case 3: Ravi Home Care's lead time, which the delivery date is counted from", async () => {
    useToken(companyA.token);
    const { suppliers } = data<{ suppliers: { name: string; lead_time_days: number }[] }>(await callTool("list_suppliers", {}));
    const days = suppliers.find((s) => s.name === "Ravi Home Care")!.lead_time_days;
    const arrives = new Date(Date.UTC(2026, 11, 28 + days)).toISOString().slice(0, 10);
    expect(arrives).toBe("2027-01-04");
  }, SLOW);

  it("case 4: nothing is completely out of stock", async () => {
    useToken(companyA.token);
    const { rows, more } = data<{ rows: { sku: string; on_hand: number }[]; more: boolean }>(await callTool("get_stock_levels", {}));
    expect(more, "the whole catalog must be on this page").toBe(false);
    expect(rows).toHaveLength(12);
    expect(rows.filter((r) => r.on_hand === 0)).toEqual([]);
  }, SLOW);

  // Last, because it creates the order that case 5 asks for.
  it("cases 2 and 5: the Indus Foods reorder total, and company B can't see that order", async () => {
    const lines = (await lowItems()).filter((i) => i.supplier === "Indus Foods").map((i) => ({ sku: i.sku, qty: i.suggested_qty }));
    const made = data<{ po_no: string; total: number }>(await callTool("create_purchase_order", { supplier: "Indus Foods", lines }));
    expect(made.total).toBe(136_500);

    useToken(companyB.token);
    const theirs = await callTool("get_purchase_order", { po_no: made.po_no });
    expect(theirs.result.isError).toBe(true);
    expect(text(theirs)).toMatch(/^No purchase order/);
    expect(text(theirs)).not.toMatch(/Indus|136/);
  }, SLOW);
});
