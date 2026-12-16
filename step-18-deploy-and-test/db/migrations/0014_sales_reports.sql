-- 0014: year-end sales reports built by a Cloudflare Workflow (step 13).
--
-- start_sales_report records a report here and starts a Workflow instance
-- whose ID is the report_id. The Workflow (src/reports/workflow.ts) reads the
-- year's orders in pages, adds them up and saves the totals on this row.
--
-- This row, not the Workflow, is the source of truth: Cloudflare keeps a
-- finished instance for a few days only (3 on the free plan), while a report
-- is kept. get_report_status reads the row first, so row-level security
-- decides whose reports a caller can even ask about.
--
-- A Workflow step can run more than once (a retry, or a restart after a
-- crash), so every write below is guarded by the status it expects to find:
-- a second run of the same step matches no row and changes nothing.
--
-- Like every migration, it runs on EVERY tenant database (the shared one and
-- each dedicated company's own), with npm run db:pg:migrate:all[:step].

CREATE TABLE sales_reports (
  org_id         text        NOT NULL CHECK (trim(org_id) <> ''),
  -- Also the Workflow instance ID, so a report and its run are found by one key.
  report_id      uuid        NOT NULL,
  -- The user ID from the verified token of the user who asked for it: the
  -- report's owner. The Workflow re-checks THIS user's membership before it
  -- saves anything, and members see only their own reports.
  created_by     text        NOT NULL CHECK (trim(created_by) <> ''),
  year           integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  --   queued     recorded, the Workflow has not started yet
  --   building   the Workflow is reading and adding up orders
  --   ready      totals saved, waiting for an admin's approval
  --   published  approved by an admin          rejected  turned down by an admin
  --   expired    nobody decided in time        refused   the owner (or approver) lost the right
  --   failed     a step failed on every retry
  status         text        NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'building', 'ready', 'published', 'rejected', 'expired', 'refused', 'failed')),
  -- What the Workflow is doing now, for get_report_status ("reading orders").
  stage          text        NOT NULL DEFAULT 'queued' CHECK (stage ~ '^[a-z_]{1,40}$'),
  -- Pages of orders read so far. Set (never added to) by each page step.
  pages_read     integer     NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  -- The finished report: totals by month, top products and customers
  -- (src/reports/totals.ts). NULL until the report is built.
  totals         jsonb,
  -- Why a report was refused or failed, in words safe to show the user.
  reason         text        CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 300),
  decided_by     text        CHECK (decided_by IS NULL OR trim(decided_by) <> ''),
  decided_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  -- A built report has its totals. (A refused one may or may not: it can be
  -- refused before it is built, or at publishing time.)
  CHECK (status NOT IN ('ready', 'published', 'rejected', 'expired') OR totals IS NOT NULL),
  CHECK ((status IN ('refused', 'failed')) = (reason IS NOT NULL))
);

-- get_report_status lists a user's latest reports.
CREATE INDEX sales_reports_owner_idx ON sales_reports (org_id, created_by, created_at DESC);

-- The same forced row-level security as every other company table (0007).
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON sales_reports FROM CURRENT_USER;

-- A report is recorded and moves through its statuses, never deleted by a tool.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
