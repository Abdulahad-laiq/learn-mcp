import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { safeErrorSummary } from "../safe-error";
import { createOrder } from "../sales/create-order";
import { markdownTable } from "../sales/format";
import { userState } from "../state";
import { getTenant } from "../tenant";
import { toolError } from "./errors";
import { checkWriteLimit } from "./rate-limit";

const SubmitDraftOutput = z.object({
  order_no: z.string().describe("The new order's number, such as SO-2246."),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
  total: z.number(),
});

export function registerSubmitDraft(server: McpServer): void {
  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Create a real sales order from the user's draft order (built with add_to_draft), dated today and priced at the catalog prices now. " +
        "The draft is cleared only after the order is saved; if the order can't be created, the draft stays as it was and the error says what to fix. " +
        "Calling it twice can't create two orders from one draft: the second call is refused or finds the draft already submitted. " +
        "When the user says their draft is ready or asks to submit or place it, this is the tool: confirm the customer, lines and estimated total with the user (view_draft) before calling.",
      inputSchema: z.object({}),
      outputSchema: SubmitDraftOutput,
      // Adds an order in Neon; nothing is overwritten. Not idempotent: each draft becomes a new order.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
      const limited = await checkWriteLimit(caller, "submit_draft");
      if (limited) return limited;
      const state = userState(caller);

      // 1. Lock the draft in the user's Durable Object (one call at a time there,
      //    so of two simultaneous submits only one gets the lock).
      let start;
      try {
        start = await state.beginSubmit();
      } catch (error) {
        console.error(`submit_draft failed to lock the draft: ${safeErrorSummary(error)}`);
        return toolError("The draft couldn't be read just now, so no order was created. Try submit_draft again in a few seconds.");
      }
      if (!start.ok) {
        if (start.reason === "submitting") return toolError("This draft is already being submitted. Wait a moment, then call view_draft or list_orders to see the order.");
        if (start.reason === "no_customer") return toolError("The draft has no customer yet. Ask the user who the order is for and call add_to_draft with customer, then submit again.");
        const last = start.lastSubmitted;
        return toolError(
          last
            ? `The draft is empty. The last draft was already submitted as order ${last.orderNo} at ${new Date(last.at).toISOString()}, so don't submit it again; check list_orders.`
            : "The draft is empty. Add a customer and products with add_to_draft first.",
        );
      }

      // 2. Create the order in Neon with the same code as create_order.
      const { token, draft } = start;
      let result;
      try {
        result = await createOrder(caller, { customer: draft.customer!, items: draft.lines });
      } catch (error) {
        console.error(`submit_draft failed: ${safeErrorSummary(error)}`);
        await state.abortSubmit(token).catch(() => undefined);
        return toolError(
          "The server's data store could not be reached just now. The order may or may not have been saved: check list_orders for it " +
            "before calling submit_draft again, so it is not created twice. The draft has been kept.",
        );
      }
      if (!result.ok) {
        await state.abortSubmit(token).catch(() => undefined);
        return toolError(`No order was created, and the draft is unchanged. Fix these with add_to_draft, then submit again:\n- ${result.problems.join("\n- ")}`);
      }

      // 3. The order is saved, so now the draft can go.
      const { order } = result;
      let note = "The draft has been cleared.";
      try {
        await state.finishSubmit(token, order.order_no);
      } catch (error) {
        console.error(`submit_draft could not clear the draft: ${safeErrorSummary(error)}`);
        note = `The draft could not be cleared, so it still shows these lines. Do NOT submit it again: call clear_draft once the user agrees.`;
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Created order ${order.order_no} for ${order.customer} on ${order.order_date}, total ${order.total.toLocaleString("en-US")}. ${note}\n\n` +
              markdownTable(order.lines),
          },
        ],
        structuredContent: order,
      };
    },
  );
}
