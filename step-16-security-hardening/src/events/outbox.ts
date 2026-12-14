import type { Client } from "pg";
import { EVENT_TYPES, type EventName, type EventOccurrence } from "./catalog";

// Step 15: the transactional outbox (migration 0017). Every function here
// takes the `db` of a transaction that forTenant() opened for ONE company, so
// row-level security keeps it to that company's events, and the event is
// written in the same transaction as the change that caused it.

/** A stored event, with its position in the company's stream. */
export interface StoredEvent extends EventOccurrence {
  position: number;
}

interface EventRow {
  position: string;
  event_id: string;
  name: EventName;
  occurred_at: Date;
  data: Record<string, unknown>;
}

function toEvent(row: EventRow): StoredEvent {
  return {
    position: Number(row.position),
    eventId: row.event_id,
    name: row.name,
    timestamp: row.occurred_at.toISOString(),
    data: row.data,
  };
}

// ------------------------------------------------------------------ cursors

// A cursor is the company's stream position, written as "pos_<n>". It is
// opaque to clients (they only store it and send it back), and it means
// something only inside the caller's own company: another company's cursor
// just names a number in YOUR stream, so it can't reach anyone else's events.

export function toCursor(position: number): string {
  return `pos_${position}`;
}

/** The position in a cursor, or undefined if it isn't one of ours. */
export function fromCursor(cursor: string): number | undefined {
  const match = /^pos_(\d{1,15})$/.exec(cursor);
  return match ? Number(match[1]) : undefined;
}

// ------------------------------------------------------------------ writing

/**
 * The next position in the company's stream. The UPDATE locks the company's
 * counter row until this transaction ends, so events commit in position order
 * (see migration 0017 for why that matters to a poller).
 */
async function nextPosition(db: Client, orgId: string): Promise<number> {
  const { rows } = await db.query<{ last_position: string }>(
    `INSERT INTO event_streams (org_id, last_position) VALUES ($1, 1)
     ON CONFLICT (org_id) DO UPDATE SET last_position = event_streams.last_position + 1
     RETURNING last_position`,
    [orgId],
  );
  return Number(rows[0]!.last_position);
}

/** Takes the company's stream lock without using a position, so the reads that follow see every earlier event committed. */
export async function lockStream(db: Client, orgId: string): Promise<void> {
  await db.query(
    `INSERT INTO event_streams (org_id) VALUES ($1)
     ON CONFLICT (org_id) DO UPDATE SET last_position = event_streams.last_position`,
    [orgId],
  );
}

export interface NewEvent {
  name: EventName;
  data: Record<string, unknown>;
  /** The user whose action caused it (verified token subject). */
  causedBy: string;
  /** "Send once" key: if an event of this name already has it, nothing is recorded. */
  dedupKey?: string;
}

/**
 * Records one event in the caller's transaction. Returns it, or null when its
 * dedupKey was already used (the event was sent before). The payload is
 * checked against the event type's payloadSchema first, so a bug can't put a
 * full record or an extra field into an event.
 */
export async function recordEvent(db: Client, orgId: string, event: NewEvent): Promise<StoredEvent | null> {
  const data = EVENT_TYPES[event.name].data.strict().parse(event.data) as Record<string, unknown>;
  if (event.dedupKey !== undefined) {
    // Checked under the stream lock (taken by an earlier event in this
    // transaction, or by lockStream), so two orders can't both pass it.
    const seen = await db.query("SELECT 1 FROM event_outbox WHERE org_id = $1 AND name = $2 AND dedup_key = $3", [orgId, event.name, event.dedupKey]);
    if (seen.rows.length > 0) return null;
  }
  const position = await nextPosition(db, orgId);
  const { rows } = await db.query<EventRow>(
    `INSERT INTO event_outbox (org_id, position, event_id, name, data, caused_by, dedup_key)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
     RETURNING position, event_id, name, occurred_at, data`,
    [orgId, position, crypto.randomUUID(), event.name, JSON.stringify(data), event.causedBy, event.dedupKey ?? null],
  );
  return toEvent(rows[0]!);
}

// ------------------------------------------------------------------ reading

/** The newest position the company's stream has handed out (0 if none). "Now", for a cursor of null. */
export async function headPosition(db: Client, orgId: string): Promise<number> {
  const { rows } = await db.query<{ last_position: string }>("SELECT last_position FROM event_streams WHERE org_id = $1", [orgId]);
  return rows[0] ? Number(rows[0].last_position) : 0;
}

export interface ReadOptions {
  /** Return events after this position. */
  after: number;
  /** At most this many. */
  limit: number;
  /** Only these event names (all when omitted). */
  names?: EventName[] | undefined;
  /** Skip events older than this time (maxAgeMs on a poll). */
  notBefore?: Date | undefined;
}

/** The company's events after a position, oldest first, plus one extra to say whether there are more. */
export async function readEvents(db: Client, orgId: string, options: ReadOptions): Promise<{ events: StoredEvent[]; hasMore: boolean }> {
  const { rows } = await db.query<EventRow>(
    `SELECT position, event_id, name, occurred_at, data
       FROM event_outbox
      WHERE org_id = $1 AND position > $2
        AND ($3::text[] IS NULL OR name = ANY($3::text[]))
        AND ($4::timestamptz IS NULL OR occurred_at >= $4::timestamptz)
      ORDER BY position
      LIMIT $5`,
    [orgId, options.after, options.names ?? null, options.notBefore?.toISOString() ?? null, options.limit + 1],
  );
  return { events: rows.slice(0, options.limit).map(toEvent), hasMore: rows.length > options.limit };
}

/** The newest events, newest first: what list_recent_events shows. */
export async function recentEvents(db: Client, orgId: string, options: { limit: number; names?: EventName[] | undefined; before?: number | undefined }): Promise<StoredEvent[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT position, event_id, name, occurred_at, data
       FROM event_outbox
      WHERE org_id = $1
        AND ($2::text[] IS NULL OR name = ANY($2::text[]))
        AND ($3::bigint IS NULL OR position < $3::bigint)
      ORDER BY position DESC
      LIMIT $4`,
    [orgId, options.names ?? null, options.before ?? null, options.limit],
  );
  return rows.map(toEvent);
}

/** One event by its ID, in the caller's company only. */
export async function eventById(db: Client, orgId: string, eventId: string): Promise<StoredEvent | undefined> {
  const { rows } = await db.query<EventRow>(
    "SELECT position, event_id, name, occurred_at, data FROM event_outbox WHERE org_id = $1 AND event_id = $2",
    [orgId, eventId],
  );
  return rows[0] ? toEvent(rows[0]) : undefined;
}

// ------------------------------------------------------------------ publishing

/** Events the queue publisher hasn't handed to webhook delivery yet, oldest first. */
export async function unpublishedEvents(db: Client, orgId: string, limit: number): Promise<StoredEvent[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT position, event_id, name, occurred_at, data FROM event_outbox
      WHERE org_id = $1 AND published_at IS NULL ORDER BY position LIMIT $2`,
    [orgId, limit],
  );
  return rows.map(toEvent);
}

/** Marks events as handed to webhook delivery. Setting it twice changes nothing. */
export async function markPublished(db: Client, orgId: string, positions: number[]): Promise<void> {
  if (positions.length === 0) return;
  await db.query("UPDATE event_outbox SET published_at = now() WHERE org_id = $1 AND position = ANY($2::bigint[]) AND published_at IS NULL", [orgId, positions]);
}
