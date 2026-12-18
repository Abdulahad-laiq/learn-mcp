import type { WebhookErrorCategory } from "../state";

// Step 15: everything about talking to a client's webhook URL, in one file.
//
//   checkCallbackUrl   is this URL safe to POST to? (SSRF, see below)
//   parseSecret        the client's Standard Webhooks secret, checked
//   subscriptionId     the id the spec derives from (who, url, name, arguments)
//   verifyEndpoint     the challenge that proves the URL WANTS our deliveries
//   postSigned         one signed POST, with no redirects followed
//
// Why check URLs ourselves? A webhook URL is chosen by the client, so a
// careless server can be turned into a tool that sends requests to places
// the attacker can't reach, such as a cloud metadata address or a private
// network (server-side request forgery, SSRF). Cloudflare's network does
// refuse private addresses from a Worker, but the step asks us not to lean on
// that: we refuse them ourselves, at subscribe time AND again at every
// delivery, because a hostname can be pointed somewhere else later.
//
// What this does NOT do: connect to the exact IP it checked. A Worker's
// fetch() resolves the name again, so a name that flips between our check and
// the connection (DNS rebinding) is only stopped by the platform's own block.
// NOTES.md records that honestly.

/** Things the network gives us, passed in so tests can replace them without the internet. */
export interface WebhookIo {
  /** fetch(), for the POSTs. */
  fetch: typeof fetch;
  /** Resolves a hostname to its IP addresses (A and AAAA). */
  resolve: (hostname: string) => Promise<string[]>;
}

export const realIo: WebhookIo = { fetch: (input, init) => fetch(input, init), resolve: resolveWithDoh };

/** How long one POST may take before it counts as a timeout (the spec suggests about 5 s). */
const POST_TIMEOUT_MS = 5_000;

// ------------------------------------------------------------- the URL check

export type UrlCheck = { ok: true; url: URL } | { ok: false; problem: string };

/** https only, port 443, no user:password@, a public name, and every address it resolves to public. */
export async function checkCallbackUrl(raw: string, io: Pick<WebhookIo, "resolve"> = realIo): Promise<UrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, problem: "delivery.url is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, problem: "delivery.url must use https://." };
  if (url.username || url.password) return { ok: false, problem: "delivery.url must not contain a user name or password." };
  if (url.port && url.port !== "443") return { ok: false, problem: "delivery.url must use the standard https port (443)." };
  if (raw.length > 500) return { ok: false, problem: "delivery.url is too long (500 characters at most)." };

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || /\.(localhost|local|internal|intranet|lan|home\.arpa)$/.test(host) || !host.includes(".") && !host.includes(":")) {
    return { ok: false, problem: "delivery.url must name a public internet host, not a local or internal one." };
  }

  // An IP address written in the URL is checked as it is; a name is resolved.
  const literal = isIpLiteral(host);
  let addresses: string[];
  try {
    addresses = literal ? [host] : await io.resolve(host);
  } catch {
    return { ok: false, problem: `The host ${host} could not be looked up. Check the URL.` };
  }
  if (addresses.length === 0) return { ok: false, problem: `The host ${host} has no address.` };
  const blocked = addresses.find((a) => !isPublicAddress(a));
  if (blocked) return { ok: false, problem: "delivery.url points to a private, local or reserved address, which this server never calls." };
  return { ok: true, url };
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/**
 * False for every IPv4 and IPv6 range that isn't globally routable (the IANA
 * special-purpose registries, simplified): loopback, private, link-local,
 * carrier-grade NAT, documentation, multicast, unique-local and the rest.
 * Anything we can't parse counts as not public.
 */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIpv4(address);
  if (v4) return isPublicIpv4(v4);
  const v6 = parseIpv6(address);
  if (!v6) return false;
  // ::ffff:a.b.c.d (an IPv4 address written as IPv6): judge the IPv4 part.
  if (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) {
    return isPublicIpv4([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  const first = v6[0]!;
  if (v6.every((x) => x === 0)) return false; // ::
  if (v6.slice(0, 7).every((x) => x === 0) && v6[7] === 1) return false; // ::1 loopback
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link local
  if ((first & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (first === 0x2001 && v6[1] === 0x0db8) return false; // 2001:db8::/32 documentation
  if (first === 0x0064 && v6[1] === 0xff9b) return false; // 64:ff9b::/96 NAT64 (can reach IPv4 private space)
  if (first === 0x2002) return false; // 2002::/16 6to4 (embeds an IPv4 address)
  // Global unicast is 2000::/3; anything else is reserved.
  return (first & 0xe000) === 0x2000;
}

function isPublicIpv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127) return false; // "this network", private, loopback
  if (a === 100 && b! >= 64 && b! <= 127) return false; // 100.64/10 carrier-grade NAT
  if (a === 169 && b === 254) return false; // link local, including cloud metadata 169.254.169.254
  if (a === 172 && b! >= 16 && b! <= 31) return false; // 172.16/12 private
  if (a === 192 && b === 168) return false; // 192.168/16 private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // 192.0.0/24 protocol, 192.0.2/24 documentation
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a! >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function parseIpv4(address: string): number[] | undefined {
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return undefined;
  const nums = parts.map(Number);
  return nums.every((n) => n <= 255) ? nums : undefined;
}

/** Eight 16-bit groups, or undefined. Handles :: and a trailing dotted IPv4. */
function parseIpv6(address: string): number[] | undefined {
  let text = address.toLowerCase().split("%")[0]!;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = parseIpv4(tail[1]!);
    if (!v4) return undefined;
    text = text.slice(0, -tail[1]!.length) + `${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return undefined;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : undefined;
}

/** A and AAAA records through Cloudflare's DNS-over-HTTPS JSON API (Workers have no other DNS lookup). */
async function resolveWithDoh(hostname: string): Promise<string[]> {
  const lookups = ["A", "AAAA"].map(async (type) => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const body = (await response.json()) as { Answer?: { type: number; data: string }[] };
    // Type 1 is A, 28 is AAAA. CNAME steps (type 5) are skipped: the final addresses are what matter.
    return (body.Answer ?? []).filter((a) => a.type === 1 || a.type === 28).map((a) => a.data);
  });
  return (await Promise.all(lookups)).flat();
}

// ------------------------------------------------------- secrets and the id

/** whsec_ and base64 of 24 to 64 random bytes, as the spec requires. Returns the key bytes, or undefined. */
export function parseSecret(secret: string): Uint8Array | undefined {
  const match = /^whsec_([A-Za-z0-9+/]{32,86}={0,2})$/.exec(secret);
  if (!match) return undefined;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : undefined;
}

/**
 * The subscription's id: derived from its whole key, (company, user, url,
 * name, arguments), so it is the same on every refresh and different for
 * every subscriber. It routes deliveries (X-MCP-Subscription-Id); it is not a
 * password, and no method accepts it as input.
 */
export async function subscriptionId(key: { orgId: string; userId: string; url: string; name: string; args: Record<string, unknown> }): Promise<string> {
  const canonical = JSON.stringify([key.orgId, key.userId, key.url, key.name, sortKeys(key.args)]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return `sub_${[...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function sortKeys(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]));
}

/** A fresh webhook-id: random, header-safe, and NOT derived from the eventId (the spec forbids that). */
export function newWebhookId(prefix = "msg"): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

// ------------------------------------------------------------ signed POSTs

/** Standard Webhooks: base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`)), prefixed "v1,". */
export async function sign(secret: Uint8Array, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`)));
  return `v1,${btoa(String.fromCharCode(...mac))}`;
}

export type PostOutcome = { ok: true; status: number; body: string } | { ok: false; error: WebhookErrorCategory; status?: number };

/**
 * One signed POST. A new timestamp and signature on every attempt (a retry
 * keeps its webhook-id). Redirects are NOT followed: a 3xx counts as a
 * failure, so a public URL can't bounce us to a private one.
 */
export async function postSigned(
  io: Pick<WebhookIo, "fetch">,
  target: { url: string; secret: string; subscriptionId: string },
  webhookId: string,
  body: string,
): Promise<PostOutcome> {
  const key = parseSecret(target.secret);
  if (!key) return { ok: false, error: "http_4xx" };
  const timestamp = Math.floor(Date.now() / 1000);
  let response: Response;
  try {
    response = await io.fetch(target.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await sign(key, webhookId, timestamp, body),
        "x-mcp-subscription-id": target.subscriptionId,
      },
      body,
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
  } catch (error) {
    const name = (error as { name?: string }).name;
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : "connection_refused" };
  }
  // Read at most a little of the answer: we only ever need a challenge echo.
  const text = (await response.text().catch(() => "")).slice(0, 1_000);
  if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, body: text };
  return { ok: false, error: response.status >= 500 ? "http_5xx" : "http_4xx", status: response.status };
}

/**
 * Proves the URL wants deliveries before the first one (the spec's
 * anti-flooding rule): POST a signed one-time challenge, and accept only a
 * 2xx whose body echoes it. Without this, anyone could subscribe a victim's
 * URL and flood it with our events.
 */
export async function verifyEndpoint(io: Pick<WebhookIo, "fetch">, target: { url: string; secret: string; subscriptionId: string }): Promise<{ ok: true } | { ok: false; error: WebhookErrorCategory }> {
  const challenge = crypto.randomUUID();
  const outcome = await postSigned(io, target, newWebhookId("msg_verification"), JSON.stringify({ type: "verification", challenge }));
  if (!outcome.ok) return outcome;
  let echoed: unknown;
  try {
    echoed = (JSON.parse(outcome.body) as { challenge?: unknown }).challenge;
  } catch {
    echoed = undefined;
  }
  return typeof echoed === "string" && timingSafeEqual(echoed, challenge) ? { ok: true } : { ok: false, error: "challenge_failed" };
}

/** Compares in constant time, so how long it takes doesn't reveal how much matched. */
function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
