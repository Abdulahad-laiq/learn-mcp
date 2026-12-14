import type { Client } from "pg";

// The ten business questions answer_business_question can answer. Each is a
// fixed SQL statement written and reviewed here; the model only picks one by
// name and supplies a date range and a limit, which travel as parameters
// ($2, $3, $4), never as SQL. $1 is always the caller's company (org_id) from
// the verified token, so every query reads only that company's rows.

/** One row of an answer: column name to value. */
export type Row = Record<string, unknown>;

interface Question {
  title: string;
  /** For the tool description: when the model should pick this question. */
  when: string;
  /** Ranked questions take $4, the number of rows to return. */
  ranked: boolean;
  sql: string;
}

// Shared pieces. Revenue is quantity times the price each line paid
// (order_items.unit_price), never today's catalog price.
const LINES = `
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id`;
const IN_PERIOD = `o.org_id = $1 AND o.order_date BETWEEN $2::date AND $3::date`;
const REVENUE = `round(sum(i.quantity * i.unit_price), 2)::float8`;

export const QUESTIONS = {
  monthly_revenue: {
    title: "Revenue and orders by month",
    when: "revenue or sales over time, trends, a month's sales",
    ranked: false,
    sql: `
      SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
      ${LINES}
      WHERE ${IN_PERIOD}
      GROUP BY 1 ORDER BY 1`,
  },
  top_products: {
    title: "Top products by revenue",
    when: "best-selling or most important products",
    ranked: true,
    sql: `
      SELECT p.name AS product, c.name AS category,
             sum(i.quantity)::int AS units, ${REVENUE} AS revenue
      ${LINES}
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${IN_PERIOD}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product LIMIT $4`,
  },
  best_customers: {
    title: "Best customers by revenue",
    when: "who bought the most, biggest or most valuable customers",
    ranked: true,
    sql: `
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
      ${LINES}
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${IN_PERIOD}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer LIMIT $4`,
  },
  revenue_by_category: {
    title: "Revenue by product category",
    when: "which categories sell, the sales mix",
    ranked: false,
    sql: `
      SELECT c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue,
             round(100 * sum(i.quantity * i.unit_price) / sum(sum(i.quantity * i.unit_price)) OVER (), 1)::float8 AS share_pct
      ${LINES}
      JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE ${IN_PERIOD}
      GROUP BY c.name ORDER BY revenue DESC`,
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    when: "where sales come from, sales by city or region",
    ranked: false,
    sql: `
      SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
      ${LINES}
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      WHERE ${IN_PERIOD}
      GROUP BY cu.city ORDER BY revenue DESC`,
  },
  average_order_value: {
    title: "Orders, revenue and average order value",
    when: "totals for a period, how big a typical order is",
    ranked: false,
    sql: `
      WITH totals AS (
        SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
        ${LINES}
        WHERE ${IN_PERIOD}
        GROUP BY o.order_id)
      SELECT count(*)::int AS orders,
             round(coalesce(sum(total), 0), 2)::float8 AS revenue,
             round(coalesce(avg(total), 0), 2)::float8 AS average_order_value,
             round(coalesce(max(total), 0), 2)::float8 AS largest_order
      FROM totals`,
  },
  price_changes: {
    title: "Products sold at more than one price",
    when: "price rises or changes, what customers actually paid",
    ranked: false,
    sql: `
      WITH sold AS (
        SELECT p.product_id, p.name, i.unit_price, i.quantity, o.order_date
        ${LINES}
        JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE ${IN_PERIOD})
      SELECT name AS product, unit_price::float8 AS price_paid,
             min(order_date)::text AS first_sold, max(order_date)::text AS last_sold,
             sum(quantity)::int AS units
      FROM sold
      WHERE product_id IN (SELECT product_id FROM sold GROUP BY product_id HAVING count(DISTINCT unit_price) > 1)
      GROUP BY product_id, name, unit_price
      ORDER BY product, first_sold`,
  },
  inactive_customers: {
    title: "Customers with no orders in the period",
    when: "lapsed, lost or quiet customers (pass a recent `from`, such as the last 90 days)",
    ranked: false,
    sql: `
      SELECT cu.name AS customer, cu.city, cu.email, max(o.order_date)::text AS last_order
      FROM customers cu
      LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.customer_id, cu.name, cu.city, cu.email
      HAVING count(o.order_id) FILTER (WHERE o.order_date BETWEEN $2::date AND $3::date) = 0
      ORDER BY last_order NULLS FIRST, customer`,
  },
  unsold_products: {
    title: "Products with no sales in the period",
    when: "slow movers, dead stock, catalog items nobody bought",
    ranked: false,
    sql: `
      SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price,
             max(o.order_date)::text AS last_sold
      FROM products p
      JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
      LEFT JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.name, c.name, p.list_price
      HAVING count(o.order_id) FILTER (WHERE o.order_date BETWEEN $2::date AND $3::date) = 0
      ORDER BY last_sold NULLS FIRST, product`,
  },
  sales_by_weekday: {
    title: "Orders and revenue by day of the week",
    when: "busy days, when customers order, staffing or delivery planning",
    ranked: false,
    sql: `
      SELECT to_char(o.order_date, 'FMDay') AS weekday,
             count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
      ${LINES}
      WHERE ${IN_PERIOD}
      GROUP BY extract(isodow FROM o.order_date), 1
      ORDER BY extract(isodow FROM o.order_date)`,
  },
} satisfies Record<string, Question>;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export interface QuestionParams {
  /** First day included (YYYY-MM-DD), or undefined for no lower bound. */
  from?: string | undefined;
  /** Last day included (YYYY-MM-DD), or undefined for no upper bound. */
  to?: string | undefined;
  limit: number;
}

/** Runs one named question for one company, on the connection forTenant() gave the caller. */
export async function answerQuestion(db: Client, orgId: string, name: QuestionName, params: QuestionParams): Promise<Row[]> {
  const question: Question = QUESTIONS[name];
  // Postgres's own "-infinity" and "infinity" dates mean "no bound".
  const values: unknown[] = [orgId, params.from ?? "-infinity", params.to ?? "infinity"];
  if (question.ranked) values.push(params.limit);
  return (await db.query<Row>(question.sql, values)).rows;
}
