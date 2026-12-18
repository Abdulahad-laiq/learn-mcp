import { z } from "zod";

// Step 19: the props of the widget library, as Zod schemas (one schema gives
// the TypeScript type, the runtime check and the JSON Schema). A tool that
// shows a KPI card, a table or a chart puts one of these "views" in its
// structured content under `view`, and the widget draws ONLY the view. So the
// same table widget can show orders, best customers or unsold products: the
// tool decides the columns, the widget decides how a column of money looks.
//
// Every view shares the same base: a title, the period it covers, and the
// company's currency. The form and the report keep their own richer data
// (a draft order, a report run), but use the same base for their header.
//
// Nothing here reads data or knows the company: views are built by the tools,
// from rows the tenant module already scoped to the caller.

/** How a value is written: 12,345.50 (money), 12,345 (count), 12.5% (percent), as-is (text, date). */
export const Format = z.enum(["money", "count", "percent", "date", "text"]);
export type Format = z.infer<typeof Format>;

export const Period = z.object({ from: z.string().nullable(), to: z.string().nullable() });
export type Period = z.infer<typeof Period>;

/** The part every view shares. */
export const ViewBase = z.object({
  title: z.string().max(120).describe("The widget's heading, such as 'Sales by month'."),
  period: Period.nullable().describe("The dates the numbers cover; null for 'all sales'."),
  currency: z.string().max(10).nullable().describe("The company's currency code, or null when none is set."),
  note: z.string().max(300).nullable().describe("One short line under the heading, such as how a forecast was made."),
});

/**
 * A button that asks the host to call one of OUR tools with these arguments,
 * as the signed-in user (book lesson 20.4). The server wrote both, so the
 * widget never makes up a call; the server checks the company again anyway.
 */
export const ToolCall = z.object({
  tool: z.string().max(64),
  arguments: z.record(z.string(), z.unknown()),
});
export type ToolCall = z.infer<typeof ToolCall>;

export const ViewOption = ToolCall.extend({
  label: z.string().max(40),
  selected: z.boolean(),
});

export const KpiItem = z.object({
  label: z.string().max(40),
  value: z.number(),
  format: Format,
  change: z.number().nullable().describe("Change against the previous period, as a fraction (0.12 = +12%); null when there is nothing to compare."),
});
export type KpiItem = z.infer<typeof KpiItem>;

export const KpiView = ViewBase.extend({
  kind: z.literal("kpi"),
  items: z.array(KpiItem).min(1).max(4),
});
export type KpiView = z.infer<typeof KpiView>;

export const TableColumn = z.object({
  key: z.string().max(40),
  label: z.string().max(40),
  format: Format,
});

export const TableView = ViewBase.extend({
  kind: z.literal("table"),
  // Empty only when there are no rows: an answer with no rows has no columns to name.
  columns: z.array(TableColumn).max(8),
  /** The rows, or null when the tool already returns them under `rowsFrom` (so they aren't sent twice). */
  rows: z.array(z.record(z.string(), z.unknown())).max(50).nullable(),
  rowsFrom: z.string().max(40).nullable().describe("The structured-content field that holds the rows when `rows` is null."),
  /** Rows whose value in `key` is at least `atLeast` are highlighted (big orders). */
  highlight: z.object({ key: z.string(), atLeast: z.number(), label: z.string().max(40) }).nullable(),
  /** The call for the next page, or null on the last page. */
  more: ToolCall.nullable(),
});
export type TableView = z.infer<typeof TableView>;

export const ChartSeries = z.object({
  name: z.string().max(40),
  /** An estimate (a forecast) is drawn faded and labelled, never as fact. */
  estimate: z.boolean(),
  points: z.array(z.object({ label: z.string().max(60), value: z.number() })).max(36),
});

export const ChartView = ViewBase.extend({
  kind: z.literal("chart"),
  /** line: over time (months). bar: a ranking (products, customers, cities). */
  shape: z.enum(["line", "bar"]),
  format: Format,
  series: z.array(ChartSeries).min(1).max(3),
  /** Optional headline numbers above the chart, drawn with the KPI card's tiles. */
  headline: z.array(KpiItem).max(4),
  /** Buttons that switch the view (by month, by product, ...). */
  options: z.array(ViewOption).max(4),
});
export type ChartView = z.infer<typeof ChartView>;

export const View = z.discriminatedUnion("kind", [KpiView, TableView, ChartView]);
export type View = z.infer<typeof View>;

/** Fills the base fields a view leaves out. */
export function base(title: string, period: Period | null = null, currency: string | null = null, note: string | null = null) {
  return { title, period, currency, note };
}

/**
 * Step 20: what get_my_plan returns, and the plan widget draws. Not part of
 * the View union: it isn't a chart or a table, and only one tool shows it.
 * It holds no checkout: the widget only shows the plan and usage, and its one
 * link opens the billing page outside the chat.
 */
export const PlanUsageLine = z.object({
  meter: z.enum(["calls", "reports", "import_rows"]),
  label: z.string().max(40),
  used: z.number().int().min(0),
  limit: z.number().int().min(0),
  share: z.number().min(0).max(1).describe("used / limit, from 0 to 1."),
});

export const PlanView = z.object({
  kind: z.literal("plan"),
  plan: z.object({ id: z.enum(["free", "team", "business"]), name: z.string(), price: z.string().nullable().describe("Null where this listing shows no prices (the ChatGPT listing).") }),
  status: z.string().nullable().describe("The Stripe subscription's status (active, past_due, canceled...), or null on Free."),
  renews_at: z.string().nullable().describe("When the paid period ends or renews (ISO date), or null."),
  period: z.string().describe("The month the counts are for, YYYY-MM (UTC)."),
  resets_at: z.string().describe("When the counts start again (ISO time, the 1st of next month, UTC)."),
  usage: z.array(PlanUsageLine),
  max_members: z.number().int(),
  billing_url: z.string().nullable().describe("The billing page, opened in the browser; null where this listing shows no upgrade link."),
  can_change_plan: z.boolean().describe("True when the user is an owner or admin, who may change the plan on the billing page."),
});
export type PlanView = z.infer<typeof PlanView>;
