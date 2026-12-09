import type { cimd } from "@better-auth/cimd";

// The fetch signature cimd() expects, taken from its options.
type ClientMetadataResourceFetch = Parameters<typeof cimd>[0]["fetchClientMetadataResource"];

// How long we wait for a client's metadata document before giving up.
const TIMEOUT_MS = 5_000;

/**
 * Fetches a Client ID Metadata Document (or the client's jwks_uri) for the
 * cimd() plugin.
 *
 * Better Auth's ready-made fetcher (@better-auth/cimd/node) uses Node's DNS
 * and sockets, which Workers don't have. On Workers, outbound fetch goes
 * through Cloudflare's network, which can't reach a private network behind
 * this Worker, and cimd() itself rejects client IDs on loopback, private and
 * other non-public hosts before it calls us.
 *
 * What we must still guarantee ourselves:
 * - Never follow a redirect. `redirect: "manual"` hands any 301, 302, 303,
 *   307 or 308 back to cimd(), which refuses it, so a client can't bounce us
 *   to another address. A 304 Not Modified is not a redirect and passes
 *   through, because cimd() revalidates cached documents with If-None-Match.
 * - Don't hang: give up after a few seconds.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = (input, init) => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, redirect: "manual", signal });
};
