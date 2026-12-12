-- 0015: sales reports over a range of months, and the states an MCP task needs (step 14).
--
-- Step 13 reported on one calendar year. Step 14's generate_sales_report takes
-- a range of whole months (up to 36), so a report can cover "the last 18
-- months". The period is stored as [period_start, period_end): the first day
-- of the first month, and the first day of the month AFTER the last one, so
-- "order_date >= start AND order_date < end" never misses the last day.
--
-- `year` stays, so step 13's start_sales_report and get_report_status keep
-- working: it is the year the period starts in.
--
-- Two new statuses, for the task lifecycle (src/tasks/):
--   awaiting_confirmation  a long report waits for the user to confirm it
--                          (the task's input_required state)
--   cancelled              the user (or an admin) cancelled it, or the user
--                          who asked lost the right to it while it waited
-- A cancelled report always says why, like a refused or failed one.
--
-- Like every migration, it runs on EVERY tenant database, with
-- npm run db:pg:migrate:all[:step].

ALTER TABLE sales_reports ADD COLUMN period_start date;
ALTER TABLE sales_reports ADD COLUMN period_end date;

-- Reports from step 13's code cover one whole year.
UPDATE sales_reports
   SET period_start = make_date(year, 1, 1), period_end = make_date(year + 1, 1, 1)
 WHERE period_start IS NULL;

ALTER TABLE sales_reports ALTER COLUMN period_start SET NOT NULL;
ALTER TABLE sales_reports ALTER COLUMN period_end SET NOT NULL;

ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_period_check CHECK (
  -- Whole months only: both ends are the first of a month...
  extract(day FROM period_start) = 1 AND extract(day FROM period_end) = 1
  -- ...at least one month and at most 36...
  AND period_end > period_start
  AND period_end <= period_start + interval '36 months'
  -- ...and `year` is the year the period starts in.
  AND extract(year FROM period_start) = year
);

-- The status list and the "a reason is given" rule grow by the two new statuses.
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check CHECK (
  status IN ('queued', 'awaiting_confirmation', 'building', 'ready', 'published', 'rejected', 'expired', 'refused', 'failed', 'cancelled')
);
-- (sales_reports_check1 is the name Postgres gave 0014's unnamed "a reason is given" check.)
ALTER TABLE sales_reports DROP CONSTRAINT sales_reports_check1;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_reason_given_check CHECK (
  (status IN ('refused', 'failed', 'cancelled')) = (reason IS NOT NULL)
);
