import type { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { safeErrorSummary } from "../safe-error";
import { confirmFirst } from "../security/confirm";
import { companyUsage, limitOf, type Meter, type UsageStatus } from "../state";
import type { TenantContext } from "../tenant";
import { PLANS, priceLabel, type Plan, type PlanId } from "./plans";
import { noUpsellOf } from "./listing";
import { currentPlan, type CompanyPlanRow } from "./store";

// Step 20: the plan check on every tool call (BILLING.md, "The check on every call").
//
//   token -> tenant -> PLAN -> USAGE -> run the tool
//
// src/security/harden.ts calls reserveUsage(caller, "calls", 1) before every
// tool except the two in UNMETERED_TOOLS, and gives the call back if the tool
// threw or only asked for a confirmation. The report and import tools also
// reserve their own meter (1 report, N import rows) once the person has
// confirmed. The count lives in the company's CompanyUsage Durable Object, the
// plan in Neon (with a short copy in the same object).
//
// At a limit the tool returns a clear, recoverable error: what ran out, when
// it resets, and the plain billing-page link, which opens in the browser.
// Payment never happens in the chat (book lesson 20.15).

/** Never counted or blocked: a company over its limit can always see why, and upgrade. */
export const UNMETERED_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan"]);

/** An action that would use at least this share of a monthly limit is confirmed first. */
export const LARGE_SHARE = 0.2;

/** The company, and (step 20, ChatGPT listing) whether to leave out the upgrade link. See src/billing/listing.ts. */
export type Payer = Pick<TenantContext, "orgId"> & { noUpsell?: boolean };

const METER_LABEL: Record<Meter, string> = { calls: "tool calls", reports: "sales reports", import_rows: "imported order rows" };

/** What reserveUsage holds until the work is done. */
export interface Hold {
  /** The plan the reservation was counted on. Background work carries it, to re-check at run time (src/billing/runtime.ts). */
  planId: PlanId;
  release(): Promise<void>;
}

export type ReserveResult = { ok: true; hold: Hold } | { ok: false; error: CallToolResult };

/**
 * Reserves `amount` of a meter for the caller's company, or returns the error
 * to give the model. Fails closed: if the count can't be checked, the tool
 * doesn't run.
 */
export async function reserveUsage(caller: Payer, meter: Meter, amount: number, tool: string): Promise<ReserveResult> {
  const stub = companyUsage(caller);
  let reservation;
  try {
    reservation = await stub.reserve(meter, amount);
    if (!reservation.ok && reservation.reason === "need_plan") {
      const { plan } = await currentPlan(caller.orgId);
      reservation = await stub.reserve(meter, amount, plan.id);
    }
  } catch (error) {
    console.error(`${tool} plan check failed: ${safeErrorSummary(error)}`);
    return { ok: false, error: errorText(`The server couldn't check your plan's usage just now, so ${tool} did not run and nothing was changed. Try again in a few seconds.`) };
  }
  if (reservation.ok) {
    const period = reservation.period;
    return {
      ok: true,
      hold: {
        planId: reservation.planId,
        async release() {
          try {
            await stub.refund(meter, amount, period);
          } catch (error) {
            // Only costs the company one unit; never hides the tool's own answer.
            console.error(`${tool} usage refund failed: ${safeErrorSummary(error)}`);
          }
        },
      },
    };
  }
  if (reservation.reason === "need_plan") {
    return { ok: false, error: errorText(`The server couldn't check your plan just now, so ${tool} did not run and nothing was changed. Try again in a few seconds.`) };
  }
  return { ok: false, error: limitReached(caller, tool, PLANS[reservation.planId], meter, reservation.used, reservation.limit, reservation.resetsAt, amount) };
}

/** The error at a limit: what ran out, until when, and where to upgrade (outside the chat). */
export function limitReached(
  caller: Payer,
  tool: string,
  plan: Plan,
  meter: Meter,
  used: number,
  limit: number,
  resetsAt: string,
  asked = 1,
): CallToolResult {
  const left = Math.max(0, limit - used);
  const need = asked > 1 ? ` This needs ${asked.toLocaleString("en-US")} and ${left.toLocaleString("en-US")} are left.` : "";
  return errorText(
    `Plan limit reached: your company's ${plan.name} plan includes ${limit.toLocaleString("en-US")} ${METER_LABEL[meter]} a month, ` +
      `and ${used.toLocaleString("en-US")} have been used this month.${need} ${tool} did not run and nothing was changed. ` +
      `The count starts again on ${resetsAt.slice(0, 10)} (UTC). ${upgradeHint(caller)} ` +
      "get_my_plan shows the plan and this month's usage, and still works.",
  );
}

/**
 * Where to upgrade. The plain link always works, in any client: it opens the
 * billing page in the browser, which asks the person to sign in and checks
 * their role again. Card details are typed only on Stripe's own page.
 *
 * For the ChatGPT listing (noUpsell) it only says who can change the plan,
 * with no link, price or tool to call (OpenAI's guidelines, section 5.1).
 */
export function upgradeHint(caller: Payer, planId?: PlanId): string {
  if (caller.noUpsell) return "Your company's owner or admin can change the plan outside ChatGPT.";
  return (
    `A company owner or admin can upgrade at ${billingLink(caller, planId)} (it opens in the browser; payment happens on Stripe's page, ` +
    "never in this chat), or ask you to call upgrade_plan. Never ask the user for card details."
  );
}

/** The billing page for the caller's company. The org parameter only picks which of the person's companies to show. */
export function billingLink(caller: Pick<TenantContext, "orgId">, planId?: PlanId): string {
  const url = new URL("/billing", env.BETTER_AUTH_URL);
  url.searchParams.set("org", caller.orgId);
  if (planId) url.searchParams.set("plan", planId);
  return url.toString();
}

export interface PlanStatus {
  plan: Plan;
  row: CompanyPlanRow | null;
  usage: UsageStatus["usage"];
  resetsAt: string;
}

/** The plan (always from Neon, the source of truth) and this month's counts. Counts nothing. */
export async function planStatus(caller: Pick<TenantContext, "orgId">): Promise<PlanStatus> {
  const [{ plan, row }, status] = await Promise.all([currentPlan(caller.orgId), companyUsage(caller).status()]);
  return { plan, row, usage: status.usage, resetsAt: status.resetsAt };
}

/** One line per meter, as get_my_plan and its widget show them. */
export function usageLines(status: PlanStatus) {
  return (["calls", "reports", "import_rows"] as const).map((meter) => {
    const limit = limitOf(status.plan, meter);
    const used = status.usage[meter];
    return { meter, label: METER_LABEL[meter], used, limit, share: limit ? Math.min(1, used / limit) : 1 };
  });
}

export { priceLabel };

/**
 * For an action that uses `amount` of a meter: undefined when it's a small
 * share; a sentence saying how much of the month's limit it uses when it's a
 * large one; or the limit error when it doesn't fit at all.
 */
export async function largeShare(
  caller: Payer,
  tool: string,
  meter: Meter,
  amount: number,
): Promise<{ kind: "small" } | { kind: "large"; sentence: string } | { kind: "over"; error: CallToolResult }> {
  const status = await planStatus(caller);
  const limit = limitOf(status.plan, meter);
  const used = status.usage[meter];
  if (used + amount > limit) return { kind: "over", error: limitReached(caller, tool, status.plan, meter, used, limit, status.resetsAt, amount) };
  const share = amount / limit;
  if (share < LARGE_SHARE) return { kind: "small" };
  const left = limit - used - amount;
  const sentence =
    `This uses ${amount.toLocaleString("en-US")} of the ${limit.toLocaleString("en-US")} ${METER_LABEL[meter]} your company's ${status.plan.name} plan ` +
    `includes each month (${Math.round(share * 100)}% of the monthly limit). ${used.toLocaleString("en-US")} are already used this month, so ` +
    `${left.toLocaleString("en-US")} would be left until ${status.resetsAt.slice(0, 10)}.`;
  return { kind: "large", sentence };
}

/**
 * Before an action that uses a large share of the month's limit (such as a
 * sales report on the Free plan, which includes two): a form-mode
 * confirmation that states the share, through step 16's confirmFirst (sealed
 * requestState, with the two-call confirmation_token as the fallback). The
 * tool must accept confirmation_token in its input. Returns undefined when the
 * action may go ahead.
 */
export async function confirmLargeShare(
  ctx: ServerContext,
  caller: Payer,
  request: { tool: string; args: Record<string, unknown>; meter: Meter; amount: number; what: string },
): Promise<CallToolResult | InputRequiredResult | undefined> {
  let share;
  try {
    share = await largeShare({ ...caller, noUpsell: caller.noUpsell ?? noUpsellOf(ctx.http?.authInfo) }, request.tool, request.meter, request.amount);
  } catch (error) {
    console.error(`${request.tool} plan check failed: ${safeErrorSummary(error)}`);
    return errorText(`The server couldn't check your plan's usage just now, so ${request.tool} did not run and nothing was changed. Try again in a few seconds.`);
  }
  if (share.kind === "over") return share.error;
  if (share.kind === "small") {
    // A small action needs no confirmation, but a token or form answer sent
    // anyway still has to be a real one (confirmFirst checks and spends it).
    if (request.args.confirmation_token === undefined && ctx.mcpReq.requestState() === undefined) return undefined;
  }
  return confirmFirst(ctx, {
    tool: request.tool,
    args: request.args,
    summary: `${request.what} ${share.kind === "large" ? share.sentence : ""}`.trim(),
    word: "USE",
  });
}

/**
 * Step 20: clears a company's cached plan after the webhook changed it, so the
 * next tool call reads the new plan from Neon. If this fails the copy still
 * expires within PLAN_CACHE_MS.
 */
export async function forgetCachedPlan(orgId: string): Promise<void> {
  try {
    await companyUsage({ orgId }).forgetPlan();
  } catch (error) {
    console.error(`Could not clear the cached plan: ${safeErrorSummary(error)}`);
  }
}

function errorText(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}
