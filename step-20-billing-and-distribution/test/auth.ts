import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { withOwnerDb } from "./owner-db";

// Signs a test user in the way Claude or ChatGPT would, through the real OAuth
// flow on this Worker: sign up, register a client, authorize with PKCE,
// consent, and trade the code for an access token. No shortcuts, so the
// tests exercise the same code a real client does.

const BASE = "http://localhost";
const REDIRECT_URI = "http://localhost:9999/callback";

/** Headers Better Auth needs on a browser-style POST (it checks the Origin). */
function jsonPost(body: unknown, cookie?: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE,
      // Each test user signs up from their own address, as real people do, so
      // Better Auth's per-IP rate limit doesn't treat the test run as an attack.
      "cf-connecting-ip": testIp,
      ...(cookie && { cookie }),
    },
    body: JSON.stringify(body),
    redirect: "manual",
  };
}

function cookieFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

/**
 * Step 16: the scopes a real client asks for (every scope the server lists in
 * its 401 and its protected-resource metadata). Pass fewer to test the scope checks.
 */
export const ALL_SCOPES = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";

export interface TestUser {
  token: string;
  userId: string;
  cookie: string;
}

/** Creates a new user (with their personal company) and returns an access token for /mcp. */
let testIp = "198.51.100.1";

/**
 * Step 20: the plan a test user's new company starts on. Business by default,
 * so tests about other things (reports, imports, many calls) never meet a
 * plan limit or a large-share confirmation; the billing tests ask for "free",
 * which is what a real new company gets.
 */
export type TestPlan = "free" | "team" | "business";

/** Step 20: the redirect origin vitest.config.ts lists as the ChatGPT listing's (NO_UPSELL_REDIRECT_ORIGINS). */
export const LISTING_REDIRECT_URI = "http://localhost:9998/callback";

export async function signUpAndConnect(
  name: string,
  scope: string = ALL_SCOPES,
  plan: TestPlan = "business",
  redirectUri: string = REDIRECT_URI,
): Promise<TestUser> {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  testIp = `198.51.${bytes[0]}.${bytes[1]}`;
  const email = `${name.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomUUID()}@example.com`;
  const signUp = await exports.default.fetch(
    `${BASE}/api/auth/sign-up/email`,
    jsonPost({ name, email, password: "correct-horse-battery-staple" }),
  );
  expect(signUp.status).toBe(200);
  const cookie = cookieFrom(signUp);
  const userId = ((await signUp.json()) as { user: { id: string } }).user.id;

  // A public client, the way a desktop app registers through the DCR fallback.
  const register = await exports.default.fetch(
    `${BASE}/api/auth/oauth2/register`,
    jsonPost({
      client_name: "vitest",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  expect(register.status).toBe(201); // RFC 7591: 201 Created
  const clientId = ((await register.json()) as { client_id: string }).client_id;

  const { verifier, challenge } = await pkce();
  const authorizeUrl = new URL(`${BASE}/api/auth/oauth2/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  }).toString();
  const authorize = await exports.default.fetch(authorizeUrl.toString(), {
    headers: { cookie },
    redirect: "manual",
  });
  // One company, so no picker: straight to our consent page.
  const consentPage = new URL(authorize.headers.get("location") ?? "", BASE);
  expect(consentPage.pathname).toBe("/consent");

  const consent = await exports.default.fetch(
    `${BASE}/api/auth/oauth2/consent`,
    jsonPost({ accept: true, oauth_query: consentPage.search.slice(1) }, cookie),
  );
  expect(consent.status).toBe(200);
  const callback = new URL(((await consent.json()) as { url: string }).url);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenResponse = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const token = ((await tokenResponse.json()) as { access_token: string }).access_token;
  if (plan !== "free") await putOnPlan(orgIdOfToken(token), plan);
  return { token, userId, cookie };
}

/** Step 20: puts a test company on a paid plan, as if Stripe's webhook had (no Stripe IDs). */
export async function putOnPlan(orgId: string, plan: Exclude<TestPlan, "free">): Promise<void> {
  await withOwnerDb((db) =>
    db.query(
      `INSERT INTO company_plans (org_id, plan_id, status, last_event_at) VALUES ($1, $2, 'active', now())
       ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active'`,
      [orgId, plan],
    ),
  );
}

/** The company a token speaks for (its org_id claim). */
function orgIdOfToken(token: string): string {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return (JSON.parse(atob(payload)) as { org_id: string }).org_id;
}

/**
 * Connects an EXISTING user again, choosing `orgId` on the company picker,
 * the way someone in two companies connects for the second one. Returns a
 * token that speaks for that company. (step 07)
 */
export async function connectTo(user: TestUser, orgId: string, scope: string = ALL_SCOPES): Promise<string> {
  const register = await exports.default.fetch(
    `${BASE}/api/auth/oauth2/register`,
    jsonPost({
      client_name: "vitest",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  expect(register.status).toBe(201);
  const clientId = ((await register.json()) as { client_id: string }).client_id;

  const { verifier, challenge } = await pkce();
  const authorizeUrl = new URL(`${BASE}/api/auth/oauth2/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  }).toString();
  const authorize = await exports.default.fetch(authorizeUrl.toString(), { headers: { cookie: user.cookie }, redirect: "manual" });
  // Two companies now, so Better Auth sends the user to our picker first.
  const picker = new URL(authorize.headers.get("location") ?? "", BASE);
  expect(picker.pathname).toBe("/select-company");
  const oauthQuery = picker.search.slice(1);

  const setActive = await exports.default.fetch(`${BASE}/api/auth/organization/set-active`, jsonPost({ organizationId: orgId, oauth_query: oauthQuery }, user.cookie));
  expect(setActive.status).toBe(200);
  // set-active may refresh the session cookie; keep whichever is newest.
  const cookie = cookieFrom(setActive) || user.cookie;
  const next = await exports.default.fetch(`${BASE}/api/auth/oauth2/continue`, jsonPost({ postLogin: true, oauth_query: oauthQuery }, cookie));
  expect(next.status).toBe(200);
  const consentPage = new URL(((await next.json()) as { url: string }).url, BASE);
  expect(consentPage.pathname).toBe("/consent");

  const consent = await exports.default.fetch(`${BASE}/api/auth/oauth2/consent`, jsonPost({ accept: true, oauth_query: consentPage.search.slice(1) }, cookie));
  expect(consent.status).toBe(200);
  const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code");
  const tokenResponse = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  expect(tokenResponse.status).toBe(200);
  return ((await tokenResponse.json()) as { access_token: string }).access_token;
}

/** A browser-style JSON POST with a session cookie, for Better Auth's cookie endpoints. */
export function cookiePost(body: unknown, cookie: string): RequestInit {
  return jsonPost(body, cookie);
}
