import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";

/** The verified access token's claims, as requireMcpAuth hands them over. */
type TokenClaims = Record<string, unknown>;

/** The roles the organization plugin stores. Our tools treat owner like admin. */
export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Who is calling, as every tool handler sees it. Built on the server for each
 * request from the verified token and the membership table, never from
 * anything the model sends.
 */
export interface Identity {
  /** The signed-in user (the token's `sub`). */
  userId: string;
  /** The company chosen when the user connected (the token's `org_id`). */
  orgId: string;
  /** The user's role in that company right now, read from D1 on this request. */
  role: Role;
  /** The app that holds the token, such as Claude or ChatGPT. */
  clientId: string;
}

/** Why a verified token still can't be used. */
export type IdentityProblem = "missing_claims" | "not_a_member";

/**
 * Turns a verified token (signature, issuer, audience and expiry are already
 * checked by requireMcpAuth) into an Identity.
 *
 * The role is looked up in the membership table on every request rather than
 * trusted from the token, so removing someone from the company, or demoting
 * them, takes effect on their very next call.
 */
export async function resolveIdentity(claims: TokenClaims): Promise<Identity | IdentityProblem> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  const clientId = claims.client_id ?? claims.azp;
  if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
    return "missing_claims";
  }

  const row = await env.AUTH_DB.prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  const role = row ? strongestRole(row.role) : undefined;
  if (!role) return "not_a_member";

  return { userId, orgId, role, clientId };
}

/** The organization plugin can store several roles, comma-separated. Keep the strongest. */
function strongestRole(stored: string): Role | undefined {
  const held = stored.split(",").map((r) => r.trim());
  return ROLES.find((role) => held.includes(role));
}

/** Owners can do everything admins can. */
export function isAdmin(identity: Identity): boolean {
  return identity.role === "owner" || identity.role === "admin";
}

/** Packs the verified token and identity into the SDK's AuthInfo for /mcp. */
export function toAuthInfo(token: string, claims: TokenClaims, identity: Identity, resource: string): AuthInfo {
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    token,
    clientId: identity.clientId,
    scopes: scope.split(" ").filter(Boolean),
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { identity },
  };
}

/**
 * The caller's identity inside a tool, resource or prompt handler. Pass the
 * handler's second argument (its context). /mcp only reaches a handler after
 * the token is verified and the identity resolved, so a missing identity
 * means a bug in the wiring, and we fail loudly rather than serve anyone.
 */
export function getIdentity(ctx: { http?: { authInfo?: AuthInfo } }): Identity {
  const identity = ctx.http?.authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("No verified identity on this request");
  return identity;
}
