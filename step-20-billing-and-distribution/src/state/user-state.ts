import { DurableObject } from "cloudflare:workers";

// Step 11: per-user state in a Durable Object.
//
// The /mcp handler stays stateless: every request builds a fresh McpServer and
// keeps nothing in the Worker's memory (book lesson 17.4). Some state still has
// to live somewhere between calls, and it can't be a minute stale like KV:
//   - the draft order a rep builds over several messages, and
//   - how many write tools they called in the last minute.
// So each signed-in user, in each company, gets ONE UserState object, named
// org:<orgId>:user:<userId> by the tenant helper (src/state/index.ts). Every
// request for that name, from any copy of the Worker anywhere, reaches the
// same object, and the object runs one call at a time, so two calls can never
// both read an old count or an old draft.
//
// Storage is the object's own SQLite database, used here through its
// synchronous key-value API (ctx.storage.kv). Synchronous matters: a method
// below never awaits between reading and writing, so nothing else can run in
// the middle of it. Each method is one atomic step.
//
// Business records never live here. The order itself goes to Neon (create_order);
// this object only holds the draft until it is submitted.

/** At most this many write-tool calls per user in any WINDOW_MS. */
export const WRITE_LIMIT = 20;
/** The sliding window for WRITE_LIMIT: one minute. */
export const WINDOW_MS = 60_000;
/** A draft nobody has touched for this long is cleared by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** An order has at most this many lines (create_order's own limit). */
export const MAX_DRAFT_LINES = 50;
/** A submit that hasn't finished after this long is treated as abandoned. */
const SUBMIT_LOCK_MS = 2 * 60 * 1000;

export interface DraftLine {
  /** The product's name as the catalog spells it (checked against Neon when added). */
  product: string;
  quantity: number;
}

export interface Draft {
  customer: string | null;
  lines: DraftLine[];
  /** When the draft last changed (ms since 1970). The alarm counts 24 hours from here. */
  updatedAt: number;
}

/** What view_draft and the other tools see. */
export interface DraftView extends Draft {
  /** True while a submit_draft call is saving this draft to Neon. */
  submitting: boolean;
  /** The order the last successful submit_draft created, so a retry can say "already done". */
  lastSubmitted: { orderNo: string; at: number } | null;
}

interface SubmitLock {
  token: string;
  startedAt: number;
}

/** A change to the draft: set the customer and/or set some lines' quantities (0 removes a line). */
export interface DraftChange {
  customer?: string | undefined;
  lines: DraftLine[];
}

export type DraftUpdate = { ok: true; draft: DraftView } | { ok: false; reason: "submitting" | "too_many_lines" };
export type SubmitStart =
  | { ok: true; token: string; draft: Draft }
  | { ok: false; reason: "empty" | "no_customer" | "submitting"; lastSubmitted: DraftView["lastSubmitted"] };
export type WriteSlot = { ok: true; remaining: number } | { ok: false; retryAfterMs: number };

// The keys this object stores. One object per user, so they need no prefix.
const DRAFT = "draft";
const LOCK = "submit-lock";
const LAST = "last-submitted";
const WRITES = "write-calls";
const WEBHOOKS = "event-webhooks";
const VERIFIED = "verified-callback-urls";
const AI_CALLS = "ai-calls";
const USED_CONFIRMATIONS = "used-confirmations";

/** Step 16: calls per minute to the tools that spend Workers AI (search by meaning). */
export const AI_LIMIT = 30;

// ------------------------------------------------------- step 15: webhooks

/**
 * One webhook subscription (Events extension, events/subscribe). It lives in
 * the subscriber's own object, so it is theirs alone: no other user, and no
 * other company, can list, change or remove it. Its key is (this user in this
 * company, url, event name, arguments), and id is derived from that key.
 */
export interface WebhookSubscription {
  id: string;
  name: string;
  /** The subscription arguments, as checked against the event's inputSchema (plain values only). */
  args: WebhookArgs;
  url: string;
  /** The Standard Webhooks secret the client gave us (whsec_...). Deliveries are signed with it. */
  secret: string;
  createdAt: number;
  /** ms since 1970. Past this, nothing is delivered and the next write drops it. */
  expiresAt: number;
  lastDeliveryAt: number | null;
  lastError: WebhookErrorCategory | null;
  failedSince: number | null;
}

/** Subscription arguments are filters such as { min_total: 50000 }: plain values, so they can be stored and compared. */
export type WebhookArgs = Record<string, string | number | boolean>;

/** The failure categories the spec allows in deliveryStatus (never a raw response). */
export type WebhookErrorCategory = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

/** How long a successful endpoint check counts for (per user and URL). */
const VERIFIED_FOR_MS = 24 * 60 * 60 * 1000;
/** At most this many webhook subscriptions per user per company. */
export const MAX_WEBHOOKS = 10;

export class UserState extends DurableObject<Env> {
  // ---------------------------------------------------------------- rate limit

  /**
   * Takes one write slot, or says how long until one is free. A sliding
   * window: the times of this user's write calls in the last minute are kept,
   * and a call is allowed only if fewer than WRITE_LIMIT are in it. Because
   * this method never awaits, 30 truly simultaneous calls still queue up here
   * one at a time, and exactly WRITE_LIMIT of them get a slot.
   */
  takeWriteSlot(): WriteSlot {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // The oldest call in the window leaves it first; then a slot is free.
      this.ctx.storage.kv.put(WRITES, recent);
      return { ok: false, retryAfterMs: recent[0]! + WINDOW_MS - now };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES, recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  /**
   * Step 16: the same sliding window for the read tools that call Workers AI
   * (search_sales_policy, find_products). Reads were never limited, but these
   * cost money on every call, so a runaway loop (or a prompt injection that
   * says "search again") is capped at AI_LIMIT a minute per user.
   */
  takeAiSlot(): WriteSlot {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(AI_CALLS) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= AI_LIMIT) {
      this.ctx.storage.kv.put(AI_CALLS, recent);
      return { ok: false, retryAfterMs: recent[0]! + WINDOW_MS - now };
    }
    recent.push(now);
    this.ctx.storage.kv.put(AI_CALLS, recent);
    return { ok: true, remaining: AI_LIMIT - recent.length };
  }

  // -------------------------------------------------------- step 16: confirmations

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

  // --------------------------------------------------------------------- draft

  /** The draft as it is now (an empty one if there is none). */
  viewDraft(): DraftView {
    return this.view(this.ctx.storage.kv.get<Draft>(DRAFT) ?? null);
  }

  /**
   * Sets the customer and/or the quantity of some lines. A quantity replaces
   * the line's earlier quantity, so sending the same change twice gives the
   * same draft; 0 removes the line. Refused while the draft is being submitted,
   * so a line can't slip in after the order was priced and be lost.
   */
  async updateDraft(change: DraftChange): Promise<DraftUpdate> {
    if (this.lockHeld()) return { ok: false, reason: "submitting" };
    const now = Date.now();
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT) ?? { customer: null, lines: [], updatedAt: now };
    const lines = new Map(draft.lines.map((l) => [l.product.toLowerCase(), l]));
    for (const line of change.lines) {
      if (line.quantity === 0) lines.delete(line.product.toLowerCase());
      else lines.set(line.product.toLowerCase(), { product: line.product, quantity: line.quantity });
    }
    if (lines.size > MAX_DRAFT_LINES) return { ok: false, reason: "too_many_lines" };
    const next: Draft = { customer: change.customer ?? draft.customer, lines: [...lines.values()], updatedAt: now };
    this.ctx.storage.kv.put(DRAFT, next);
    await this.scheduleCleanup(now);
    return { ok: true, draft: this.view(next) };
  }

  /** Throws the draft away. Returns how many lines it had (0 if there was none). */
  clearDraft(): { ok: true; clearedLines: number } | { ok: false; reason: "submitting" } {
    if (this.lockHeld()) return { ok: false, reason: "submitting" };
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT);
    this.ctx.storage.kv.delete(DRAFT);
    return { ok: true, clearedLines: draft?.lines.length ?? 0 };
  }

  /**
   * Step 1 of submit_draft: checks the draft can become an order and locks
   * it, so a second submit_draft (a double-click, a retry the client sent
   * twice) is refused instead of creating a second order. The caller then
   * writes the order to Neon and calls finishSubmit or abortSubmit.
   */
  beginSubmit(): SubmitStart {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT);
    const lastSubmitted = this.ctx.storage.kv.get<DraftView["lastSubmitted"]>(LAST) ?? null;
    if (this.lockHeld()) return { ok: false, reason: "submitting", lastSubmitted };
    if (!draft || draft.lines.length === 0) return { ok: false, reason: "empty", lastSubmitted };
    if (!draft.customer) return { ok: false, reason: "no_customer", lastSubmitted };
    const token = crypto.randomUUID();
    this.ctx.storage.kv.put<SubmitLock>(LOCK, { token, startedAt: Date.now() });
    return { ok: true, token, draft };
  }

  /** Step 2a: the order is saved in Neon, so now (and only now) the draft is cleared. */
  finishSubmit(token: string, orderNo: string): void {
    if (this.ctx.storage.kv.get<SubmitLock>(LOCK)?.token !== token) return;
    this.ctx.storage.kv.delete(DRAFT);
    this.ctx.storage.kv.delete(LOCK);
    this.ctx.storage.kv.put(LAST, { orderNo, at: Date.now() });
  }

  /** Step 2b: the order was not saved; unlock the draft, unchanged, so it can be fixed. */
  abortSubmit(token: string): void {
    if (this.ctx.storage.kv.get<SubmitLock>(LOCK)?.token === token) this.ctx.storage.kv.delete(LOCK);
  }

  // ------------------------------------------------------- step 15: webhooks

  /** The live (unexpired) webhook subscriptions. */
  listWebhooks(): WebhookSubscription[] {
    const now = Date.now();
    return (this.ctx.storage.kv.get<WebhookSubscription[]>(WEBHOOKS) ?? []).filter((s) => s.expiresAt > now);
  }

  /** One live subscription by its derived id. */
  getWebhook(id: string): WebhookSubscription | undefined {
    return this.listWebhooks().find((s) => s.id === id);
  }

  /**
   * Creates a subscription, or refreshes the one with the same id: the TTL is
   * granted again and the secret replaced (the spec's idempotent upsert).
   * Delivery health is kept across refreshes so the client can see it.
   */
  upsertWebhook(sub: Omit<WebhookSubscription, "lastDeliveryAt" | "lastError" | "failedSince" | "createdAt">): { subscription: WebhookSubscription | null; refreshed: boolean } {
    const live = this.listWebhooks();
    const existing = live.find((s) => s.id === sub.id);
    // null: this user already has MAX_WEBHOOKS other subscriptions here.
    if (!existing && live.length >= MAX_WEBHOOKS) return { subscription: null, refreshed: false };
    const next: WebhookSubscription = existing
      ? { ...existing, secret: sub.secret, expiresAt: sub.expiresAt }
      : { ...sub, createdAt: Date.now(), lastDeliveryAt: null, lastError: null, failedSince: null };
    this.ctx.storage.kv.put(WEBHOOKS, [...live.filter((s) => s.id !== sub.id), next]);
    return { subscription: next, refreshed: existing !== undefined };
  }

  /** Removes one subscription. True if there was one. */
  removeWebhook(id: string): boolean {
    const live = this.listWebhooks();
    const rest = live.filter((s) => s.id !== id);
    this.ctx.storage.kv.put(WEBHOOKS, rest);
    return rest.length !== live.length;
  }

  /** Removes them all (the user left the company). Returns what was removed, so each can be told. */
  clearWebhooks(): WebhookSubscription[] {
    const live = this.listWebhooks();
    this.ctx.storage.kv.delete(WEBHOOKS);
    this.ctx.storage.kv.delete(VERIFIED);
    return live;
  }

  /** Records how a delivery went, for deliveryStatus on the next refresh. */
  recordDelivery(id: string, outcome: { ok: true } | { ok: false; error: WebhookErrorCategory }): void {
    const now = Date.now();
    const live = this.listWebhooks();
    this.ctx.storage.kv.put(
      WEBHOOKS,
      live.map((s) =>
        s.id !== id
          ? s
          : outcome.ok
            ? { ...s, lastDeliveryAt: now, lastError: null, failedSince: null }
            : { ...s, lastError: outcome.error, failedSince: s.failedSince ?? now },
      ),
    );
  }

  /** Has this user proved (by echoing a challenge) that this URL wants deliveries, recently? */
  isCallbackVerified(url: string): boolean {
    const verified = this.ctx.storage.kv.get<Record<string, number>>(VERIFIED) ?? {};
    return (verified[url] ?? 0) > Date.now();
  }

  markCallbackVerified(url: string): void {
    const now = Date.now();
    const verified = Object.fromEntries(Object.entries(this.ctx.storage.kv.get<Record<string, number>>(VERIFIED) ?? {}).filter(([, until]) => until > now));
    verified[url] = now + VERIFIED_FOR_MS;
    this.ctx.storage.kv.put(VERIFIED, verified);
  }

  // --------------------------------------------------------------------- alarm

  /**
   * Runs when the alarm set by scheduleCleanup goes off, even if no request
   * has reached this object for a day. If the draft really is 24 hours old it
   * is cleared; if it was changed since, the alarm is set again from its new
   * time. Once the draft is gone and the rate-limit window is old, the object
   * has nothing to do: it is evicted from memory, and costs nothing until the
   * user's next call wakes it.
   */
  async alarm(): Promise<void> {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT);
    if (!draft) return;
    if (Date.now() - draft.updatedAt >= DRAFT_TTL_MS) {
      this.ctx.storage.kv.delete(DRAFT);
      this.ctx.storage.kv.delete(LOCK);
    } else {
      await this.scheduleCleanup(draft.updatedAt);
    }
  }

  // ------------------------------------------------------------------- helpers

  /** One alarm per object: 24 hours after the draft's last change. */
  private async scheduleCleanup(updatedAt: number): Promise<void> {
    await this.ctx.storage.setAlarm(updatedAt + DRAFT_TTL_MS);
  }

  /** Is a submit in progress? A lock older than SUBMIT_LOCK_MS was abandoned (the Worker stopped mid-call). */
  private lockHeld(): boolean {
    const lock = this.ctx.storage.kv.get<SubmitLock>(LOCK);
    return lock !== undefined && Date.now() - lock.startedAt < SUBMIT_LOCK_MS;
  }

  private view(draft: Draft | null): DraftView {
    return {
      customer: draft?.customer ?? null,
      lines: draft?.lines ?? [],
      updatedAt: draft?.updatedAt ?? 0,
      submitting: this.lockHeld(),
      lastSubmitted: this.ctx.storage.kv.get<DraftView["lastSubmitted"]>(LAST) ?? null,
    };
  }
}
