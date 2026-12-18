import { exports } from "cloudflare:workers";
import { companyObjectName, tenantObjectName, type TenantContext } from "../tenant";

// The one way to reach a user's UserState object (step 11).
//
// The object's name comes ONLY from the verified tenant context: the company
// from the token and the user from the token's subject, both checked against
// the membership table on this request (step 7). No tool input ever reaches
// the name, so a model (or a prompt injection) can't ask for someone else's
// draft or spend someone else's rate limit. And because the name starts with
// the company, the same user in two companies has two separate objects.
//
// The class is this Worker's own export, declared in cloudflare.config.ts
// (exports.durableObject). With cf, a Worker reaches its own Durable Objects
// through `exports` from cloudflare:workers (ctx.exports), with no env binding.

export { AI_LIMIT, DRAFT_TTL_MS, MAX_DRAFT_LINES, MAX_WEBHOOKS, WINDOW_MS, WRITE_LIMIT, type DraftLine, type DraftView, type WebhookArgs, type WebhookErrorCategory, type WebhookSubscription } from "./user-state";

/** The caller's own UserState object: org:<orgId>:user:<userId>. */
export function userState(caller: Pick<TenantContext, "orgId" | "userId">) {
  return exports.UserState.getByName(tenantObjectName(caller));
}

// Step 20: the company's usage counter (src/state/company-usage.ts), one per
// company: org:<orgId>. From a tool call the company comes from the verified
// tenant context; from the Stripe webhook, from our own billing records.
export { limitOf, METERS, PLAN_CACHE_MS, periodOf, resetOf, type Meter, type Reservation, type Usage, type UsageStatus } from "./company-usage";

/** The company's CompanyUsage object: org:<orgId>. */
export function companyUsage(company: Pick<TenantContext, "orgId">) {
  return exports.CompanyUsage.getByName(companyObjectName(company));
}
