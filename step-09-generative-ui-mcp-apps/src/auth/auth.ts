import { env } from "cloudflare:workers";
import { createAuth } from "./create-auth";

// One Better Auth instance per Worker copy, created when the Worker starts.
// It holds configuration only: users, sessions, clients and keys all live in
// D1 (AUTH_DB), and nothing about a request is kept here between requests.
//
// It must be created here, at module level, and not lazily inside the first
// request: Better Auth keeps a promise of its setup, and Workers refuse to let
// a promise made during one request settle in a later one.
//
// At startup Better Auth logs "could not seed `resources` at startup; retrying
// on first resource access". That is expected: Workers forbid database calls
// outside a request, so it records the /mcp resource on the first request.
export const auth = createAuth({
  database: env.AUTH_DB,
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
});
