import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { companyCurrency, reorderCandidates, type ReorderLine } from "../inventory/queries";
import { getTenant } from "../tenant";
import { shows, widgetMeta } from "../widgets/resources";
import { ReorderFormSchema } from "../widgets/views";
import { toolError, withStorageErrors } from "./errors";

// Step 21: the reorder form. This tool only READS: it opens the form with the
// low items for each supplier and suggested quantities. Nothing is ordered
// until the user presses "Create draft" in the form, which asks the host to
// call create_purchase_order, as the signed-in user, with what they chose. So
// the server still checks every SKU, the supplier, the role and the rate limit.

const OpenReorderFormInput = z.object({
  supplier: z.string().trim().min(1).max(120).optional().describe("Open the form on this supplier, by the name the user gave. Leave out to start with the supplier that has the most low items."),
  location: z.string().trim().min(1).max(100).default("Main stockroom").describe("The location to restock, by its exact name."),
});

export function registerOpenReorderForm(server: McpServer): void {
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open the reorder form",
      description:
        "Open a form where the user restocks: it lists the low items for each supplier with suggested quantities, the " +
        "user changes what they want, and the form creates a DRAFT purchase order. Use it when the user wants to ORDER: " +
        "'let's reorder', 'restock the shop', 'order more from Indus Foods'. This tool itself orders nothing. To only see " +
        "what is low, use list_low_stock." +
        shows("reorderForm"),
      inputSchema: OpenReorderFormInput,
      outputSchema: ReorderFormSchema,
      _meta: widgetMeta("reorderForm"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ supplier, location }, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("open_reorder_form", "It only reads, so it is safe to try again.", async () => {
        const found = await forTenant(caller, async (db) => {
          const candidates = await reorderCandidates(db, caller.orgId, location);
          return candidates && { ...candidates, currency: await companyCurrency(db, caller.orgId) };
        });
        if (!found) return toolError(`No location named "${location}". Use get_stock_levels to see your locations.`);

        const strip = ({ supplier: _s, ...line }: ReorderLine) => line;
        const suppliers = found.suppliers.map((s) => ({ ...s, lines: found.lines.filter((l) => l.supplier === s.name).map(strip) }));
        const noSupplier = found.lines.filter((l) => l.supplier === null).map(strip);
        // The supplier the user named (matched without case), or the one with the most low items.
        const named = supplier ? suppliers.find((s) => s.name.toLowerCase() === supplier.toLowerCase()) : undefined;
        if (supplier && !named) return toolError(`No supplier named "${supplier}". Use list_suppliers for the exact name.`);
        const busiest = [...suppliers].sort((a, b) => b.lines.length - a.lines.length)[0];
        const selected = named ?? (busiest && busiest.lines.length > 0 ? busiest : null);

        const summary = suppliers
          .filter((s) => s.lines.length > 0)
          .map((s) => `- ${s.name}: ${s.lines.map((l) => `${l.suggested_qty} x ${l.sku}`).join(", ")}`);
        const text = found.lines.length
          ? `The reorder form is open for ${location}${selected ? `, on ${selected.name}` : ""}. Suggested:\n${summary.join("\n")}` +
            (noSupplier.length ? `\n${noSupplier.length} low product(s) have no supplier set.` : "") +
            "\nThe user picks quantities and presses Create draft; nothing is ordered until then."
          : `Nothing is low at ${location}, so there is nothing to reorder. The form is open if the user still wants to order.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            location,
            locations: found.locations,
            currency: found.currency,
            selected_supplier: selected?.name ?? null,
            suppliers,
            no_supplier: noSupplier,
          },
        };
      });
    },
  );
}
