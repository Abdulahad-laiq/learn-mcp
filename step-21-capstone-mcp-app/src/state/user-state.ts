import { DurableObject } from "cloudflare:workers";

// Per-user state in a Durable Object (step 11), kept in Stockroom Inventory
// for security only: the per-user rate limits and one-time confirmations
// (step 16). Step 20's draft orders and step 15's webhook subscriptions were
// sales features and were removed with the sales code in step 21.
//
// The /mcp handler stays stateless: every request builds a fresh McpServer and
// keeps nothing in the Worker's memory (book lesson 17.4). Each signed-in
// user, in each company, gets ONE UserState object, named
// org:<orgId>:user:<userId> by the tenant helper (src/state/index.ts). The
// object runs one call at a time, so two calls can never both read an old
// count. Its methods use the synchronous key-value API (ctx.storage.kv) and
// never await between reading and writing, so each one is one atomic step.
//
// Business records never live here: they are in Neon.

/** At most this many write-tool calls per user in any WINDOW_MS. */
export const WRITE_LIMIT = 20;
/** The sliding window for WRITE_LIMIT: one minute. */
export const WINDOW_MS = 60_000;
/** Step 16: calls per minute to the tools that spend Workers AI (search by meaning). */
export const AI_LIMIT = 30;

export type WriteSlot = { ok: true; remaining: number } | { ok: false; retryAfterMs: number };

// The keys this object stores. One object per user, so they need no prefix.
const WRITES = "write-calls";
const AI_CALLS = "ai-calls";
const USED_CONFIRMATIONS = "used-confirmations";

export class UserState extends DurableObject<Env> {
  /**
   * Takes one write slot, or says how long until one is free. A sliding
   * window: the times of this user's write calls in the last minute are kept,
   * and a call is allowed only if fewer than WRITE_LIMIT are in it.
   */
  takeWriteSlot(): WriteSlot {
    return this.takeSlot(WRITES, WRITE_LIMIT);
  }

  /**
   * The same sliding window for the tools that call Workers AI. These cost
   * money on every call, so a runaway loop (or a prompt injection that says
   * "search again") is capped at AI_LIMIT a minute per user.
   */
  takeAiSlot(): WriteSlot {
    return this.takeSlot(AI_CALLS, AI_LIMIT);
  }

  /**
   * Marks a confirmation (by its nonce) as used, and says whether it was
   * fresh. A sealed confirmation is valid for a few minutes; this makes it
   * valid ONCE, so a saved copy can't run the same destructive call again.
   * The nonce is kept until the confirmation would have expired anyway.
   */
  useConfirmation(nonce: string, keepUntil: number): boolean {
    const now = Date.now();
    const used = Object.fromEntries(
      Object.entries(this.ctx.storage.kv.get<Record<string, number>>(USED_CONFIRMATIONS) ?? {}).filter(([, until]) => until > now),
    );
    if (used[nonce] !== undefined) {
      this.ctx.storage.kv.put(USED_CONFIRMATIONS, used);
      return false;
    }
    used[nonce] = keepUntil;
    this.ctx.storage.kv.put(USED_CONFIRMATIONS, used);
    return true;
  }

  private takeSlot(key: string, limit: number): WriteSlot {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(key) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= limit) {
      // The oldest call in the window leaves it first; then a slot is free.
      this.ctx.storage.kv.put(key, recent);
      return { ok: false, retryAfterMs: recent[0]! + WINDOW_MS - now };
    }
    recent.push(now);
    this.ctx.storage.kv.put(key, recent);
    return { ok: true, remaining: limit - recent.length };
  }
}
