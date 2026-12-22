import { describe, expect, it } from "vitest";
import { effectivePlan, planForLookupKey, PLANS, priceLabel } from "../src/billing/plans";
import { signedQuantity } from "../src/inventory/movement";
import { describeOrder, PoNumber } from "../src/tools/purchase-order-shared";
import { InventoryDashboardSchema, PurchaseOrderSchema, ReorderFormSchema } from "../src/widgets/views";

// Unit tests: pure functions, no database, no network, no Worker request.
// They run in milliseconds, so the rules they pin down are checked on every
// save. The integration tests (test/inventory-tools.test.ts and the rest)
// prove the same rules hold end to end, through /mcp and Neon.

describe("signedQuantity: what a movement does to stock on hand", () => {
  it("always takes stock away for a sale, whatever sign the model sent", () => {
    expect(signedQuantity("sold", 5)).toBe(-5);
    expect(signedQuantity("sold", -5)).toBe(-5);
  });

  it("always adds stock for a delivery or a return", () => {
    expect(signedQuantity("received", -40)).toBe(40);
    expect(signedQuantity("returned", 3)).toBe(3);
  });

  it("keeps the sign of a count correction", () => {
    expect(signedQuantity("adjusted", -2)).toBe(-2);
    expect(signedQuantity("adjusted", 7)).toBe(7);
  });
});

describe("PoNumber: the purchase order number input", () => {
  it("accepts PO-1001 in any capitals and trims it", () => {
    expect(PoNumber.parse(" po-1001 ")).toBe("PO-1001");
  });

  it("refuses anything that isn't PO- and at least four digits", () => {
    for (const bad of ["1001", "PO-12", "PO-1001; DROP TABLE x", "PO-ABCD", "org_abc/PO-1001"]) {
      expect(PoNumber.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("describeOrder: the text beside the purchase order card", () => {
  it("names the order, supplier, status, location, every line and the total", () => {
    const text = describeOrder({
      po_no: "PO-1002",
      supplier: "Indus Foods",
      location: "Main stockroom",
      status: "draft",
      note: null,
      created_at: "2026-12-21T10:00:00Z",
      approved_at: null,
      total: 4200,
      lines: [{ sku: "BR-5K", name: "Basmati rice 5 kg", qty: 2, unit_cost: 2100, line_total: 4200 }],
    });
    expect(text).toBe("PO-1002 to Indus Foods (draft), for Main stockroom, total 4200:\n  - 2 x BR-5K Basmati rice 5 kg at 2100 = 4200");
  });
});

describe("the plans", () => {
  it("gives a company on a lapsed or unknown subscription the free plan", () => {
    expect(effectivePlan(null)).toBe(PLANS.free);
    expect(effectivePlan({ planId: "team", status: "canceled" })).toBe(PLANS.free);
    expect(effectivePlan({ planId: "team", status: "past_due" })).toBe(PLANS.team);
  });

  it("maps only our own Stripe lookup keys to a plan", () => {
    expect(planForLookupKey("stockroom_business_monthly")).toBe("business");
    expect(planForLookupKey("someone_elses_price")).toBeNull();
    expect(planForLookupKey(undefined)).toBeNull();
  });

  it("raises every limit from plan to plan, and labels the prices", () => {
    for (const key of ["monthlyToolCalls", "monthlyPurchaseOrders", "monthlySearches", "maxMembers"] as const) {
      expect(PLANS.free[key], key).toBeLessThan(PLANS.team[key]);
      expect(PLANS.team[key], key).toBeLessThan(PLANS.business[key]);
    }
    expect(priceLabel(PLANS.free)).toBe("Free");
    expect(priceLabel(PLANS.team)).toBe("$29/month");
  });
});

describe("the screen schemas (src/widgets/views.ts)", () => {
  it("refuse a purchase order with an unknown status", () => {
    const order = { po_no: "PO-1", supplier: "x", location: "y", status: "shipped", note: null, created_at: "", approved_at: null, total: 0, lines: [] };
    expect(PurchaseOrderSchema.safeParse(order).success).toBe(false);
  });

  it("keep the dashboard's list to five items", () => {
    const row = { sku: "A", name: "a", unit: "u", location: "l", on_hand: 1, reorder_point: 2, reorder_qty: 3, supplier: null, low: true };
    const base = { stock_value: 0, products: 0, low_stock: 0, out_of_stock: 0, open_purchase_orders: 0, open_purchase_value: 0, currency: null };
    expect(InventoryDashboardSchema.safeParse({ ...base, running_low: Array(5).fill(row) }).success).toBe(true);
    expect(InventoryDashboardSchema.safeParse({ ...base, running_low: Array(6).fill(row) }).success).toBe(false);
  });

  it("need a location and the suppliers on the reorder form", () => {
    expect(ReorderFormSchema.safeParse({ locations: [], currency: null, selected_supplier: null, suppliers: [], no_supplier: [] }).success).toBe(false);
  });
});
