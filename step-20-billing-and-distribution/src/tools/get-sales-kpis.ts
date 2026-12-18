import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { displaySettings } from "../company/settings";
import { forTenant } from "../db";
import { previousPeriod } from "../sales/forecast";
import { answerQuestion } from "../sales/questions";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { base, KpiView } from "../widgets/views";
import { toolError, withStorageErrors } from "./errors";

// Step 19: the KPI card's tool. "How did we do last quarter?" wants three
// numbers and whether they went up, not a chart. No new SQL: both periods use
// answer_business_question's reviewed average_order_value query, so these
// numbers always agree with get_sales_summary's headline.

const isoDate = z.iso.date({ error: "must be a date written YYYY-MM-DD, such as 2026-03-01." });

const KpiInput = z.object({
  from: isoDate.describe("First day of the period (YYYY-MM-DD), such as 2026-10-01 for last quarter."),
  to: isoDate.describe("Last day of the period (YYYY-MM-DD), such as 2026-12-31."),
});

const Totals = z.object({ orders: z.number(), revenue: z.number(), average_order_value: z.number(), largest_order: z.number() });

const KpiOutput = z.object({
  period: z.object({ from: z.string(), to: z.string() }),
  previous_period: z.object({ from: z.string(), to: z.string() }).describe("The period just before, the same number of months (or days) long."),
  current: Totals,
  previous: Totals,
  currency: z.string().nullable().describe("The company's currency, or null if it hasn't set one (get_company_settings)."),
  view: KpiView.describe("What the KPI card widget draws (step 19's widget library)."),
});

/** The change from before to now as a fraction, or null when there was nothing before. */
function change(now: number, before: number): number | null {
  return before === 0 ? null : Math.round(((now - before) / before) * 1000) / 1000;
}

export function registerGetSalesKpis(server: McpServer): void {
  registerAppTool(
    server,
    "get_sales_kpis",
    {
      title: "Headline sales numbers",
      description:
        "The headline numbers for one period of the user's company's sales: revenue, orders and average order, each with its " +
        "change against the period just before (a quarter against the quarter before, a month against the month before). " +
        "Use it first for 'how did we do last quarter?', 'how was November?' or 'are we up on last month?'. Work out from and " +
        "to yourself (last quarter, last month) and say which dates you used. For the trend month by month add get_sales_summary; " +
        "for a single number from many questions use answer_business_question. Money is in the company's currency." +
        shows("kpiCard"),
      inputSchema: KpiInput,
      outputSchema: KpiOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("kpiCard"),
    },
    async ({ from, to }, ctx) => {
      const caller = getTenant(ctx);
      if (from > to) return toolError(`"from" (${from}) is after "to" (${to}). Swap them and try again.`);
      const before = previousPeriod(from, to);
      return withStorageErrors("get_sales_kpis", "It only reads, so it is safe to try again.", async () => {
        // One transaction: both periods and the settings describe the same moment.
        const [[now], [prev], { currency }] = await forTenant(caller, async (db) => [
          await answerQuestion(db, caller.orgId, "average_order_value", { from, to, limit: 1 }),
          await answerQuestion(db, caller.orgId, "average_order_value", { ...before, limit: 1 }),
          await displaySettings(caller, db),
        ]);
        const current = now as z.infer<typeof Totals>;
        const previous = prev as z.infer<typeof Totals>;
        const view: KpiView = {
          kind: "kpi",
          ...base("Sales at a glance", { from, to }, currency, `Compared with ${before.from} to ${before.to}`),
          items: [
            { label: "Revenue", value: current.revenue, format: "money", change: change(current.revenue, previous.revenue) },
            { label: "Orders", value: current.orders, format: "count", change: change(current.orders, previous.orders) },
            { label: "Average order", value: current.average_order_value, format: "money", change: change(current.average_order_value, previous.average_order_value) },
          ],
        };
        const pct = (c: number | null) => (c === null ? "no earlier sales to compare" : `${c >= 0 ? "+" : ""}${Math.round(c * 1000) / 10}%`);
        const text =
          `${from} to ${to}: revenue ${current.revenue.toLocaleString("en-US")}${currency ? ` ${currency}` : ""} (${pct(view.items[0]!.change)}), ` +
          `${current.orders} orders (${pct(view.items[1]!.change)}), average order ${current.average_order_value.toLocaleString("en-US")} ` +
          `(${pct(view.items[2]!.change)}), compared with ${before.from} to ${before.to}.` +
          (current.orders === 0 ? " There were no sales in this period." : "");
        return {
          content: [{ type: "text", text }],
          structuredContent: { period: { from, to }, previous_period: before, current, previous, currency, view },
        };
      });
    },
  );
}
