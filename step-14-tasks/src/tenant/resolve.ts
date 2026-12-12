import { env } from "cloudflare:workers";
import { routeFor } from "../db";
import { ROLES, type Role, type TenantContext } from "./context";

/** The verified access token's claims, as requireMcpAuth hands them over. */
type TokenClaims = Record<string, unknown>;

/** Why a verified token still can't be used. */
export type TenantProblem = "missing_claims" | "not_a_member";

/**
 * Turns a verified token (requireMcpAuth has already checked its signature,
 * issuer, audience and expiry) into the tenant context for this request. The
 * ONLY place a TenantContext is made.
 *
 * - The company comes from the token's org_id claim, sealed in when the user
 *   picked it at connect time. It is never read from tool arguments, headers
 *   or anything the model sends, and a token speaks for that one company for
 *   its whole life: to work in another company, the user reconnects.
 * - Membership and role are read from the membership table on EVERY request,
 *   not trusted from the token, so a removed member is refused and a demoted
 *   admin loses admin tools on their very next call (book lesson 18.14).
 * - The tier and the company's database come from the tenants table (the
 *   router in src/db.ts), read once here, only after membership is confirmed.
 */
export async function resolveTenant(claims: TokenClaims, requestId: string = crypto.randomUUID()): Promise<TenantContext | TenantProblem> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  const clientId = claims.client_id ?? claims.azp;
  if (!isId(userId) || !isId(orgId) || typeof clientId !== "string") return "missing_claims";

  const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  const role = row ? strongestRole(row.role) : undefined;
  if (!role) return "not_a_member";

  const { tier, databaseBinding } = await routeFor(orgId);
  // Frozen, so no handler can change whose request this is halfway through.
  return Object.freeze({ orgId, userId, role, tier, databaseBinding, clientId, requestId });
}

/** A non-empty ID with no ":" (IDs become parts of tenant-scoped names, see names.ts). */
function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !value.includes(":");
}

/** The organization plugin can store several roles, comma-separated. Keep the strongest. */
export function strongestRole(stored: string): Role | undefined {
  const held = stored.split(",").map((r) => r.trim());
  return ROLES.find((role) => held.includes(role));
}

/**
 * Step 12: authority at run time, for background work. A queue message (or,
 * later, a Workflow run, task or event) carries the tenant envelope of the
 * request that started it, which may have been minutes or hours ago. Before
 * each consequential action the handler calls this to read the user's
 * membership and role in that company AGAIN, from the membership table, so a
 * user removed or demoted since then is refused (book lesson 18.14).
 *
 * It returns the same frozen TenantContext a request gets, for the user and
 * company in the envelope, or "not_a_member". The caller decides whether the
 * role is enough for its action.
 */
export async function recheckEnvelope(
  envelope: { orgId: string; userId: string; requestId: string },
  clientId = "background",
): Promise<TenantContext | "not_a_member"> {
  if (!isId(envelope.orgId) || !isId(envelope.userId)) return "not_a_member";
  const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(envelope.userId, envelope.orgId)
    .first<{ role: string }>();
  const role = row ? strongestRole(row.role) : undefined;
  if (!role) return "not_a_member";
  const { tier, databaseBinding } = await routeFor(envelope.orgId);
  return Object.freeze({ orgId: envelope.orgId, userId: envelope.userId, role, tier, databaseBinding, clientId, requestId: envelope.requestId });
}
