# Step 04: Auth notes

**Live MCP URL:** https://learn-mcp-step-04.nafees-banquet123.workers.dev/mcp

The step 03 notes server (Worker `learn-mcp-step-04`, KV namespace `learn-mcp-step-04-notes` bound as `NOTES`), now protected by OAuth. Better Auth runs inside the same Worker as the sign-in server, with its data in the D1 database `learn-mcp-step-04-auth` (bound as `AUTH_DB`, auth data only).

## How sign-in works

1. A client (Claude or ChatGPT) calls `/mcp` without a token and gets **401** with a `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource/mcp`.
2. That document names the sign-in server, `/api/auth`, whose metadata is at `/.well-known/oauth-authorization-server/api/auth`.
3. The client identifies itself with a **Client ID Metadata Document** (a URL it hosts, such as ChatGPT's `https://chatgpt.com/oauth/client.json`), which our server fetches. Dynamic Client Registration is kept only as the fallback the spec still allows.
4. The user signs in with email and password, then picks which company to connect on the consent page.
5. The access token carries the user and the chosen company. On every `/mcp` request the server checks the token, then looks up the user's **current** role in the membership table, so a removal or demotion takes effect on the next call.

## Design choices

- **Sign-in:** email and password only, on two small plain-HTML pages (sign-in and consent) served by the Worker. No React until step 9.
- **Companies and roles:** Better Auth's organization plugin. Every user gets a personal company on first sign-in. The creator is `owner`, and the tools treat `owner` like `admin`.
- **Per-user notes:** every KV key starts with `org:<orgId>:user:<userId>:note:`, and `list_notes` lists only that prefix. No tool takes a company or user ID as input.
- **Admin-only tool:** `list_company_members` returns a clear 403-style error to members.

## Security review fixes

- Rate limiting turned on for sign-in, so repeated password guesses are slowed down.
- The visitor's IP comes from `CF-Connecting-IP`, which Cloudflare sets and a client can't fake.
- Consent page hardened.
- CORS headers on the `/mcp` preflight and the OAuth endpoints, so browser-based clients can connect.
- Our own Workers fetcher for Client ID Metadata Documents refuses redirects (301, 302, 303, 307, 308) but allows 304 Not Modified, with a test for each case.

## Single sign-on (optional prompt 9)

Skipped: SSO is optional for this step.

## Practice questions

I answered all ten practice questions and checked my answers against the key.

## Reflection

- **What I learned:** how an MCP server becomes an OAuth-protected resource: the 401 with discovery info, Client ID Metadata Documents, and why the company must come from the verified token and the role from the database on every request, never from a tool argument.
- **What was hard and how I got past it:** getting Better Auth to run on Workers, especially the "ZodLazy is not a constructor" error from two copies of Zod, and running the tools on Windows. I fixed the first with a `zod/v4` alias in the wrangler config and the second by running the commands in WSL.
- **What I will learn next on my own:** single sign-on with the `@better-auth/sso` plugin, which I skipped here, and how row-level security in Postgres enforces the same per-company rules in step 6.
