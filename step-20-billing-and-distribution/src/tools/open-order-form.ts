import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { readCatalog } from "../sales/catalog";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { withStorageErrors } from "./errors";

// Opens the order form (widgets/src/order-form.tsx). The tool itself only
// READS: it returns the company's customers and products, plus any draft the
// model filled in from the chat. The order is written only when the user
// presses "Create order", which calls create_order through the host, as the
// signed-in user, with all of create_order's own checks.

const OpenOrderFormInput = z.object({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("A customer the user already named, to preselect in the form. Leave it out if they didn't name one."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(100).describe("A product the user named, as in the catalog."),
        quantity: z.int({ error: "must be a whole number from 1 to 10000." }).min(1).max(10_000).describe("How many units, 1 to 10000."),
      }),
    )
    .max(50, "an order can have at most 50 items.")
    .optional()
    .describe("Products and quantities the user already named, to prefill. Leave it out to start with an empty form."),
});

const OpenOrderFormOutput = z.object({
  customers: z.array(z.object({ name: z.string(), city: z.string() })).describe("The company's customers, by name."),
  products: z
    .array(z.object({ name: z.string(), category: z.string(), list_price: z.number() }))
    .describe("The company's products, by name, with today's catalog price."),
  draft: z.object({
    customer: z.string().nullable(),
    items: z.array(z.object({ product: z.string(), quantity: z.number() })),
  }),
  truncated: z.boolean().describe("True when a list was cut short; the form says so."),
});

export function registerOpenOrderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Show an interactive order-entry form in the chat, where the user picks a customer and products, sets quantities and " +
        "presses Create order themselves. Use it when the user wants to enter, place, take or write up an order, or asks for " +
        "the order form, especially when they haven't given every customer, product and quantity yet. Call it straight away, " +
        "even with no details: don't ask the user for the customer or products first, because the form lists them to pick from. " +
        "Pass whatever they already said as customer and items to prefill the form. Opening the form saves nothing: the order is created only " +
        "when the user submits it. If the user has given everything and wants it done in the chat, call create_order directly. " +
        "How to choose an order tool: the whole order in one message means create_order; 'let me fill it in' or missing details means open_order_form; an order built over several messages means add_to_draft, then submit_draft." + shows("form"),
      inputSchema: OpenOrderFormInput,
      outputSchema: OpenOrderFormOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("form"),
    },
    async ({ customer, items }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("open_order_form", "It only reads, so it is safe to try again.", async () => {
        const catalog = await forTenant(caller, (db) => readCatalog(db, caller.orgId));
        const draft = { customer: customer ?? null, items: items ?? [] };
        // The text answer behind the screen (lesson 20.9): a client that shows
        // no widgets still gets the names it needs to call create_order.
        const text =
          `The order form is open for the user to fill in and submit. Nothing is saved until they press Create order.\n` +
          `Customers (${catalog.customers.length}): ${catalog.customers.map((c) => c.name).join(", ") || "none yet"}.\n` +
          `Products (${catalog.products.length}): ${catalog.products.map((p) => `${p.name} (${p.list_price})`).join(", ") || "none yet"}.` +
          (catalog.truncated ? "\nThe lists were cut short; ask the user for the exact name if theirs is missing." : "") +
          "\nIf the form doesn't appear for the user, confirm the customer, products and quantities with them and call create_order.";
        return {
          content: [{ type: "text", text }],
          structuredContent: { ...catalog, draft },
        };
      });
    },
  );
}
