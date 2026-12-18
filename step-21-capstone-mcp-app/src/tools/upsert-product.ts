import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { upsertProduct } from "../inventory/queries";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const UpsertProductInput = z.object({
  sku: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{0,31}$/, { error: "a SKU is letters, digits and dashes, such as BR-5K." }).describe("The product's SKU. An existing SKU is changed; a new one is added."),
  name: z.string().trim().min(1).max(120),
  unit: z.string().trim().min(1).max(20).default("each").describe("How it is counted: each, pack, bag, case..."),
  unit_cost: z.number().min(0).max(10_000_000).describe("What the company pays per unit, in its currency."),
  reorder_point: z.number().int().min(0).max(1_000_000).describe("Reorder when on hand falls to this or below."),
  reorder_qty: z.number().int().min(1).max(1_000_000).describe("How many to order when reordering."),
  supplier: z.string().trim().min(1).max(120).optional().describe("The preferred supplier's exact name (list_suppliers)."),
  description: z.string().trim().min(1).max(500).optional().describe("One plain sentence about what it is, for search by meaning."),
});

const UpsertProductOutput = z.object({ status: z.enum(["created", "updated"]), sku: z.string() });

export function registerUpsertProduct(server: McpServer): void {
  server.registerTool(
    "upsert_product",
    {
      title: "Add or change a product",
      description:
        "Add a product to the user's company's catalog, or change one by its SKU: name, unit, cost, reorder point and " +
        "quantity, preferred supplier. Managers only (company admins and owners); others get a permission error.",
      inputSchema: UpsertProductInput,
      outputSchema: UpsertProductOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "upsert_product");
      if (limited) return limited;
      if (!isAdmin(caller)) return forbidden("upsert_product", caller.role, "managers (company admins and owners)");
      return withStorageErrors("upsert_product", "It is safe to retry: the same call gives the same product.", async () => {
        const result = await forTenant(caller, (db) =>
          upsertProduct(db, caller.orgId, {
            sku: args.sku,
            name: args.name,
            unit: args.unit,
            unitCost: args.unit_cost,
            reorderPoint: args.reorder_point,
            reorderQty: args.reorder_qty,
            supplier: args.supplier,
            description: args.description,
          }),
        );
        if (result.status === "unknown_supplier") return toolError(`No supplier named "${args.supplier}". Check list_suppliers, or add it with upsert_supplier first.`);
        if (result.status === "name_taken") return toolError(`Another product is already called "${args.name}". Choose a different name.`);
        return {
          content: [{ type: "text" as const, text: `Product ${args.sku} ${result.status}.` }],
          structuredContent: { status: result.status, sku: args.sku },
        };
      });
    },
  );
}
