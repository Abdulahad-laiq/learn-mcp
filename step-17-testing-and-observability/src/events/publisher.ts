import { env } from "cloudflare:workers";
import { companyMemberIds } from "../auth/members";
import { forTenant } from "../db";
import { safeErrorSummary } from "../safe-error";
import { auditService, SERVICE_ACTORS } from "../security/audit";
import { userState } from "../state";
import { recheckEnvelope, tenantEnvelope, type TenantContext, type TenantEnvelope } from "../tenant";
import { isEventName, matchesArguments } from "./catalog";
import { DeliverMessage, EventsMessage, MESSAGE_VERSION, type PublishMessage } from "./messages";
import { eventById, markPublished, toCursor, unpublishedEvents } from "./outbox";
import { newWebhookId, checkCallbackUrl, postSigned, realIo, type WebhookIo } from "./webhooks";
import { withSpan } from "../observability/trace";

// Step 15: getting events from the outbox to webhook subscribers, in the
// background, through the learn-mcp-step-17-events queue.
//
//   create_order commits (order + outbox rows)
//        -> announceEvents()            one "publish" message, after COMMIT
//   queue -> handlePublish()            reads the company's unpublished events,
//                                       finds its subscribers, queues one
//                                       "deliver" message per event per subscriber
//   queue -> handleDeliver()            re-checks the subscriber, POSTs, retries
//
// create_order never waits for any webhook: it only puts one small message on
// a queue. And nothing is lost if that send fails: the events are already in
// the outbox, and the next publish for the company (the next order, or the
// next webhook refresh) sweeps them up, oldest first.
//
// Polling (events/poll) and list_recent_events don't use any of this: they
// read the outbox directly, so they work even when the queue is down.

/** At most this many events per publish message; more are left for the next one. */
const PUBLISH_CHUNK = 100;
/** Queues takes at most 100 messages per sendBatch call. */
const SEND_CHUNK = 100;
/** A delivery that fails this many times is given up (the spec says bounded retries). */
export const MAX_DELIVERY_ATTEMPTS = 5;

/** Log lines: the company first, never payload data (names, totals). */
function log(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/**
 * Asks the queue to publish the company's new events. Called after COMMIT.
 * Never throws: an event that isn't announced now is still in the outbox and
 * goes out with the company's next publish.
 */
export async function announceEvents(caller: Pick<TenantContext, "orgId" | "userId" | "requestId">): Promise<void> {
  const message: PublishMessage = { kind: "events-publish", version: MESSAGE_VERSION, tenant: { ...tenantEnvelope(caller) } };
  try {
    await withSpan("queue.send", { queue: "events", kind: "events-publish", org_id: caller.orgId, request_id: caller.requestId, messages: 1 }, () =>
      env.EVENTS.send(message, { contentType: "json" }),
    );
  } catch (error) {
    log("events_announce_failed", { org_id: caller.orgId, request_id: caller.requestId, error: safeErrorSummary(error) });
  }
}

/** The queue() handler for the events queue. */
export async function handleEventMessages(batch: MessageBatch<unknown>, io: WebhookIo = realIo): Promise<void> {
  for (const message of batch.messages) {
    const parsed = EventsMessage.safeParse(message.body);
    if (!parsed.success) {
      // No retry can make it valid, and without an envelope we don't know whose it is.
      log("events_message_malformed", { message_id: message.id });
      message.ack();
      continue;
    }
    const body = parsed.data;
    try {
      if (body.kind === "events-publish") {
        // Step 17: linked to the tool call by request_id (see src/observability/trace.ts).
        await withSpan("queue.consume", { queue: "events", kind: body.kind, org_id: body.tenant.orgId, request_id: body.tenant.requestId, attempt: message.attempts }, () =>
          handlePublish(body),
        );
        message.ack();
      } else {
        const outcome = await handleDeliver(body, message.attempts, io);
        if (outcome === "retry") message.retry({ delaySeconds: Math.min(300, 15 * 2 ** (message.attempts - 1)) });
        else message.ack();
      }
    } catch (error) {
      // Neon, D1 or the Durable Object was briefly unreachable: try again later.
      log("events_message_retry", { org_id: body.tenant.orgId, request_id: body.tenant.requestId, kind: body.kind, attempt: message.attempts, error: safeErrorSummary(error) });
      message.retry({ delaySeconds: Math.min(300, 10 * 2 ** (message.attempts - 1)) });
    }
  }
}

// ------------------------------------------------------------------ publish

/**
 * Fans a company's unpublished events out to its webhook subscribers.
 *
 * Who receives them: only users who are members of THIS company right now
 * (companyMemberIds), and only their subscriptions, which live in their own
 * UserState object named org:<orgId>:user:<userId>. An event of company A can
 * therefore only ever reach a subscription stored under company A.
 *
 * It sends the deliver messages first and marks the events published after.
 * If it stops in between, the retry sends them again: at-least-once, which is
 * why every delivery carries the same eventId for the receiver to de-duplicate.
 */
export async function handlePublish(body: PublishMessage): Promise<{ events: number; deliveries: number }> {
  const { orgId } = body.tenant;
  const events = await forTenant({ orgId }, (db) => unpublishedEvents(db, orgId, PUBLISH_CHUNK));
  if (events.length === 0) return { events: 0, deliveries: 0 };

  const deliveries: DeliverMessage[] = [];
  for (const userId of await companyMemberIds(orgId)) {
    const subscriber: TenantEnvelope = { orgId, userId, requestId: body.tenant.requestId };
    const subscriptions = await userState(subscriber).listWebhooks();
    for (const sub of subscriptions) {
      for (const event of events) {
        if (sub.name !== event.name || !isEventName(sub.name) || !matchesArguments(sub.name, sub.args, event.data)) continue;
        deliveries.push({ kind: "events-deliver", version: MESSAGE_VERSION, tenant: subscriber, subscriptionId: sub.id, eventId: event.eventId, webhookId: newWebhookId() });
      }
    }
  }
  for (let i = 0; i < deliveries.length; i += SEND_CHUNK) {
    const chunk = deliveries.slice(i, i + SEND_CHUNK);
    await withSpan("queue.send", { queue: "events", kind: "events-deliver", org_id: orgId, request_id: body.tenant.requestId, messages: chunk.length }, () =>
      env.EVENTS.sendBatch(chunk.map((d) => ({ body: d, contentType: "json" as const }))),
    );
  }
  await forTenant({ orgId }, (db) => markPublished(db, orgId, events.map((e) => e.position)));
  // More waiting than one chunk? Publish the rest in a fresh message.
  if (events.length === PUBLISH_CHUNK) {
    await withSpan("queue.send", { queue: "events", kind: "events-publish", org_id: orgId, request_id: body.tenant.requestId, messages: 1 }, () =>
      env.EVENTS.send(body, { contentType: "json" }),
    );
  }
  // Step 16: the fan-out acts for no person, under its own service identity.
  auditService(SERVICE_ACTORS.eventPublisher, "fan_out_events", orgId, body.tenant.requestId);
  log("events_published", { org_id: orgId, request_id: body.tenant.requestId, events: events.length, deliveries: deliveries.length });
  return { events: events.length, deliveries: deliveries.length };
}

// ------------------------------------------------------------------ deliver

export type DeliverOutcome = "delivered" | "dropped" | "retry" | "given_up";

/**
 * One event to one subscription. Authority is checked NOW, not when the order
 * was made: the subscriber must still be a member of the company, the
 * subscription must still exist, and the URL must still be a public address.
 */
export async function handleDeliver(body: DeliverMessage, attempt: number, io: WebhookIo = realIo): Promise<DeliverOutcome> {
  const { orgId, userId, requestId } = body.tenant;
  const fields = { org_id: orgId, user_id: userId, request_id: requestId, subscription_id: body.subscriptionId, event_id: body.eventId, attempt };

  // 1. Is the subscriber still in the company? If not, end every subscription
  //    they had here and tell each endpoint it was terminated.
  const subscriber = await recheckEnvelope(body.tenant, "events");
  if (subscriber === "not_a_member") {
    await terminateSubscriptions(body.tenant, io, "The subscriber is no longer a member of this company.");
    log("event_delivery_dropped", { ...fields, reason: "not_a_member" });
    return "dropped";
  }

  // 2. Does the subscription still exist (not unsubscribed, not expired)?
  const state = userState(subscriber);
  const sub = await state.getWebhook(body.subscriptionId);
  if (!sub) {
    log("event_delivery_dropped", { ...fields, reason: "no_subscription" });
    return "dropped";
  }

  // 3. The event, read as the subscriber's company: row-level security means
  //    an eventId from another company simply isn't found.
  const event = await forTenant(subscriber, (db) => eventById(db, orgId, body.eventId));
  if (!event) {
    log("event_delivery_dropped", { ...fields, reason: "no_event" });
    return "dropped";
  }

  // 4. The URL again, at delivery time: its name may point somewhere else now.
  const check = await checkCallbackUrl(sub.url, io);
  if (!check.ok) {
    await state.removeWebhook(sub.id);
    log("event_delivery_dropped", { ...fields, reason: "unsafe_url" });
    return "dropped";
  }

  // 5. POST it, signed with the subscriber's secret.
  const occurrence = { eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: toCursor(event.position) };
  const outcome = await postSigned(io, { url: sub.url, secret: sub.secret, subscriptionId: sub.id }, body.webhookId, JSON.stringify(occurrence));
  if (outcome.ok) {
    await state.recordDelivery(sub.id, { ok: true });
    log("event_delivered", { ...fields, status: outcome.status });
    return "delivered";
  }
  await state.recordDelivery(sub.id, { ok: false, error: outcome.error });
  // 410 Gone: the receiver doesn't want this one. 413: too big, retrying won't help.
  if (outcome.status === 410 || outcome.status === 413) {
    log("event_delivery_dropped", { ...fields, reason: `http_${outcome.status}` });
    return "dropped";
  }
  if (attempt >= MAX_DELIVERY_ATTEMPTS) {
    log("event_delivery_given_up", { ...fields, error: outcome.error });
    return "given_up";
  }
  log("event_delivery_retry", { ...fields, error: outcome.error });
  return "retry";
}

/** Removes a former member's subscriptions in this company and tells each endpoint (best effort, once). */
async function terminateSubscriptions(envelope: TenantEnvelope, io: WebhookIo, message: string): Promise<void> {
  const removed = await userState(envelope).clearWebhooks();
  for (const sub of removed) {
    const check = await checkCallbackUrl(sub.url, io).catch(() => ({ ok: false as const }));
    if (!check.ok) continue;
    const envelopeBody = JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: message } } });
    await postSigned(io, { url: sub.url, secret: sub.secret, subscriptionId: sub.id }, newWebhookId("msg_terminated"), envelopeBody).catch(() => undefined);
  }
}

/** Step 15: remove_member calls this, so a removed user's subscriptions end at once, not at their next delivery. */
export async function endSubscriptionsOf(orgId: string, userId: string, requestId: string): Promise<void> {
  const envelope = { orgId, userId, requestId };
  // Only if they really are gone: never end a current member's subscriptions.
  if ((await recheckEnvelope(envelope, "events")) !== "not_a_member") return;
  await terminateSubscriptions(envelope, realIo, "The subscriber was removed from this company.");
}
