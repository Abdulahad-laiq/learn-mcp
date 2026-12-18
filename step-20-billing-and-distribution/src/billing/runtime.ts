import { PLAN_IDS, PLANS, type PlanId } from "./plans";
import { currentPlan } from "./store";

// Step 20, prompt 5: the plan check for background work, at RUN time.
//
// A report or an import is counted against the plan it was started on, then
// runs later: a queued batch can wait minutes, a report waits for approval for
// days. If the company cancels (or moves to a smaller plan) in between, the
// work must not finish on a plan it no longer has. So, like the membership
// re-check (AGENTS.md, "Authority at run time"), each queue batch and each
// consequential Workflow step reads the company's plan from Neon again, right
// before it acts, and stops with a clear reason if the plan has gone down.

/** Free < Team < Business: the order of PLAN_IDS. */
function rank(plan: PlanId): number {
  return PLAN_IDS.indexOf(plan);
}

export type PlanCheck = { ok: true } | { ok: false; reason: string };

/**
 * May work that was started (and counted) on `startedOn` go on now? Yes while
 * the company's current plan is the same or bigger. Work from before step 20
 * carries no plan, and isn't stopped. `what` names the work for the reason.
 */
export async function planStillCovers(orgId: string, startedOn: PlanId | undefined, what: "import" | "report"): Promise<PlanCheck> {
  if (!startedOn) return { ok: true };
  const { plan } = await currentPlan(orgId);
  if (rank(plan.id) >= rank(startedOn)) return { ok: true };
  return {
    ok: false,
    reason:
      `The company's plan changed from ${PLANS[startedOn].name} to ${plan.name} after this ${what} started (the subscription was cancelled or downgraded), ` +
      `so the rest of the ${what} was stopped. Start it again within the ${plan.name} plan's limits, or upgrade first.`,
  };
}
