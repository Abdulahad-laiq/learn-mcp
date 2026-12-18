import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { AUTH_BASE_PATH, mcpResource } from "./auth/create-auth";
import { resolveTenant, toAuthInfo } from "./tenant";
import { servePage } from "./auth/pages";
import { serveBilling } from "./billing/pages";
import { handleStripeWebhook } from "./billing/webhook";
import { handleDeadLetters, handleImportBatch } from "./imports/consumer";
import { handleEventMessages } from "./events/publisher";
import { safeErrorSummary } from "./safe-error";
import { auditRefusal } from "./security/audit";
import { READ_SCOPE, STOCKROOM_SCOPES } from "./security/scope-names";
import { createServer } from "./server";
import { noUpsellFor, noUpsellOf, withListing } from "./billing/listing";

// Step 11: the per-user Durable Object class. The runtime creates its
// instances from this module's exports; cloudflare.config.ts declares it
// (exports.durableObject) with SQLite storage.
export { UserState } from "./state/user-state";
// Step 20: each company's monthly usage, named org:<orgId> (src/state/company-usage.ts).
export { CompanyUsage } from "./state/company-usage";

// Step 13: the sales report Workflow class. cloudflare.config.ts declares it
// (exports.workflow) and binds it as SALES_REPORTS.
export { SalesReportWorkflow } from "./reports/workflow";

// Created once, when the Worker starts. The handler holds no request data:
// it only remembers the factory, and calls it to build a fresh McpServer for
// every request. It serves Streamable HTTP at /mcp (the default route).
// Step 20: the factory reads the request's verified sign-in, to leave
// upgrade_plan out for the ChatGPT listing (src/billing/listing.ts).
const handler = createMcpHandler(({ authInfo }) => createServer({ noUpsell: noUpsellOf(authInfo) }));

// The URL every token must be made for (its audience).
const resource = mcpResource(env.BETTER_AUTH_URL);

/**
 * /mcp behind a token. requireMcpAuth checks the token's signature (against
 * our own keys in D1), issuer, audience (must be our /mcp) and expiry before
 * our code runs. With no token, or a bad one, it answers 401 with a
 * WWW-Authenticate header whose resource_metadata points to
 * /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT
 * find where to sign in.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    // The ONE place the tenant context is made: company from the token,
    // membership and role from the database, on every request.
    let tenant: Awaited<ReturnType<typeof resolveTenant>>;
    try {
      tenant = await resolveTenant(claims);
    } catch (error) {
      // The membership or tenants table couldn't be read (a database blip, or
      // a dedicated company whose binding is missing). Refuse the call rather
      // than guess where its data lives. Logged as a name, never a message.
      console.error("Tenant lookup failed:", safeErrorSummary(error));
      return jsonRpcError(503, "The server couldn't look up your company just now. Try again in a moment.");
    }
    if (tenant === "missing_claims") {
      // A real token from us, but without a user or company: make the client
      // sign in again rather than guess.
      return jsonRpcError(401, "This sign-in has no company attached. Disconnect and connect again.", {
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", resource)}"`,
      });
    }
    if (tenant === "not_a_member") {
      // Removed from the company since connecting: refuse on this very call.
      return jsonRpcError(
        403,
        "You are no longer a member of the company this connection is for. Ask an admin, or connect again and choose another company.",
      );
    }
    // The tenant context travels to every tool, resource and prompt handler
    // inside the SDK's authInfo; handlers read it with getTenant(ctx).
    // Step 20: and whether this sign-in is the ChatGPT listing's.
    const noUpsell = await noUpsellFor(tenant);
    return handler.fetch(request, { authInfo: withListing(toAuthInfo(claims, tenant, resource), noUpsell) });
  },
  {
    resource,
    // Step 16: every call needs stockroom:read; a token without it gets a 403
    // with an insufficient_scope challenge before our code runs. Tools that
    // write ask for more (src/security/scopes.ts).
    requiredScopes: [READ_SCOPE],
    // The scopes a 401 tells a client to ask for when it connects: who the
    // user is, a refresh token, and everything /mcp offers.
    challengeScopes: ["openid", "profile", "email", "offline_access", ...STOCKROOM_SCOPES],
  },
);

// Wrap the handler in an object with fetch(): Wrangler treats a function
// default export as a WorkerEntrypoint class, not as a fetch handler.
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    // Better Auth: its API (sign-in, OAuth authorize/token, JWKS, client
    // registration) and the discovery documents clients read after a 401:
    // /.well-known/oauth-protected-resource/mcp and
    // /.well-known/oauth-authorization-server/api/auth.
    // The endpoints a browser-based MCP client (such as the MCP Inspector)
    // calls from another origin get open CORS: none of them uses cookies, so
    // "*" lets a page read only what it could fetch anyway. The cookie-based
    // ones (sign-in, consent, companies) stay same-origin only.
    if (isPublicOAuthPath(pathname)) {
      if (request.method === "OPTIONS") return withOpenCors(new Response(null, { status: 204 }));
      return withOpenCors(await auth.handler(request));
    }
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
      return auth.handler(request);
    }

    // Our sign-in, company and consent pages.
    const page = await servePage(request, auth);
    if (page) return page;

    // Step 20: billing, outside the chat. Stripe calls the webhook (signed,
    // no user); people use the /billing pages (their own session cookie).
    if (pathname === "/stripe/webhook") return handleStripeWebhook(request);
    const billing = await serveBilling(request, auth);
    if (billing) return billing;

    if (pathname === "/mcp") {
      // A CORS preflight carries no token, so it is answered before the token
      // check (it used to get a 401). The real request that follows is still
      // checked: token first, then the MCP handler's Origin check, which
      // refuses pages on other sites (DNS-rebinding protection, a spec MUST).
      if (request.method === "OPTIONS") return withOpenCors(new Response(null, { status: 204 }));
      // Let a browser client read the 401/403 and its WWW-Authenticate header.
      const response = await protectedMcp(request);
      // Step 16: a refused request goes into the audit log too (no token
      // contents, no body). A plain 401 without any token is how every client
      // starts, so only refusals of a token that was sent are logged.
      if ((response.status === 401 || response.status === 403) && request.headers.has("authorization")) {
        auditRefusal(response.status, refusalReason(response));
      }
      return withOpenCors(response);
    }

    return new Response("Not Found", { status: 404 });
  },

  // Step 12: the queue consumer, in the same Worker as /mcp. Cloudflare calls
  // this with a batch of messages from one of the two queues this Worker
  // consumes (cloudflare.config.ts, triggers): the import queue, or its
  // dead-letter queue, where messages land after failing every retry.
  //
  // Step 15: a third queue, learn-mcp-step-20-events, carries event publishing
  // and webhook deliveries (src/events/publisher.ts).
  async queue(batch) {
    if (batch.queue.endsWith("-events")) return handleEventMessages(batch);
    if (batch.queue.endsWith("-dlq")) return handleDeadLetters(batch);
    return handleImportBatch(batch);
  },
} satisfies ExportedHandler<Env>;

/** The error code from a refusal's WWW-Authenticate header, such as invalid_token or insufficient_scope. */
function refusalReason(response: Response): string {
  const header = response.headers.get("www-authenticate") ?? "";
  return /error="([a-z_]+)"/.exec(header)?.[1] ?? (response.status === 403 ? "forbidden" : "unauthorized");
}

/** Discovery documents, signing keys, and the token and registration endpoints. */
function isPublicOAuthPath(pathname: string): boolean {
  return (
    pathname.startsWith("/.well-known/") ||
    ["/jwks", "/oauth2/token", "/oauth2/register", "/oauth2/revoke"].some((p) => pathname === `${AUTH_BASE_PATH}${p}`)
  );
}

/** Adds CORS headers that allow any origin, without credentials (no cookies). */
function withOpenCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    "Content-Type, Accept, Authorization, DPoP, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
  );
  headers.set("access-control-expose-headers", "WWW-Authenticate, mcp-session-id");
  headers.set("access-control-max-age", "86400");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** A JSON-RPC error with an HTTP status, the shape MCP clients expect from /mcp. */
function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: status === 401 ? -32001 : -32003, message } },
    { status, headers },
  );
}
