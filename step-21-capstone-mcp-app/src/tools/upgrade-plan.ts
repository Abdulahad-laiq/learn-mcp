import { inputRequired, inputResponse, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { openCheckout } from "../billing/checkout";
import { billingLink } from "../billing/meter";
import { PaidPlanId, PLANS, priceLabel } from "../billing/plans";
import { currentPlan } from "../billing/store";
import { safeErrorSummary } from "../safe-error";
import { checkRoundTrip, clientSupportsUrlElicitation, sealRoundTrip } from "../security/confirm";
import { getTenant, isAdmin } from "../tenant";
import { forbidden, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";

// Step 20: upgrade_plan. "Upgrade us to Team" in the chat.
//
// The chat never takes a card. This tool only OPENS Stripe's own Checkout page
// in the person's browser, through a URL-mode elicitation (MCP 2026-07-28,
// multi round-trip): the first call creates the Checkout session for the
// company and returns input_required with the session's URL and a sealed
// requestState (step 16's seal: bound to this company, user, tool and
// arguments). The client shows the link to the PERSON, who opens it; the
// model can't. The retry only reports what happened. Nothing here changes the
// plan: only Stripe's signed webhook does, once the payment has gone through
// (src/billing/webhook.ts).
//
// A client without URL elicitation gets the plain billing-page link instead,
// the same link every limit error carries.

const UpgradePlanInput = z.object({
  plan: PaidPlanId.describe("The plan to move to: team ($29/month) or business ($99/month)."),
});

export function registerUpgradePlan(server: McpServer): void {
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan",
      description:
        "Open Stripe's secure checkout page in the user's browser so a company owner or admin can move the company from Free to a paid " +
        "plan (team or business). Use it when the user asks to upgrade, or after a plan limit was reached and they want more. Payment " +
        "happens only on Stripe's page, never in the chat: never ask the user for card details. The plan does NOT change when this " +
        "returns, only once Stripe confirms the payment; call get_my_plan afterwards to check. Only owners and admins may upgrade.",
      inputSchema: UpgradePlanInput,
      // It records a Checkout session and opens a page; the plan itself changes
      // only after payment, through the webhook.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const caller = getTenant(ctx);
      // Step 11: the per-user write limit, so a loop can't open Stripe sessions without end.
      const limited = await checkWriteLimit(caller, "upgrade_plan");
      if (limited) return limited;
      if (!isAdmin(caller)) return forbidden("upgrade_plan", caller.role);
      const wanted = PLANS[args.plan];

      // Round 2: the person has seen the link. The SDK already checked the
      // seal, expiry and binding; this checks it was for this tool and plan.
      const round = await checkRoundTrip(ctx, "upgrade_plan", args);
      if (round !== "none") {
        if (round !== "ok") return round;
        const answer = inputResponse(ctx.mcpReq.inputResponses, "checkout");
        if (answer.kind === "elicit" && answer.action === "accept") {
          return {
            content: [
              {
                type: "text",
                text:
                  `Stripe's checkout page for the ${wanted.name} plan was opened in the browser. Nothing has changed yet: the plan changes ` +
                  "only when Stripe confirms the payment, usually within seconds of paying. Call get_my_plan to check.",
              },
            ],
          };
        }
        return { content: [{ type: "text", text: `The checkout page wasn't opened, so nothing was bought and the plan is unchanged.` }] };
      }

      return withStorageErrors("upgrade_plan", "Nothing was bought. It is safe to try again.", async () => {
        const { plan } = await currentPlan(caller.orgId);
        if (plan.id === wanted.id) return toolError(`Your company is already on the ${plan.name} plan. Nothing to do.`);
        if (plan.id !== "free") {
          return toolError(
            `Your company already pays for the ${plan.name} plan. A second subscription would charge twice, so switching between paid plans ` +
              `is done by cancelling the current one first. The billing page is ${billingLink(caller)}.`,
          );
        }

        // The fallback: no URL elicitation, so a plain link the user opens.
        if (!clientSupportsUrlElicitation(ctx)) {
          const link = billingLink(caller, wanted.id);
          return {
            content: [
              {
                type: "text",
                text:
                  `Give the user this link to upgrade to ${wanted.name} (${priceLabel(wanted)}): ${link} . It opens in their browser, ` +
                  "asks them to sign in, and payment happens on Stripe's page. The plan changes only after payment; call get_my_plan to check. " +
                  "Never ask for card details in the chat.",
              },
            ],
            structuredContent: { status: "open_link", plan: wanted.id, url: link },
          };
        }

        const { sealed, nonce } = await sealRoundTrip(ctx, "upgrade_plan", args);
        let checkout;
        try {
          checkout = await openCheckout({ orgId: caller.orgId, userId: caller.userId, planId: args.plan, email: null, attempt: nonce });
        } catch (error) {
          console.error(`upgrade_plan checkout failed: ${safeErrorSummary(error)}`);
          return toolError(`Stripe's checkout page couldn't be opened just now. Nothing was bought. Try again, or use the billing page: ${billingLink(caller, wanted.id)}`);
        }
        if (!checkout.ok) return toolError(`Your company already pays for the ${checkout.planName} plan. Nothing was bought.`);
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicitUrl({
              message:
                `Upgrade to ${wanted.name} (${priceLabel(wanted)}): open Stripe's secure checkout page to pay. ` +
                "Card details are entered only on Stripe's page. Your plan changes once Stripe confirms the payment.",
              url: checkout.url,
            }),
          },
          requestState: sealed,
        });
      });
    },
  );
}
