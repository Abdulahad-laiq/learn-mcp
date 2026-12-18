import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { MAX_WEBHOOKS, userState, type WebhookSubscription } from "../state";
import { getTenant } from "../tenant";
import { eventDescriptors, EVENTS_EXTENSION, isEventName, matchesArguments, parseArguments, type EventName } from "./catalog";
import { fromCursor, headPosition, readEvents, toCursor } from "./outbox";
import { announceEvents } from "./publisher";
import { checkCallbackUrl, parseSecret, realIo, subscriptionId, verifyEndpoint } from "./webhooks";

// Step 15: the server side of the MCP Events extension (io.modelcontextprotocol/events,
// Beta, https://github.com/modelcontextprotocol/ext-events). Like Tasks (src/tasks/),
// it announces itself in the server's capabilities and adds its own methods:
//
//   events/list         the two event types, with their schemas and delivery modes
//   events/poll         POLL: "anything after this cursor?" Stateless: the outbox
//                       is the history, the cursor is a position in it
//   events/subscribe    WEBHOOK: register (or refresh) an https URL, stored in
//                       the subscriber's own UserState object, with a TTL
//   events/unsubscribe  WEBHOOK: remove it early
//   events/stream       PUSH: not offered, answered with Unsupported (NOTES.md)
//
// The caller is always the verified token's user in its company (getTenant),
// so every method sees only that company's events, and every webhook
// subscription belongs to that one user in that one company.

/** The spec's error codes (ext-events schema.ts). */
const NOT_FOUND = -32023;
const UNSUPPORTED = -32026;
const RESOURCE_EXHAUSTED = -32025;
const CALLBACK_ENDPOINT_ERROR = -32027;

/** How often a poller should come back when nothing is waiting. Events here are minutes apart, not milliseconds. */
const NEXT_POLL_MS = 30_000;
/** Events per poll when the client doesn't say (and the most it may ask for). */
const DEFAULT_MAX_EVENTS = 50;
const MAX_MAX_EVENTS = 100;
/** Webhook TTLs: the default grant, the floor (refresh storms) and the ceiling (abandoned URLs). */
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MIN_TTL_MS = 5 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

const Cursor = z.string().max(100).nullable().optional();
const Subscription = {
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: Cursor,
  maxAgeMs: z.number().int().min(0).optional(),
};
const PollParams = z.looseObject({ ...Subscription, maxEvents: z.number().int().min(1).optional() });
const SubscribeParams = z.looseObject({
  ...Subscription,
  delivery: z.object({ mode: z.literal("webhook"), url: z.string().min(1).max(500), secret: z.string().min(1).max(200) }),
  ttlMs: z.number().int().min(1).nullable().optional(),
});
const UnsubscribeParams = z.looseObject({
  name: z.string().min(1).max(100),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({ url: z.string().min(1).max(500) }),
});

export function registerEvents(mcp: McpServer): void {
  const server = mcp.server;
  // No listChanged: the two event types are fixed in code.
  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  server.setRequestHandler("events/list", { params: z.looseObject({ cursor: z.string().optional() }) }, async (): Promise<Record<string, unknown>> => {
    return { resultType: "complete", events: eventDescriptors() };
  });

  // ---------------------------------------------------------------- poll
  server.setRequestHandler("events/poll", { params: PollParams }, async (params, ctx): Promise<Record<string, unknown>> => {
    const caller = getTenant(ctx);
    const name = knownEvent(params.name);
    const args = checkedArguments(name, params.arguments);
    const limit = Math.min(params.maxEvents ?? DEFAULT_MAX_EVENTS, MAX_MAX_EVENTS);

    return orFail("events/poll", () =>
      forTenant(caller, async (db) => {
        const head = await headPosition(db, caller.orgId);
        // null (or absent) means "from now": no events, just a cursor to come back with.
        if (params.cursor == null) return pollResult([], head, { truncated: false, hasMore: false });
        const after = fromCursor(params.cursor);
        // A cursor we never issued (or from a much newer stream): start from now, and say events may have been skipped.
        if (after === undefined || after > head) return pollResult([], head, { truncated: true, hasMore: false });

        const notBefore = params.maxAgeMs === undefined ? undefined : new Date(Date.now() - params.maxAgeMs);
        const read = await readEvents(db, caller.orgId, { after, limit, names: [name], notBefore });
        // Skipping old events because of maxAgeMs is a gap the client should know about.
        let truncated = false;
        if (notBefore) {
          const older = await readEvents(db, caller.orgId, { after, limit: 1, names: [name] });
          truncated = older.events.length > 0 && older.events[0]!.timestamp < notBefore.toISOString();
        }
        // The cursor moves past every event we LOOKED at, including ones the
        // filter dropped, so a filtered-out event isn't read again next time.
        const last = read.events.at(-1)?.position ?? (read.hasMore ? after : head);
        const events = read.events.filter((e) => matchesArguments(name, args, e.data)).map(({ position: _p, ...occurrence }) => occurrence);
        return pollResult(events, last, { truncated, hasMore: read.hasMore });
      }),
    );
  });

  // ---------------------------------------------------------------- push
  server.setRequestHandler("events/stream", { params: z.looseObject({}) }, async (): Promise<Record<string, unknown>> => {
    throw new ProtocolError(UNSUPPORTED, "This server doesn't offer push delivery: use events/poll, a webhook (events/subscribe), or the list_recent_events tool.", {
      feature: "delivery",
      value: "push",
    });
  });

  // ---------------------------------------------------------------- webhook
  server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params, ctx): Promise<Record<string, unknown>> => {
    const caller = getTenant(ctx);
    const name = knownEvent(params.name);
    const args = checkedArguments(name, params.arguments);
    if (!parseSecret(params.delivery.secret)) {
      throw invalid("delivery.secret must be a Standard Webhooks secret: whsec_ followed by the base64 of 24 to 64 random bytes.");
    }
    const check = await checkCallbackUrl(params.delivery.url);
    if (!check.ok) throw invalid(check.problem);
    const url = check.url.toString();

    const id = await subscriptionId({ orgId: caller.orgId, userId: caller.userId, url, name, args });
    const state = userState(caller);

    // Prove the URL wants our deliveries (once a day per user and URL), so
    // nobody can point a stranger's endpoint at this server's events.
    if (!(await state.isCallbackVerified(url))) {
      const verified = await verifyEndpoint(realIo, { url, secret: params.delivery.secret, subscriptionId: id });
      if (!verified.ok) {
        throw new ProtocolError(CALLBACK_ENDPOINT_ERROR, "The webhook URL didn't confirm it wants these deliveries (it must answer the verification POST by echoing its challenge).", {
          reason: verified.error,
        });
      }
      await state.markCallbackVerified(url);
    }

    const ttl = grantTtl(params.ttlMs);
    const saved = await state.upsertWebhook({ id, name, args, url, secret: params.delivery.secret, expiresAt: Date.now() + ttl });
    if (!saved.subscription) {
      throw new ProtocolError(RESOURCE_EXHAUSTED, `You can have at most ${MAX_WEBHOOKS} webhook subscriptions in this company. Unsubscribe one first.`, {
        limit: "webhook_subscriptions",
        max: MAX_WEBHOOKS,
      });
    }

    const subscription = saved.subscription;

    // A refresh is also a good moment to sweep up any event whose publish
    // message was lost (publisher.ts): ask for a publish of this company.
    await announceEvents(caller);

    // This server doesn't replay over webhooks. A live subscription that is
    // refreshed lost nothing (delivery never stopped), but a NEW one whose
    // cursor is behind events it will never be sent is told so (truncated),
    // and can catch up with events/poll or list_recent_events.
    const after = params.cursor == null ? undefined : fromCursor(params.cursor);
    const { head, missed } = await orFail("events/subscribe", () =>
      forTenant(caller, async (db) => ({
        head: await headPosition(db, caller.orgId),
        missed: !saved.refreshed && params.cursor != null && (after === undefined || (await readEvents(db, caller.orgId, { after, limit: 1, names: [name] })).events.length > 0),
      })),
    );
    return {
      resultType: "complete",
      id,
      refreshBefore: new Date(subscription.expiresAt).toISOString(),
      cursor: toCursor(head),
      truncated: missed,
      ...(saved.refreshed && { deliveryStatus: deliveryStatus(subscription) }),
    };
  });

  server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params, ctx): Promise<Record<string, unknown>> => {
    const caller = getTenant(ctx);
    const name = knownEvent(params.name);
    const args = checkedArguments(name, params.arguments);
    let url: string;
    try {
      url = new URL(params.delivery.url).toString();
    } catch {
      throw invalid("delivery.url is not a valid URL.");
    }
    // The same key as subscribe, so you can only ever remove your own.
    const id = await subscriptionId({ orgId: caller.orgId, userId: caller.userId, url, name, args });
    if (!(await userState(caller).removeWebhook(id))) {
      throw new ProtocolError(NOT_FOUND, "No such subscription.", { kind: "subscription" });
    }
    return { resultType: "complete" };
  });
}

// ------------------------------------------------------------------ helpers

function knownEvent(name: string): EventName {
  if (!isEventName(name)) throw new ProtocolError(NOT_FOUND, `No event type named "${name}". Call events/list.`, { kind: "event" });
  return name;
}

function checkedArguments(name: EventName, args: unknown): Record<string, string | number | boolean> {
  const parsed = parseArguments(name, args);
  if (!parsed.ok) throw invalid(`Invalid arguments for ${name}: ${parsed.problem}`);
  return parsed.args;
}

function invalid(message: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, message);
}

function pollResult(events: unknown[], position: number, flags: { truncated: boolean; hasMore: boolean }): Record<string, unknown> {
  return { resultType: "complete", events, cursor: toCursor(position), truncated: flags.truncated, hasMore: flags.hasMore, nextPollMs: NEXT_POLL_MS };
}

/** The client suggests, the server decides: default 1 hour, between 5 minutes and 1 day. "No expiry" (null) gets a day. */
function grantTtl(suggested: number | null | undefined): number {
  if (suggested === undefined) return DEFAULT_TTL_MS;
  if (suggested === null) return MAX_TTL_MS;
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, suggested));
}

/** The health of a subscription, as categories only (never an endpoint's own words). */
function deliveryStatus(sub: WebhookSubscription): Record<string, unknown> {
  return {
    active: true,
    lastDeliveryAt: sub.lastDeliveryAt === null ? null : new Date(sub.lastDeliveryAt).toISOString(),
    lastError: sub.lastError,
    ...(sub.failedSince !== null && { failedSince: new Date(sub.failedSince).toISOString() }),
  };
}

/** A database blip becomes a short, retryable error; details go to the log only. */
async function orFail<T>(method: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    console.error(`${method} failed: ${safeErrorSummary(error)}`);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The server couldn't read events just now. Try again in a moment.");
  }
}
