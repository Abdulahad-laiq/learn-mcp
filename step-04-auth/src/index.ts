import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { AUTH_BASE_PATH, mcpResource } from "./auth/create-auth";
import { resolveIdentity, toAuthInfo } from "./auth/identity";
import { servePage } from "./auth/pages";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// it only remembers the factory, and calls it to build a fresh McpServer for
// every request. It serves Streamable HTTP at /mcp (the default route).
//
// The factory hands each new server the handler's notifier, so create_note and
// delete_note can announce that the list of note:// resources changed. The
// arrow reads handler.notify only when a request arrives, after the handler
// exists. The notifier reaches only subscriptions/listen streams open on this
// same handler, in this same isolate: see NOTES.md for why that is enough here.
const handler = createMcpHandler(() => createServer(handler.notify));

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
    const identity = await resolveIdentity(claims);
    if (identity === "missing_claims") {
      // A real token from us, but without a user or company: make the client
      // sign in again rather than guess.
      return jsonRpcError(401, "This sign-in has no company attached. Disconnect and connect again.", {
        "www-authenticate": `Bearer error="invalid_token", resource_metadata="${new URL("/.well-known/oauth-protected-resource/mcp", resource)}"`,
      });
    }
    if (identity === "not_a_member") {
      // Removed from the company since connecting: refuse on this very call.
      return jsonRpcError(
        403,
        "You are no longer a member of the company this connection is for. Ask an admin, or connect again and choose another company.",
      );
    }
    const token = request.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
    // The identity travels to tool handlers inside the SDK's authInfo.
    return handler.fetch(request, { authInfo: toAuthInfo(token, claims, identity, resource) });
  },
  { resource },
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

    if (pathname === "/mcp") {
      // A CORS preflight carries no token, so it is answered before the token
      // check (it used to get a 401). The real request that follows is still
      // checked: token first, then the MCP handler's Origin check, which
      // refuses pages on other sites (DNS-rebinding protection, a spec MUST).
      if (request.method === "OPTIONS") return withOpenCors(new Response(null, { status: 204 }));
      // Let a browser client read the 401/403 and its WWW-Authenticate header.
      return withOpenCors(await protectedMcp(request));
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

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
