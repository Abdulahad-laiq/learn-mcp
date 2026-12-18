import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkDraftNames } from "../sales/draft";
import { MAX_DRAFT_LINES, userState } from "../state";
import { getTenant } from "../tenant";
import { DraftOutput, draftResult } from "./draft-shared";
import { toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const AddToDraftInput = z.object({
  customer: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("The customer the order is for, as in the customer list (capitals do not matter). Replaces any customer chosen before. Leave it out to keep the current one."),
  items: z
    .array(
      z.object({
        product: z.string().trim().min(1).max(100).describe("The product's name, as in the catalog (capitals do not matter)."),
        quantity: z
          .int({ error: "must be a whole number from 0 to 10000." })
          .min(0)
          .max(10_000)
          .describe("The line's quantity, 1 to 10000. It REPLACES the quantity already in the draft for this product. 0 removes the line."),
      }),
    )
    .max(MAX_DRAFT_LINES)
    .default([])
    .describe("Lines to set in the draft, one per product. Leave it out to only set the customer."),
});

export function registerAddToDraft(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Build a sales order over several messages, without creating it yet. Sets the customer and/or the quantity of products " +
        "in the user's own draft order, which is kept between messages and conversations for 24 hours after its last change. " +
        "A quantity replaces that product's quantity in the draft (send 0 to remove a line), so sending the same call twice is harmless. " +
        "Customer and product names are checked against the company's lists right away; if one doesn't exist, nothing changes and the error lists close matches. " +
        "Returns the whole draft priced at today's catalog prices. When the user is happy with it, call submit_draft to create the order. " +
        "Use create_order instead when the user gives the whole order in one message. " +
        "How to choose an order tool: the whole order in one message means create_order; 'let me fill it in' or missing details means open_order_form; an order built over several messages means add_to_draft, then submit_draft. ",
      inputSchema: AddToDraftInput,
      outputSchema: DraftOutput,
      // Changes only the user's own draft. Setting the same values again gives the same draft.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer, items }, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "add_to_draft");
      if (limited) return limited;
      if (customer === undefined && items.length === 0) {
        return toolError("Nothing to add: give a customer, one or more items, or both. To see the draft, call view_draft.");
      }
      const duplicates = items.map((i) => i.product.toLowerCase()).filter((p, i, all) => all.indexOf(p) !== i);
      if (duplicates.length > 0) {
        return toolError(`"${duplicates[0]}" appears more than once. Send one item per product with its total quantity. Nothing was changed.`);
      }
      return withStorageErrors("add_to_draft", "Calling add_to_draft again with the same values is safe.", async () => {
        // Only real names go into the draft, spelled as the catalog spells them.
        const names = await checkDraftNames(caller, customer, items.map((i) => i.product));
        if (!names.ok) {
          return toolError(`The draft was not changed. Fix these and call add_to_draft again:\n- ${names.problems.join("\n- ")}`);
        }
        const lines = items.map((i) => ({ product: names.products.get(i.product.toLowerCase())!, quantity: i.quantity }));
        const update = await userState(caller).updateDraft({ customer: names.customer, lines });
        if (!update.ok) {
          return toolError(
            update.reason === "submitting"
              ? "The draft is being submitted right now, so it can't change. Call view_draft in a moment to see the result."
              : `A draft can have at most ${MAX_DRAFT_LINES} lines, and this would make more. Nothing was changed. Submit this order first, or remove lines with quantity 0.`,
          );
        }
        return draftResult(caller, update.draft, "Draft updated (not an order yet: call submit_draft to create it).");
      });
    },
  );
}
