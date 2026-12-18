import type { TenantContext } from "./context";

// Names for everything the server stores or sends outside Neon. Row-level
// security protects rows, but not KV keys, Durable Object names, caches or
// queue messages (book lessons 18.12 and 19.10). So every such name starts with
// the company, and is built only by these helpers from the tenant context,
// never from tool input.

/** A piece of a name: non-empty and without ":", so parts can't run into each other. */
function checkPart(part: string, what: string): string {
  if (typeof part !== "string" || part.trim() === "" || part.includes(":")) {
    throw new Error(`${what} must be a non-empty string without ":"`);
  }
  return part;
}

/**
 * A KV key (or cache key) for the caller's company: org:<orgId>:<parts...>.
 * tenantKey(ctx, "settings") gives "org:org_123:settings". The company comes
 * from the context, so no part can point the key at another company; parts
 * may not contain ":", so ["a:b"] and ["a", "b"] can never collide.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  return ["org", checkPart(ctx.orgId, "orgId"), ...parts.map((p) => checkPart(p, "Each key part"))].join(":");
}

/**
 * The name of a Durable Object (step 11). Per user in their company by default:
 * org:<orgId>:user:<userId>. Pass { scope: "company" } for company-wide state:
 * org:<orgId>. Both come from the verified context only.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  options: { scope: "user" | "company" } = { scope: "user" },
): string {
  const org = companyObjectName(ctx);
  return options.scope === "company" ? org : `${org}:user:${checkPart(ctx.userId, "userId")}`;
}

/**
 * Step 20: the name of a company-wide Durable Object, org:<orgId>, when there
 * is no user behind the call (the Stripe webhook, which finds the company from
 * our own billing records). The same name tenantObjectName gives with
 * { scope: "company" }, so both reach the same object.
 */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${checkPart(ctx.orgId, "orgId")}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15). The handler that receives it re-checks the user's membership and role
 * before acting, because they may have changed since the request that sent it.
 */
export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

/** The envelope for background work started by this request. */
export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return Object.freeze({
    orgId: checkPart(ctx.orgId, "orgId"),
    userId: checkPart(ctx.userId, "userId"),
    requestId: checkPart(ctx.requestId, "requestId"),
  });
}
