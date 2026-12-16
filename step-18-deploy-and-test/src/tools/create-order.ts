import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant";
import { createOrder } from "../sales/create-order";
import { markdownTable } from "../sales/format";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const Item = z.object({
  product: z.string().trim().min(1).max(100).describe("The product's name, as in the catalog (capitals do not matter), such as 'Black Tea 500g'."),
  quantity: z.int({ error: "must be a whole number from 1 to 10000." }).min(1).max(10_000).describe("How many units, 1 to 10000."),
});

const CreateOrderInput = z.object({
  customer: z.string().trim().min(1).max(100).describe("The customer's name, as it is in the customer list (capitals do not matter)."),
  order_date: z.iso
    .date({ error: "must be a date written YYYY-MM-DD, such as 2026-03-01." })
    .optional()
    .describe("The order day (YYYY-MM-DD), today or earlier. Leave it out for today."),
  items: z.array(Item).min(1, "an order needs at least one item.").max(50, "an order can have at most 50 items.").describe("The order lines, one per product."),
});

const CreateOrderOutput = z.object({
  order_no: z.string().describe("The new order's number, such as SO-2246."),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});

export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for one of the user's company's customers, with one or more products and quantities. " +
        "The order and all its lines are saved together, or not at all. Each line is priced at the product's current catalog price, " +
        "which stays on the order even if the price changes later. The order number is assigned automatically. " +
        "Customer and product names must already exist; if one doesn't, the error lists close matches. " +
        "This adds data and is NOT idempotent: calling it twice creates two orders, so after any error that is not a validation " +
        "message, check list_orders before trying again. Confirm the customer, products and quantities with the user before calling. " +
        "When the user would rather fill the order in themselves, or hasn't named everything yet, use open_order_form instead; " +
        "its form calls this tool when they submit. " +
        "How to choose an order tool: the whole order in one message means create_order; 'let me fill it in' or missing details means open_order_form; an order built over several messages means add_to_draft, then submit_draft. ",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // It writes (not read-only) but only adds a row; nothing is overwritten or deleted.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, order_date, items }, ctx) => {
      const caller = getTenant(ctx);
      // Step 11: the per-user write limit comes first (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit(caller, "create_order");
      if (limited) return limited;
      const today = new Date().toISOString().slice(0, 10);
      if (order_date && order_date > today) {
        return toolError(`order_date ${order_date} is in the future. Use ${today} or an earlier day, or leave it out for today.`);
      }
      if (order_date && order_date < "2000-01-01") {
        return toolError(`order_date ${order_date} is before 2000-01-01, which is not a real order date. Check the year.`);
      }
      return withStorageErrors(
        "create_order",
        "The order may or may not have been saved: check list_orders for it before trying again, so it is not created twice.",
        async () => {
          const result = await createOrder(caller, { customer, orderDate: order_date, items });
          if (!result.ok) {
            return toolError(`The order was not created, and nothing was saved. Fix these and call create_order again:\n- ${result.problems.join("\n- ")}`);
          }
          const { order } = result;
          return {
            content: [
              {
                type: "text",
                text:
                  `Created order ${order.order_no} for ${order.customer} on ${order.order_date}, total ${order.total.toLocaleString("en-US")}.\n\n` +
                  markdownTable(order.lines),
              },
            ],
            structuredContent: order,
          };
        },
      );
    },
  );
}
