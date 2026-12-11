-- 0013: bulk order imports through a queue (step 12).
--
-- bulk_import_orders records an import here, splits the CSV into batches and
-- puts them on the learn-mcp-step-12-order-imports queue. The Worker's queue
-- consumer writes each batch later, in the background (src/imports/).
--
-- A queue delivers every message AT LEAST once: a batch can arrive twice (a
-- retry after a timeout, a crash after the write but before the
-- acknowledgement). So nothing here is a counter that the consumer adds to.
-- Progress is COUNTED from rows that can exist only once:
--   rows done    the order lines of orders that carry this import's ID
--   rows failed  the rows in import_failures, one per CSV row number
-- and the keys below make a second write of the same row impossible.
--
-- Like every migration, it runs on EVERY tenant database (the shared one and
-- each dedicated company's own), with npm run db:pg:migrate:all[:step].

CREATE TABLE imports (
  org_id         text        NOT NULL CHECK (trim(org_id) <> ''),
  import_id      uuid        NOT NULL,
  -- The user ID from the verified token of the user who started it. The
  -- consumer re-checks THIS user's membership and role before every batch, and
  -- get_import_status shows a user only their own imports.
  created_by     text        NOT NULL CHECK (trim(created_by) <> ''),
  rows_total     integer     NOT NULL CHECK (rows_total BETWEEN 1 AND 2000),
  orders_total   integer     NOT NULL CHECK (orders_total BETWEEN 1 AND rows_total),
  batches_total  integer     NOT NULL CHECK (batches_total BETWEEN 1 AND orders_total),
  -- queued: batches are on the queue (or written). refused: the consumer
  -- found the user may no longer import, and wrote nothing more.
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'refused')),
  refused_reason text        CHECK (refused_reason IS NULL OR length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'refused') = (refused_reason IS NOT NULL))
);

-- One row per CSV row that was not imported, with why. The key is the row
-- number, so recording the same failure twice changes nothing.
CREATE TABLE import_failures (
  org_id     text    NOT NULL CHECK (trim(org_id) <> ''),
  import_id  uuid    NOT NULL,
  -- The row's line in the CSV file, counting the header as line 1.
  row_number integer NOT NULL CHECK (row_number >= 2),
  order_ref  text    NOT NULL CHECK (length(order_ref) <= 50),
  -- A short code for the kind of problem (unknown_customer, bad_date, ...), so
  -- get_import_status can summarize hundreds of failures in a few lines.
  problem    text    NOT NULL CHECK (problem ~ '^[a-z_]{1,40}$'),
  reason     text    NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

-- An imported order remembers which import and which order reference in the
-- file it came from. The unique key is the consumer's idempotency guard: the
-- same order of the same import can be inserted once, however often its batch
-- is delivered. Orders made by create_order have neither (NULL), and NULLs
-- never collide, so they are untouched.
ALTER TABLE orders ADD COLUMN import_id uuid;
ALTER TABLE orders ADD COLUMN import_ref text CHECK (import_ref IS NULL OR length(import_ref) BETWEEN 1 AND 50);
ALTER TABLE orders ADD CONSTRAINT orders_import_both CHECK ((import_id IS NULL) = (import_ref IS NULL));
ALTER TABLE orders ADD CONSTRAINT orders_org_id_import_id_import_ref_key UNIQUE (org_id, import_id, import_ref);
ALTER TABLE orders ADD CONSTRAINT orders_import_fkey FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id);

-- The same forced row-level security as every other company table (0007).
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON imports FROM CURRENT_USER;

ALTER TABLE import_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_failures FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_failures FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON import_failures FROM CURRENT_USER;

-- An import is recorded and may be marked refused, never deleted by a tool.
-- A failure is recorded once and never changed.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_failures TO stockroom_app;
