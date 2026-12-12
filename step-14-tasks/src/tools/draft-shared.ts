import { z } from "zod";
import { priceDraft } from "../sales/draft";
import { DRAFT_TTL_MS, type DraftView } from "../state";
import type { TenantContext } from "../tenant";

// What add_to_draft, view_draft and clear_draft return: the caller's draft
// order, priced at today's catalog prices (step 11).

export const DraftOutput = z.object({
  customer: z.string().nullable().describe("The customer the order is for, or null if not chosen yet."),
  lines: z.array(
    z.object({
      product: z.string(),
      quantity: z.number(),
      unit_price: z.number().nullable().describe("Today's catalog price; null if the product no longer exists."),
      line_total: z.number().nullable(),
    }),
  ),
  estimated_total: z.number().describe("At today's prices. The order is priced when submit_draft creates it."),
  expires_at: z.string().nullable().describe("When the draft is cleared if nobody changes it (24 hours after the last change)."),
  submitting: z.boolean().describe("True while submit_draft is saving this draft."),
  last_submitted_order: z.string().nullable().describe("The order number the last submit_draft created, if any."),
});
export type DraftOutput = z.infer<typeof DraftOutput>;

/** The draft as structured content plus a short text summary for the model. */
export async function draftResult(caller: TenantContext, draft: DraftView, heading: string) {
  const { lines, estimated_total } = await priceDraft(caller, draft.lines);
  const output: DraftOutput = {
    customer: draft.customer,
    lines,
    estimated_total,
    expires_at: draft.lines.length > 0 || draft.customer ? new Date(draft.updatedAt + DRAFT_TTL_MS).toISOString() : null,
    submitting: draft.submitting,
    last_submitted_order: draft.lastSubmitted?.orderNo ?? null,
  };
  return { content: [{ type: "text" as const, text: `${heading}\n\n${describeDraft(output)}` }], structuredContent: output };
}

function describeDraft(d: DraftOutput): string {
  if (d.lines.length === 0 && !d.customer) return "The draft is empty.";
  const who = d.customer ? `Customer: ${d.customer}.` : "Customer: not chosen yet (add_to_draft with customer).";
  const rows = d.lines.map((l) =>
    l.unit_price === null
      ? `- ${l.product} x ${l.quantity}: no longer in the catalog, remove it with quantity 0`
      : `- ${l.product} x ${l.quantity} at ${l.unit_price.toLocaleString("en-US")} = ${l.line_total!.toLocaleString("en-US")}`,
  );
  return [who, ...(rows.length ? rows : ["No lines yet."]), `Estimated total at today's prices: ${d.estimated_total.toLocaleString("en-US")}.`].join("\n");
}
