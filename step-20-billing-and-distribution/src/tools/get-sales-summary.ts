import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db";
import { markdownTable } from "../sales/format";
import { answerQuestion, type QuestionName } from "../sales/questions";
import { shows, widgetMeta } from "../widgets/resources";
import { base, ChartView } from "../widgets/views";
import { displaySettings } from "../company/settings";
import { toolError, withStorageErrors } from "./errors";

const isoDate = z.iso.date({ error: "must be a date written YYYY-MM-DD, such as 2026-03-01." });

// No new SQL: each grouping is one of answer_business_question's reviewed
// queries, and the headline totals are another. So a number here can never
// disagree with the same number from that tool.
const GROUPS = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
} as const satisfies Record<string, QuestionName>;

const SummaryInput = z.object({
  group_by: z.enum(["month", "product", "customer"]).describe("What to total revenue by: month, product or customer."),
  from: isoDate.optional().describe("First day to include (YYYY-MM-DD). Leave it out to start from the first sale."),
  to: isoDate.optional().describe("Last day to include (YYYY-MM-DD). Leave it out to run to the latest sale."),
  limit: z
    .int({ error: "must be a whole number from 1 to 50." })
    .min(1)
    .max(50)
    .default(10)
    .describe("For product and customer: how many of the biggest to return, 1 to 50. Defaults to 10. Months are always all of them."),
});

const SummaryOutput = z.object({
  group_by: z.enum(["month", "product", "customer"]),
  period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
  totals: z.object({
    orders: z.number(),
    revenue: z.number(),
    average_order_value: z.number(),
    largest_order: z.number(),
  }),
  groups: z.array(z.record(z.string(), z.unknown())).describe("Revenue by the chosen grouping, biggest first (months in date order)."),
  view: ChartView.describe("What the chart widget draws (step 19's widget library)."),
});

type Summary = Omit<z.infer<typeof SummaryOutput>, "view">;
const GROUP_LABELS = { month: "By month", product: "By product", customer: "By customer" } as const;

/** The chart view: revenue as a line by month or bars by product or customer, the totals as headline tiles. */
export function summaryChartView(s: Summary, limit: number, currency: string | null = null): ChartView {
  const { group_by: groupBy, totals: t } = s;
  const range = { from: s.period.from ?? undefined, to: s.period.to ?? undefined };
  return {
    kind: "chart",
    ...base(groupBy === "month" ? "Revenue by month" : `Top ${groupBy}s by revenue`, s.period.from || s.period.to ? s.period : null, currency),
    shape: groupBy === "month" ? "line" : "bar",
    format: "money",
    series: [{ name: "Revenue", estimate: false, points: s.groups.slice(0, 36).map((row) => ({ label: String(row[groupBy] ?? "—"), value: Number(row.revenue ?? 0) })) }],
    headline: [
      { label: "Orders", value: t.orders, format: "count", change: null },
      { label: "Revenue", value: t.revenue, format: "money", change: null },
      { label: "Average order", value: t.average_order_value, format: "money", change: null },
      { label: "Largest order", value: t.largest_order, format: "money", change: null },
    ],
    options: (Object.keys(GROUP_LABELS) as (keyof typeof GROUP_LABELS)[]).map((g) => ({
      label: GROUP_LABELS[g],
      selected: g === groupBy,
      tool: "get_sales_summary",
      arguments: JSON.parse(JSON.stringify({ ...range, group_by: g, limit })) as Record<string, unknown>,
    })),
  };
}

export function registerGetSalesSummary(server: McpServer): void {
  // registerAppTool is registerTool plus the link to the widget in _meta.ui
  // (and the older ui/resourceUri key some hosts still read).
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals for the user's company's sales: the overall order count, revenue, average and largest order, plus revenue " +
        "broken down by month, by product or by customer, optionally for a date range, shown as an interactive sales chart " +
        "in the chat. Use it for trends, totals and rankings: 'how are sales going', 'chart our sales by month', " +
        "'what did we sell last quarter', 'who are our best customers' or 'which products sell best'. Prefer it over " +
        "answer_business_question for revenue by month, top products and best customers. To see individual orders use list_orders. " +
        "Revenue uses the price each order actually paid, in the company's currency (get_company_settings). Each call shows " +
        "a new chart, so don't repeat a call for the same dates and grouping." + shows("chart"),
      inputSchema: SummaryInput,
      outputSchema: SummaryOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("chart"),
    },
    async ({ group_by, from, to, limit }, ctx) => {
      const caller = getTenant(ctx);
      if (from && to && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them, or leave one out, and try again.`);
      }
      return withStorageErrors("get_sales_summary", "It only reads, so it is safe to try again.", async () => {
        // Both queries in one transaction, so the totals and the groups describe the same moment.
        const [[totals], groups, { currency }] = await forTenant(caller, async (db) => [
          await answerQuestion(db, caller.orgId, "average_order_value", { from, to, limit }),
          await answerQuestion(db, caller.orgId, GROUPS[group_by], { from, to, limit }),
          await displaySettings(caller, db),
        ]);
        const t = totals as z.infer<typeof SummaryOutput>["totals"];
        const period = from || to ? `${from ?? "first sale"} to ${to ?? "latest sale"}` : "all sales";
        const headline =
          `${t.orders.toLocaleString("en-US")} orders, revenue ${t.revenue.toLocaleString("en-US")}, ` +
          `average order ${t.average_order_value.toLocaleString("en-US")}, largest ${t.largest_order.toLocaleString("en-US")}`;
        const empty = groups.length === 0 ? "\nNo sales in this period." : "";
        return {
          content: [{ type: "text", text: `Sales summary (${period}): ${headline}.\n\nBy ${group_by}:\n\n${markdownTable(groups, 50)}${empty}` }],
          structuredContent: (() => {
            const summary: Summary = { group_by, period: { from: from ?? null, to: to ?? null }, totals: t, groups };
            return { ...summary, view: summaryChartView(summary, limit, currency) };
          })(),
        };
      });
    },
  );
}
