import { z } from "zod";

// Step 15: the two kinds of message on the learn-mcp-step-17-events queue.
// The consumer checks every message with these schemas before it trusts a
// field, like the import queue (src/imports/messages.ts).
//
//   publish   "company X has new events in its outbox": fan them out to the
//             company's webhook subscribers. Sent after an order commits.
//   deliver   "POST this one event to this one subscription". One message per
//             event per subscriber, so one slow or broken URL is retried on
//             its own and never holds up anyone else's.

export const MESSAGE_VERSION = 1;

const Id = z.string().trim().min(1).max(200).regex(/^[^:]+$/, "must not contain ':'");
/** The tenant envelope (src/tenant/names.ts). */
const Envelope = z.object({ orgId: Id, userId: Id, requestId: Id });

export const PublishMessage = z.object({
  kind: z.literal("events-publish"),
  version: z.literal(MESSAGE_VERSION),
  /** The company, and the user and request whose action caused the events. */
  tenant: Envelope,
});

export const DeliverMessage = z.object({
  kind: z.literal("events-deliver"),
  version: z.literal(MESSAGE_VERSION),
  /** The SUBSCRIBER's envelope: whose subscription this is. Re-checked before the POST. */
  tenant: Envelope,
  subscriptionId: z.string().regex(/^sub_[0-9a-f]{16}$/),
  eventId: z.uuid(),
  /** Chosen once when the delivery was queued, and kept on every retry, so the receiver can drop a retried copy. */
  webhookId: z.string().regex(/^msg_[A-Za-z0-9_-]{1,100}$/),
});

export const EventsMessage = z.discriminatedUnion("kind", [PublishMessage, DeliverMessage]);
export type PublishMessage = z.infer<typeof PublishMessage>;
export type DeliverMessage = z.infer<typeof DeliverMessage>;
export type EventsMessage = z.infer<typeof EventsMessage>;
