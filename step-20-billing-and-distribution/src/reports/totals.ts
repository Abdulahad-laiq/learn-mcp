// Step 13: the numbers in a sales report, and how page subtotals become the
// report. Pure functions, no database: the "compute totals" step of the
// Workflow is safe to run any number of times because the same pages always
// give the same report.
//
// Money is in whole cents (integers), never floats: adding 0.1 + 0.2 in
// JavaScript gives 0.30000000000000004, and a report must add up exactly.

import { monthsOf, type ReportPeriod } from "./params";

/** One page's subtotals, as the "read orders page N" step saves them. */
export interface PageTotals {
  /** The last order_id on this page: the next page starts after it. Null when the page was empty. */
  lastOrderId: number | null;
  /** True when this page was the last one. */
  done: boolean;
  orders: number;
  byMonth: { month: string; orders: number; units: number; revenueCents: number }[];
  byProduct: { productId: number; name: string; units: number; revenueCents: number }[];
  byCustomer: { customerId: number; name: string; orders: number; revenueCents: number }[];
}

/** The finished report, saved as jsonb on the sales_reports row. */
export interface ReportTotals {
  /** Step 14: the months covered, both ends included. */
  period: ReportPeriod;
  orders: number;
  units: number;
  revenueCents: number;
  /** Every month of the period (YYYY-MM), in order, with zeros for a month with no sales. */
  byMonth: { month: string; orders: number; units: number; revenueCents: number }[];
  /** The best sellers by revenue (at most TOP_N). */
  topProducts: { productId: number; name: string; units: number; revenueCents: number }[];
  /** The biggest customers by revenue (at most TOP_N). */
  topCustomers: { customerId: number; name: string; orders: number; revenueCents: number }[];
  /** How many different products and customers sold or bought anything. */
  products: number;
  customers: number;
}

/** A report lists this many products and customers, so it stays small for the model. */
export const TOP_N = 10;

/** Adds up the pages. The same pages, in any order, give the same report. */
export function mergePages(period: ReportPeriod, pages: PageTotals[]): ReportTotals {
  const months = monthsOf(period).map((month) => ({ month, orders: 0, units: 0, revenueCents: 0 }));
  const index = new Map(months.map((m, i) => [m.month, i]));
  const products = new Map<number, ReportTotals["topProducts"][number]>();
  const customers = new Map<number, ReportTotals["topCustomers"][number]>();
  let orders = 0;

  for (const page of pages) {
    orders += page.orders;
    for (const m of page.byMonth) {
      const month = months[index.get(m.month) ?? -1];
      if (!month) continue;
      month.orders += m.orders;
      month.units += m.units;
      month.revenueCents += m.revenueCents;
    }
    for (const p of page.byProduct) {
      const seen = products.get(p.productId) ?? { productId: p.productId, name: p.name, units: 0, revenueCents: 0 };
      seen.units += p.units;
      seen.revenueCents += p.revenueCents;
      products.set(p.productId, seen);
    }
    // An order is on exactly one page, so per-customer order counts add up.
    for (const c of page.byCustomer) {
      const seen = customers.get(c.customerId) ?? { customerId: c.customerId, name: c.name, orders: 0, revenueCents: 0 };
      seen.orders += c.orders;
      seen.revenueCents += c.revenueCents;
      customers.set(c.customerId, seen);
    }
  }

  // Ties are broken by ID, so the same data always gives the same order.
  const top = <T extends { revenueCents: number }>(rows: T[], id: (row: T) => number) =>
    rows.sort((a, b) => b.revenueCents - a.revenueCents || id(a) - id(b)).slice(0, TOP_N);

  return {
    period,
    orders,
    units: months.reduce((n, m) => n + m.units, 0),
    revenueCents: months.reduce((n, m) => n + m.revenueCents, 0),
    byMonth: months,
    topProducts: top([...products.values()], (p) => p.productId),
    topCustomers: top([...customers.values()], (c) => c.customerId),
    products: products.size,
    customers: customers.size,
  };
}
