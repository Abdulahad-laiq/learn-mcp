import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { forTenant } from "../db";
import { markdownTable } from "../sales/format";
import { BadCursorError, listOrders } from "../sales/orders";
import { shows, widgetMeta } from "../widgets/resources";
import { base, TableView } from "../widgets/views";
import { displaySettings } from "../company/settings";
import { toolError, withStorageErrors } from "./errors";

const isoDate = z.iso.date({ error: "must be a date written YYYY-MM-DD, such as 2026-03-01." });

const ListOrdersInput = z.object({
  from: isoDate.optional().describe("First order day to include (YYYY-MM-DD). Leave it out for no start limit."),
  to: isoDate.optional().describe("Last order day to include (YYYY-MM-DD). Leave it out for no end limit."),
  customer: z.string().trim().min(1).max(100).optional().describe("Part of a customer's name, any capitals, such as 'madina'."),
  product: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("Part of a product's name, any capitals, such as 'tea'. Keeps orders that have a line for a matching product."),
  limit: z
    .int({ error: "must be a whole number from 1 to 50." })
    .min(1)
    .max(50)
    .default(20)
    .describe("Orders per page, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .max(200)
    .optional()
    .describe("The nextCursor from the previous page, to get the next page. Leave it out for the first page, and pass the same filters each time."),
});

const ListOrdersOutput = z.object({
  orders: z
    .array(
      z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.number().describe("Number of different products on the order."),
        units: z.number().describe("Total quantity across the lines."),
        total: z.number().describe("Order total: quantity times the price paid, summed over the lines."),
      }),
    )
    .describe("One page of orders, newest first."),
  nextCursor: z.string().nullable().describe("Pass as `cursor` for the next page. null means this was the last page."),
  view: TableView.describe("What the table widget draws (step 19's widget library)."),
});

const ORDER_COLUMNS: TableView["columns"] = [
  { key: "order_no", label: "Order", format: "text" },
  { key: "order_date", label: "Date", format: "date" },
  { key: "customer", label: "Customer", format: "text" },
  { key: "city", label: "City", format: "text" },
  { key: "lines", label: "Lines", format: "count" },
  { key: "units", label: "Units", format: "count" },
  { key: "total", label: "Total", format: "money" },
];

/** The table view of one page of orders; "Load more" repeats the call with the next cursor. */
export function ordersTableView(
  filters: { from?: string; to?: string; customer?: string; product?: string; limit: number },
  nextCursor: string | null,
  settings: { currency: string | null; largeSale: number | null } = { currency: null, largeSale: null },
): TableView {
  const period = filters.from || filters.to ? { from: filters.from ?? null, to: filters.to ?? null } : null;
  const named = [filters.customer && `customer "${filters.customer}"`, filters.product && `product "${filters.product}"`].filter(Boolean);
  return {
    kind: "table",
    ...base("Orders, newest first", period, settings.currency, named.length ? `Filtered by ${named.join(" and ")}` : null),
    columns: ORDER_COLUMNS,
    // The orders are already in the result as `orders`: point at them, don't copy them.
    rows: null,
    rowsFrom: "orders",
    // The company's large-sale threshold (get_company_settings): big orders stand out.
    highlight: settings.largeSale !== null ? { key: "total", atLeast: settings.largeSale, label: "Large sale" } : null,
    more: nextCursor
      ? { tool: "list_orders", arguments: JSON.parse(JSON.stringify({ ...filters, cursor: nextCursor })) as Record<string, unknown> }
      : null,
  };
}

export function registerListOrders(server: McpServer): void {
  // registerAppTool is registerTool plus the link to the widget in _meta.ui
  // (and the older ui/resourceUri key some hosts still read).
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "List the user's company's sales orders, newest first, one page at a time, optionally limited to a date range, " +
        "a customer or a product, and show them as an interactive orders table in the chat (with a Load more button). " +
        "Use it when the user wants to see, find, check or browse individual orders, such as 'show me last month's orders' " +
        "or 'what did Madina Traders order?'. Each order shows its number, date, customer, city, lines, units and total (in the company's currency). " +
        "When the result has a nextCursor there are more orders: call again with the same filters and that cursor. " +
        "For totals and rankings across many orders use get_sales_summary or answer_business_question instead of paging through everything." +
        shows("table"),
      inputSchema: ListOrdersInput,
      outputSchema: ListOrdersOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("table"),
    },
    async ({ from, to, customer, product, limit, cursor }, ctx) => {
      const caller = getTenant(ctx);
      if (from && to && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them, or leave one out, and try again.`);
      }
      return withStorageErrors("list_orders", "It only reads, so it is safe to try again.", async () => {
        try {
          const [{ rows, nextCursor }, settings] = await forTenant(caller, async (db) => [
            await listOrders(db, caller.orgId, { from, to, customer, product }, { limit, cursor }),
            await displaySettings(caller, db),
          ]);
          const orders = rows as z.infer<typeof ListOrdersOutput>["orders"];
          const more = nextCursor ? `\nMore orders exist: call list_orders again with the same filters and cursor "${nextCursor}".` : "\nThat is the last page.";
          const empty = orders.length === 0 ? "\nNo orders match. Try fewer or wider filters." : "";
          return {
            content: [{ type: "text", text: `${orders.length} order(s), newest first:\n\n${markdownTable(rows, limit)}${empty}${more}` }],
            structuredContent: { orders, nextCursor, view: ordersTableView({ from, to, customer, product, limit }, nextCursor, settings) },
          };
        } catch (error) {
          if (error instanceof BadCursorError) {
            return toolError(`${error.message} Call list_orders again without a cursor to start from the first page.`);
          }
          throw error;
        }
      });
    },
  );
}
