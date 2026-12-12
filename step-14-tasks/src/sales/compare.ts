import type { Client } from "pg";
import type { Row } from "./questions";

// compare_designs: the same question asked of the flat spreadsheet
// (staging.flat_sales, migration 0001) and of the normalized tables
// (migration 0004), with the differences explained. Fixed SQL only; $1 is
// the caller's company.

interface Comparison {
  title: string;
  flatSql: string;
  normalizedSql: string;
  /** Turns the two results into plain-language differences. */
  explain: (flat: Row[], normalized: Row[]) => string[];
}

type ListRow = Row;

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
const money = (n: number): string => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const COMPARISONS = {
  customer_details: {
    title: "Each customer's email and city",
    flatSql: `
      SELECT customer_name AS customer,
             array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities,
             array_agg(DISTINCT customer_email ORDER BY customer_email) AS emails,
             count(*)::int AS rows
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY customer_name ORDER BY customer_name`,
    normalizedSql: `
      SELECT name AS customer, city, email
      FROM customers WHERE org_id = $1 ORDER BY name`,
    explain: (flat) => {
      const out: string[] = [];
      for (const row of flat as ListRow[]) {
        const cities = list(row.cities);
        const emails = list(row.emails);
        if (cities.length > 1) {
          out.push(
            `Update anomaly: the spreadsheet gives ${String(row.customer)} ${cities.length} cities (${cities.join(", ")}) across ${String(row.rows)} rows, ` +
              "because the city is typed on every order line and only some rows were changed when they moved. The customers table stores the city once.",
          );
        }
        if (emails.length > 1) {
          out.push(
            `Update anomaly: the spreadsheet gives ${String(row.customer)} ${emails.length} emails (${emails.join(", ")}): a typing slip on one row. ` +
              "The customers table stores one email, and UNIQUE stops a second customer from reusing it.",
          );
        }
      }
      if (out.length === 0) out.push("Every customer has one city and one email in both designs.");
      return out;
    },
  },
  product_categories: {
    title: "Each product's category",
    flatSql: `
      SELECT product_name AS product,
             array_agg(DISTINCT category ORDER BY category) AS categories,
             count(*)::int AS rows
      FROM staging.flat_sales WHERE org_id = $1
      GROUP BY product_name ORDER BY product_name`,
    normalizedSql: `
      SELECT p.name AS product, c.name AS category
      FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 ORDER BY p.name`,
    explain: (flat, normalized) => {
      const out: string[] = [];
      const lists = (flat as ListRow[]).filter((r) => String(r.product).includes(","));
      if (lists.length > 0) {
        out.push(
          `First normal form broken: ${lists.length} spreadsheet cells hold several products, such as "${String(lists[0]!.product)}". ` +
            "A query can't group or count them as products; the normalized design has one row per product per order.",
        );
      }
      for (const row of flat as ListRow[]) {
        const categories = list(row.categories);
        if (!String(row.product).includes(",") && categories.length > 1) {
          out.push(
            `Update anomaly: the spreadsheet files ${String(row.product)} under ${categories.join(" and ")}. ` +
              "The products table points each product at exactly one category.",
          );
        }
      }
      const flatNames = flat.length - lists.length;
      out.push(`The spreadsheet has ${flatNames} distinct product names outside list cells; the products table has ${normalized.length} products.`);
      return out;
    },
  },
  revenue_by_category: {
    title: "Revenue by category",
    flatSql: `
      SELECT CASE WHEN ok THEN category ELSE '(several products in one cell)' END AS category,
             count(*)::int AS rows,
             round(sum(CASE WHEN ok THEN unit_price::numeric * quantity::int END), 2)::float8 AS revenue
      FROM (SELECT *, unit_price ~ '^\\d+(\\.\\d+)?$' AND quantity ~ '^\\d+$' AS ok
            FROM staging.flat_sales WHERE org_id = $1) AS f
      GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT c.name AS category, round(sum(i.quantity * i.unit_price), 2)::float8 AS revenue
      FROM order_items i
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY c.name ORDER BY c.name`,
    explain: (flat, normalized) => {
      const out: string[] = [];
      const total = (rows: Row[]) => rows.reduce((sum, r) => sum + (typeof r.revenue === "number" ? r.revenue : 0), 0);
      const skipped = flat.find((r) => r.category === "(several products in one cell)");
      if (skipped) {
        out.push(
          `${String(skipped.rows)} spreadsheet rows list several prices and quantities in one cell, so a simple SUM can't use them: their revenue is missing from the flat total.`,
        );
      }
      const byCategory = new Map(normalized.map((r) => [String(r.category), Number(r.revenue)]));
      for (const row of flat) {
        const name = String(row.category);
        if (row === skipped) continue;
        const right = byCategory.get(name);
        if (right === undefined) out.push(`The spreadsheet has a category "${name}" that the normalized data doesn't.`);
        else if (Number(row.revenue) !== right) {
          out.push(`${name}: ${money(Number(row.revenue))} from the spreadsheet, ${money(right)} from the normalized tables.`);
        }
      }
      out.push(
        `Total revenue: ${money(total(flat))} from the spreadsheet, ${money(total(normalized))} from the normalized tables. ` +
          "Mis-filed rows move revenue between categories, and list cells drop out, so the spreadsheet's totals drift.",
      );
      return out;
    },
  },
  product_prices: {
    title: "Each product's price",
    flatSql: `
      SELECT product_name AS product,
             array_agg(DISTINCT unit_price ORDER BY unit_price) AS prices,
             count(*)::int AS rows
      FROM staging.flat_sales WHERE org_id = $1 AND product_name NOT LIKE '%,%'
      GROUP BY product_name ORDER BY product_name`,
    normalizedSql: `
      SELECT p.name AS product, p.list_price::float8 AS list_price,
             array_agg(DISTINCT i.unit_price::float8 ORDER BY i.unit_price::float8) AS prices_paid
      FROM products p
      LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, p.list_price ORDER BY p.name`,
    explain: (flat) => {
      const out: string[] = [];
      for (const row of flat as ListRow[]) {
        const prices = list(row.prices);
        if (prices.length > 1) {
          out.push(
            `The spreadsheet shows ${String(row.product)} at ${prices.join(" and ")}, with nothing saying which is today's price. ` +
              "The normalized design keeps one catalog price (products.list_price) and, on purpose, the price each order paid (order_items.unit_price), so past revenue stays right when a price changes.",
          );
        }
      }
      const single = (flat as ListRow[]).filter((r) => Number(r.rows) === 1);
      for (const row of single) {
        out.push(
          `Delete anomaly: ${String(row.product)} appears on only one spreadsheet row. Deleting that order would delete the product and its price; in the normalized design the product stays.`,
        );
      }
      if (out.length === 0) out.push("Every product has one price in both designs.");
      return out;
    },
  },
} satisfies Record<string, Comparison>;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

/** Rows returned to the model per design: enough to see the problem, small enough for its context. */
export const MAX_ROWS = 25;

export interface ComparisonResult {
  flat: Row[];
  normalized: Row[];
  differences: string[];
}

export async function compareDesigns(db: Client, orgId: string, name: ComparisonName): Promise<ComparisonResult> {
  const comparison: Comparison = COMPARISONS[name];
  // One connection runs one statement at a time, so these two run in turn.
  const flat = (await db.query<Row>(comparison.flatSql, [orgId])).rows;
  const normalized = (await db.query<Row>(comparison.normalizedSql, [orgId])).rows;
  return { flat, normalized, differences: comparison.explain(flat, normalized) };
}
