// Step 18: signs a TEST user in to a deployed server with no browser, for the
// eval run in CI, and returns a read-only access token.
//
// `npm run eval:token` needs a person at a browser, and its token lasts about
// an hour, so it can't serve a pipeline. In CI, `npm run evals` calls this
// instead: it walks the same OAuth flow Claude or ChatGPT does (register,
// sign in, pick the company, allow), posting to the same endpoints the sign-in
// pages post to, and swaps the code for a token with PKCE.
//
// Least privilege, as with eval:token:
//   - it asks only for stockroom:read, so the token can list and call
//     read-only tools and nothing else;
//   - use a dedicated test account on STAGING, never a real person's account
//     and never production (EVAL_USER_EMAIL and EVAL_USER_PASSWORD are GitHub
//     secrets; see .github/workflows/step-18.yml);
//   - the token stays inside this process: it is never printed or written.

import { createHash, randomBytes } from "node:crypto";

const AUTH_BASE_PATH = "/api/auth";
// The callback is never contacted: the code is read from the redirect URL.
const REDIRECT = "http://127.0.0.1:8976/callback";
const SCOPE = "openid stockroom:read";

const b64url = (buf: Buffer) => buf.toString("base64url");

/** A tiny cookie jar, so the session cookie from sign-in rides along. */
class Session {
  private cookies = new Map<string, string>();
  private origin: string;
  constructor(origin: string) {
    this.origin = origin;
  }

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    // Better Auth refuses a cookie-bearing POST from an unknown origin (CSRF).
    headers.set("origin", this.origin);
    const response = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      if (at > 0) this.cookies.set(pair!.slice(0, at).trim(), pair!.slice(at + 1).trim());
    }
    return response;
  }

  /** A JSON POST to Better Auth, carrying the page's signed OAuth query. */
  async post(path: string, body: Record<string, unknown>): Promise<{ url?: string; redirect?: boolean }> {
    const response = await this.fetch(`${this.origin}${AUTH_BASE_PATH}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as { url?: string; message?: string; error_description?: string };
    // Only the status and Better Auth's own message: never the request body.
    if (!response.ok) throw new Error(`${path} answered ${response.status}: ${data.message ?? data.error_description ?? "no message"}`);
    return data;
  }
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${new URL(url).pathname} answered ${response.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

/**
 * Signs `email` in to the server behind `mcpUrl` and returns an access token
 * for it (scope stockroom:read). `orgId` picks the company when the account
 * belongs to several; otherwise its first company is used.
 */
export async function headlessToken(mcpUrl: string, email: string, password: string, orgId?: string): Promise<string> {
  const origin = new URL(mcpUrl).origin;

  // 1. Where the authorization server is, and its endpoints.
  const resource = await getJson<{ authorization_servers: string[] }>(`${origin}/.well-known/oauth-protected-resource/mcp`);
  const issuerPath = new URL(resource.authorization_servers[0]!).pathname.replace(/\/$/, "");
  const as = await getJson<{ authorization_endpoint: string; token_endpoint: string; registration_endpoint: string }>(
    `${origin}/.well-known/oauth-authorization-server${issuerPath}`,
  );

  // 2. Register as a public client (PKCE, no client secret).
  const client = await getJson<{ client_id: string }>(as.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "learn-mcp CI evals",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope: SCOPE,
    }),
  });

  // 3. Start the authorization request, as a browser would.
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const authorize = new URL(as.authorization_endpoint);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope: SCOPE,
    state,
    code_challenge: b64url(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    resource: mcpUrl,
  })) authorize.searchParams.set(k, v);

  const session = new Session(origin);
  /** Follows redirects on the server until a page (or the callback) is reached. */
  const land = async (start: string): Promise<URL> => {
    let url = new URL(start, origin);
    for (let hop = 0; hop < 10; hop++) {
      if (url.href.startsWith(REDIRECT)) return url;
      const response = await session.fetch(url.href);
      // Better Auth's endpoints answer a redirect either as a 3xx with a
      // Location header or, for fetch callers, as JSON { redirect, url }.
      let next = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (!next && response.headers.get("content-type")?.includes("application/json")) {
        const data = (await response.json().catch(() => ({}))) as { redirect?: boolean; url?: string };
        if (data.redirect && data.url) next = data.url;
      }
      if (!next) return url;
      url = new URL(next, url);
    }
    throw new Error("Too many redirects during sign-in.");
  };

  // 4. Walk the pages: sign in, pick the company, allow. Each step posts to
  // the endpoint its page would, with that page's signed query.
  let page = await land(authorize.href);
  for (let step = 0; step < 8 && !page.href.startsWith(REDIRECT); step++) {
    const oauth_query = page.search.slice(1);
    let reply: { url?: string };
    switch (page.pathname) {
      case "/sign-in":
        reply = await session.post("/sign-in/email", { email, password, oauth_query });
        break;
      case "/select-company": {
        const companies = (await (await session.fetch(`${origin}${AUTH_BASE_PATH}/organization/list`)).json()) as { id: string }[];
        const organizationId = orgId ?? companies[0]?.id;
        if (!organizationId) throw new Error("The eval account belongs to no company. Create one on staging first.");
        await session.post("/organization/set-active", { organizationId, oauth_query });
        reply = await session.post("/oauth2/continue", { postLogin: true, oauth_query });
        break;
      }
      case "/consent":
        reply = await session.post("/oauth2/consent", { accept: true, oauth_query });
        break;
      default:
        throw new Error(`Sign-in stopped on an unexpected page: ${page.pathname}`);
    }
    if (!reply.url) throw new Error(`No next step after ${page.pathname}.`);
    page = await land(reply.url);
  }
  if (!page.href.startsWith(REDIRECT)) throw new Error("Sign-in did not finish.");
  if (page.searchParams.get("error")) throw new Error(`Sign-in was refused: ${page.searchParams.get("error")}`);
  if (page.searchParams.get("state") !== state) throw new Error("The sign-in reply's state doesn't match.");
  const code = page.searchParams.get("code");
  if (!code) throw new Error("The sign-in reply carried no code.");

  // 5. Swap the code for a token.
  const token = await getJson<{ access_token: string }>(as.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: mcpUrl,
    }),
  });
  return token.access_token;
}
