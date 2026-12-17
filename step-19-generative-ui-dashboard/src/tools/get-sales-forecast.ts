import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { displaySettings } from "../company/settings";
import { forTenant } from "../db";
import { linearForecast, type MonthPoint } from "../sales/forecast";
import { answerQuestion } from "../sales/questions";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { base, ChartView } from "../widgets/views";
import { toolError, withStorageErrors } from "./errors";

// Step 19: "show me the sales forecast". A straight-line trend through the
// last months of revenue (src/sales/forecast.ts), drawn on the chart as a
// dashed ESTIMATE after the real months. The method goes back with the
// numbers, so the model can say how it was made instead of presenting a
// guess as fact.

const ForecastInput = z.object({
  months_ahead: z.int({ error: "must be a whole number from 1 to 3." }).min(1).max(3).default(3).describe("How many months to project, 1 to 3. Defaults to 3."),
  history_months: z
    .int({ error: "must be a whole number from 3 to 24." })
    .min(3)
    .max(24)
    .default(12)
    .describe("How many of the latest months with sales to base the trend on, 3 to 24. Defaults to 12."),
});

const Month = z.object({ month: z.string(), revenue: z.number() });

const ForecastOutput = z.object({
  history: z.array(Month).describe("The actual months the trend was fitted to, oldest first."),
  forecast: z.array(Month).describe("The projected months: an estimate, not booked sales."),
  trend_per_month: z.number().describe("How much revenue the trend adds (or, if negative, loses) each month."),
  method: z.string(),
  currency: z.string().nullable(),
  view: ChartView.describe("What the chart widget draws (step 19's widget library)."),
});

export function registerGetSalesForecast(server: McpServer): void {
  registerAppTool(
    server,
    "get_sales_forecast",
    {
      title: "Forecast sales",
      description:
        "Project the user's company's revenue 1 to 3 months ahead from the trend of its latest months, and show the actual months " +
        "with the forecast after them. Use it for 'what's the forecast', 'where are sales heading' or 'what will next quarter look " +
        "like'. The forecast is a straight-line estimate, not booked orders: always say so, and say how many months it used. It " +
        "needs at least 3 months of sales. For past sales only, use get_sales_summary." +
        shows("chart"),
      inputSchema: ForecastInput,
      outputSchema: ForecastOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("chart"),
    },
    async ({ months_ahead, history_months }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("get_sales_forecast", "It only reads, so it is safe to try again.", async () => {
        const [rows, { currency }] = await forTenant(caller, async (db) => [
          await answerQuestion(db, caller.orgId, "monthly_revenue", { limit: 1 }),
          await displaySettings(caller, db),
        ]);
        const history: MonthPoint[] = rows.slice(-history_months).map((r) => ({ month: String(r.month), revenue: Number(r.revenue) }));
        if (history.length < 3) {
          return toolError(`A forecast needs at least 3 months of sales, and this company has ${history.length}. Show the months it has with get_sales_summary instead.`);
        }
        const { forecast, slope } = linearForecast(history, months_ahead);
        const first = history[0]!.month;
        const last = history[history.length - 1]!.month;
        const method = `A straight-line trend through ${history.length} months of revenue (${first} to ${last}), carried forward ${months_ahead} month(s).`;
        const view: ChartView = {
          kind: "chart",
          ...base("Revenue and forecast", { from: `${first}-01`, to: null }, currency, `Estimate: ${method}`),
          shape: "line",
          format: "money",
          series: [
            { name: "Revenue", estimate: false, points: history.map((p) => ({ label: p.month, value: p.revenue })) },
            // The estimate starts at the last real month, so the dashed line joins the solid one.
            { name: "Forecast", estimate: true, points: [history[history.length - 1]!, ...forecast].map((p) => ({ label: p.month, value: p.revenue })) },
          ],
          headline: [],
          options: [],
        };
        const text =
          `Forecast (an estimate, not booked sales): ${forecast.map((p) => `${p.month} about ${p.revenue.toLocaleString("en-US")}`).join(", ")}` +
          `${currency ? ` ${currency}` : ""}. The trend ${slope >= 0 ? "adds" : "loses"} about ${Math.abs(slope).toLocaleString("en-US")} a month. ${method}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: { history, forecast, trend_per_month: slope, method, currency, view },
        };
      });
    },
  );
}
