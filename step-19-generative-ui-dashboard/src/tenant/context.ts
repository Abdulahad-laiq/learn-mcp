import type { AuthInfo } from "@modelcontextprotocol/server";

// The tenant context: who is calling, for which company, with what role, on
// which isolation tier. It is built ONCE per request, by resolveTenant() in
// resolve.ts, from the verified token and the membership table, and every
// tool, resource and prompt handler reads it with getTenant(). Nothing a
// handler receives from the model can change it (TENANCY.md, section 3).

/** The roles the organization plugin stores. Our tools treat owner like admin. */
export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Where a company's business data lives (TENANCY.md, section 2): "shared" is
 * the shared Neon database with row-level security, "dedicated" is the
 * company's own Neon database (the enterprise tier).
 */
export const TIERS = ["shared", "dedicated"] as const;
export type Tier = (typeof TIERS)[number];

export interface TenantContext {
  /** The company this token was issued for (the token's `org_id`). Fixed for the token's whole life. */
  readonly orgId: string;
  /** The signed-in user (the token's `sub`). */
  readonly userId: string;
  /** The user's role in that company right now, read from the membership table on this request. */
  readonly role: Role;
  /** The company's isolation tier, from the tenants table, never from the request. */
  readonly tier: Tier;
  /**
   * For the dedicated tier, the Hyperdrive binding of the company's own
   * database; null for shared. Only the router in src/db.ts reads it: tools
   * never look at the tier or the database.
   */
  readonly databaseBinding: string | null;
  /** The app that holds the token, such as Claude or ChatGPT. */
  readonly clientId: string;
  /** A fresh ID for this request, carried into logs and background work. */
  readonly requestId: string;
}

/**
 * Membership decides WHICH company's data a call may touch (that is orgId,
 * and resolveTenant refuses non-members). The role decides WHAT the call may
 * do there: owners can do everything admins can.
 */
export function isAdmin(tenant: Pick<TenantContext, "role">): boolean {
  return tenant.role === "owner" || tenant.role === "admin";
}

/**
 * Packs the verified token's claims and the tenant context into the SDK's
 * AuthInfo for /mcp.
 *
 * Step 16: the raw access token is NOT passed on. No handler needs it, and a
 * handler that can't see it can't forward it to another service (token
 * passthrough, which the MCP spec forbids): a call to another service uses
 * the server's own credentials, such as a binding.
 */
export function toAuthInfo(claims: Record<string, unknown>, tenant: TenantContext, resource: string): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token: "",
    clientId: tenant.clientId,
    scopes: scope.split(" ").filter(Boolean),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { tenant },
  };
}

/**
 * The tenant context inside a tool, resource or prompt handler: pass the
 * handler's last argument (its context). /mcp reaches a handler only after the
 * token is verified and the tenant resolved, so a missing context is a wiring
 * bug, and we fail loudly rather than serve the call as nobody.
 */
export function getTenant(ctx: { http?: { authInfo?: AuthInfo } }): TenantContext {
  const tenant = ctx.http?.authInfo?.extra?.tenant as TenantContext | undefined;
  if (!tenant) throw new Error("No tenant context on this request");
  return tenant;
}
