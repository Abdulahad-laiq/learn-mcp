import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { upsertSupplier } from "../inventory/queries";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const UpsertSupplierInput = z.object({
  name: z.string().trim().min(1).max(120).describe("The supplier's name. An existing name is changed; a new one is added."),
  email: z.email().max(254).optional().describe("Where purchase orders go."),
  lead_time_days: z.number().int().min(0).max(365).default(7).describe("Days from order to delivery."),
  min_order_value: z.number().min(0).max(100_000_000).default(0).describe("The smallest order the supplier accepts, in the company's currency."),
});

const UpsertSupplierOutput = z.object({ status: z.enum(["created", "updated"]), name: z.string() });

export function registerUpsertSupplier(server: McpServer): void {
  server.registerTool(
    "upsert_supplier",
    {
      title: "Add or change a supplier",
      description:
        "Add a supplier to the user's company, or change one by its name: email, lead time and minimum order value. " +
        "Managers only (company admins and owners); others get a permission error.",
      inputSchema: UpsertSupplierInput,
      outputSchema: UpsertSupplierOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "upsert_supplier");
      if (limited) return limited;
      if (!isAdmin(caller)) return forbidden("upsert_supplier", caller.role, "managers (company admins and owners)");
      return withStorageErrors("upsert_supplier", "It is safe to retry: the same call gives the same supplier.", async () => {
        const result = await forTenant(caller, (db) =>
          upsertSupplier(db, caller.orgId, { name: args.name, email: args.email, leadTimeDays: args.lead_time_days, minOrderValue: args.min_order_value }),
        );
        return {
          content: [{ type: "text" as const, text: `Supplier ${args.name} ${result.status}.` }],
          structuredContent: { status: result.status, name: args.name },
        };
      });
    },
  );
}
