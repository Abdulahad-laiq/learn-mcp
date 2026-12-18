import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { noUpsellOf } from "../billing/listing";
import { billingLink, planStatus, priceLabel, usageLines } from "../billing/meter";
import { getTenant, isAdmin } from "../tenant";
import { PlanView } from "../widgets/views";
import { shows, widgetMeta } from "../widgets/resources";
import { withStorageErrors } from "./errors";

// Step 20: get_my_plan. The company's plan and this month's usage, for "what
// plan are we on?" and "how much have we used?". It is never counted or
// blocked by the plan check (src/billing/meter.ts, UNMETERED_TOOLS), so a
// company that has hit a limit can always see why. It changes nothing and
// sells nothing: the widget shows the numbers and one link that opens the
// billing page in the browser.

const GetMyPlanInput = z.object({});

export function registerGetMyPlan(server: McpServer): void {
  // registerAppTool: registerTool plus the link to the plan widget in _meta.ui.
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get my plan and usage",
      description:
        "Show the user's company plan (Free, Team or Business), its monthly limits and how much of each has been used this month " +
        "(tool calls, purchase orders, searches by meaning), and when the counts reset. Use it when the user asks about their plan, " +
        "their usage, or why a tool said a plan limit was reached. It is never counted against the limits. To upgrade, use upgrade_plan." +
        shows("plan"),
      inputSchema: GetMyPlanInput,
      outputSchema: PlanView,
      _meta: widgetMeta("plan"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const caller = getTenant(ctx);
      return withStorageErrors("get_my_plan", "It only reads, so it is safe to try again.", async () => {
        const status = await planStatus(caller);
        // Step 20: the ChatGPT listing shows no prices and no billing link (src/billing/listing.ts).
        const noUpsell = noUpsellOf(ctx.http?.authInfo);
        const usage = usageLines(status);
        const view: PlanView = {
          kind: "plan",
          plan: { id: status.plan.id, name: status.plan.name, price: noUpsell ? null : priceLabel(status.plan) },
          status: status.row && status.plan.id !== "free" ? status.row.status : null,
          renews_at: status.plan.id !== "free" ? (status.row?.currentPeriodEnd ?? null) : null,
          period: status.usage.period,
          resets_at: status.resetsAt,
          usage,
          max_members: status.plan.maxMembers,
          billing_url: noUpsell ? null : billingLink(caller),
          can_change_plan: isAdmin(caller),
        };
        const lines = usage.map((u) => `- ${u.label}: ${u.used.toLocaleString("en-US")} of ${u.limit.toLocaleString("en-US")} (${Math.round(u.share * 100)}%)`);
        const change = noUpsell
          ? "Your company's owner or admin can change the plan outside ChatGPT."
          : isAdmin(caller)
            ? `To change plan, call upgrade_plan, or open ${view.billing_url} in the browser.`
            : "Only an owner or admin of the company can change its plan.";
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Your company is on the ${view.plan.name} plan${view.plan.price ? ` (${view.plan.price})` : ""}${view.status ? `, status ${view.status}` : ""}. ` +
                `Usage for ${view.period}:\n${lines.join("\n")}\nCounts start again on ${view.resets_at.slice(0, 10)} (UTC). Up to ${view.max_members} members. ${change}`,
            },
          ],
          structuredContent: view,
        };
      });
    },
  );
}
