import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { safeErrorSummary } from "../safe-error";
import { getTenant, tenantKey, type TenantContext } from "../tenant";

// Step 20, after prompt 6: the ChatGPT listing setting (DISTRIBUTION.md,
// section 8). OpenAI's plugin guidelines (section 5.1) let a listed plugin
// sell only physical goods: no subscriptions, no plans shown, no links to
// checkout or upgrade flows. Claude has no such rule. So for a request from
// the ChatGPT listing's OAuth client ("no upsell"):
//
//   - the plan check and the usage limits work exactly as everywhere else;
//   - a limit error keeps the reset date but has no link, no price and no
//     tool to call;
//   - get_my_plan shows the plan and usage, with no price and no billing link;
//   - upgrade_plan isn't registered, so it isn't in tools/list at all.
//
// Which client is the listing comes from the VERIFIED token's client, never
// from tool input or clientInfo: the OAuth client whose registered redirect
// URI is on one of the origins in NO_UPSELL_REDIRECT_ORIGINS (environments.ts).
// A redirect URI is where that client's sign-in codes are delivered, so only
// the real ChatGPT can have one on chatgpt.com. Faking it would only hide the
// upgrade link from yourself.

/** How long the answer for one client is cached. A client's redirect URIs rarely change. */
const CACHE_TTL_SECONDS = 3600;

function listingOrigins(): string[] {
  try {
    const value = JSON.parse(env.NO_UPSELL_REDIRECT_ORIGINS ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** The redirect URIs Better Auth stored for a client: a JSON array or a comma-separated string. */
function parseRedirects(stored: string): string[] {
  try {
    const value = JSON.parse(stored);
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  } catch {
    // Not JSON: Better Auth's comma-separated form.
  }
  return stored.split(/[\s,]+/).filter(Boolean);
}

function originOf(uri: string): string | null {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Is this request from the ChatGPT listing? Read once per request in
 * src/index.ts, right after the tenant is resolved. With no origins set (the
 * development environment) it answers false without a lookup.
 */
export async function noUpsellFor(tenant: Pick<TenantContext, "orgId" | "clientId">): Promise<boolean> {
  const origins = listingOrigins();
  if (origins.length === 0) return false;
  // Client IDs can be URLs (CIMD), and key parts may not contain ":", so the
  // cache key holds a hash of it.
  const key = tenantKey(tenant, "listing", (await sha256(tenant.clientId)).slice(0, 32));
  try {
    const cached = await env.CACHE.get(key);
    if (cached === "1" || cached === "0") return cached === "1";
  } catch {
    // A cache that can't be read only makes this slower.
  }
  let hide: boolean;
  try {
    const row = await env.AUTH_DB.prepare('SELECT "redirectUris" AS redirects FROM "oauthClient" WHERE "clientId" = ?').bind(tenant.clientId).first<{ redirects: string }>();
    hide = row ? parseRedirects(row.redirects).some((uri) => { const origin = originOf(uri); return origin !== null && origins.includes(origin); }) : false;
  } catch (error) {
    // Unknown: hide the upsell for this one request (showing it to the
    // listing would break its rules; hiding it from Claude costs a link). Not cached.
    console.error(`Listing lookup failed: ${safeErrorSummary(error)}`);
    return true;
  }
  try {
    await env.CACHE.put(key, hide ? "1" : "0", { expirationTtl: CACHE_TTL_SECONDS });
  } catch {
    // Not cached: the next request looks it up again.
  }
  return hide;
}

/** Adds the answer to the request's authInfo, beside the tenant (src/index.ts). */
export function withListing(authInfo: AuthInfo, noUpsell: boolean): AuthInfo {
  return { ...authInfo, extra: { ...authInfo.extra, noUpsell } };
}

/** For the server factory: is this request's sign-in from the listing? */
export function noUpsellOf(authInfo: AuthInfo | undefined): boolean {
  return authInfo?.extra?.noUpsell === true;
}

/** The caller as the billing code needs it: the company, and whether to leave out the upsell. */
export interface Billed {
  orgId: string;
  noUpsell: boolean;
}

/** The billed caller inside a tool handler: pass the handler's context. */
export function billed(ctx: { http?: { authInfo?: AuthInfo } }): Billed {
  return { orgId: getTenant(ctx).orgId, noUpsell: noUpsellOf(ctx.http?.authInfo) };
}
