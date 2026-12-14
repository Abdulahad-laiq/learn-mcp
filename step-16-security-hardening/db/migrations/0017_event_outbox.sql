-- 0017: business events and the transactional outbox (step 15).
--
-- create_order (and submit_draft, which uses the same write) records its
-- events HERE, in the SAME transaction as the order itself:
--   the order commits    -> its events commit with it
--   the order rolls back -> its events never existed
-- sales.threshold_reached compares a month's sales with the company's
-- monthly_revenue_target (company_playbooks, migration 0012, set by an admin
-- with update_company_playbook). A company without a target gets no
-- threshold events.
--
-- Delivery happens later, from this table: events/poll and list_recent_events
-- read it directly, and the queue publisher (src/events/publisher.ts) sends
-- webhook deliveries from it. A queue send that fails after the commit loses
-- nothing, because the event is already safe in this table.
--
-- Like every migration, it runs on EVERY tenant database (shared and each
-- dedicated company's own) with npm run db:pg:migrate:all[:step].

-- Each company's event counter. Recording an event takes this row's lock
-- (UPDATE ... RETURNING) until its transaction commits, so a company's events
-- get their positions in commit order: a poller that has read position 41
-- can never later find a position 40 that committed after it looked.
-- The price is that one company's order writes take turns for a moment;
-- different companies never wait for each other.
CREATE TABLE event_streams (
  org_id        text   PRIMARY KEY CHECK (trim(org_id) <> ''),
  last_position bigint NOT NULL DEFAULT 0 CHECK (last_position >= 0)
);

CREATE TABLE event_outbox (
  org_id       text        NOT NULL CHECK (trim(org_id) <> ''),
  -- 1, 2, 3, ... per company, from event_streams. The poll cursor is this
  -- number, so a cursor only ever means something inside its own company.
  position     bigint      NOT NULL CHECK (position >= 1),
  -- The eventId clients see and de-duplicate on. Stable: a retry or a second
  -- delivery path always carries the same one.
  event_id     uuid        NOT NULL,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- The payload: small, IDs and totals, never a full record (src/events/catalog.ts).
  data         jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2000),
  -- The user whose action caused the event (the verified token's subject),
  -- for the audit trail and the tenant envelope. Never shown in the payload.
  caused_by    text        NOT NULL CHECK (trim(caused_by) <> ''),
  -- "Send this only once": sales.threshold_reached uses month:threshold, so
  -- the second order past the same target in the same month finds the key
  -- taken (ON CONFLICT DO NOTHING) and records nothing. NULL for events that
  -- are each their own thing, such as order.created (NULLs never collide).
  dedup_key    text        CHECK (dedup_key IS NULL OR length(dedup_key) BETWEEN 1 AND 100),
  -- When the queue publisher handed the event to webhook delivery. NULL until
  -- then; polling never looks at it.
  published_at timestamptz,
  PRIMARY KEY (org_id, position),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, name, dedup_key)
);

-- The publisher looks for a company's unpublished events, oldest first.
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, position) WHERE published_at IS NULL;

-- The same forced row-level security as every other company table (0007).
ALTER TABLE event_streams ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_streams FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_streams FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON event_streams FROM CURRENT_USER;

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON event_outbox FROM CURRENT_USER;

-- The counter is created and moved on, never deleted. An event is recorded
-- and marked published, never changed otherwise and never deleted by a tool.
GRANT SELECT, INSERT, UPDATE ON event_streams TO stockroom_app;
GRANT SELECT, INSERT ON event_outbox TO stockroom_app;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_app;
