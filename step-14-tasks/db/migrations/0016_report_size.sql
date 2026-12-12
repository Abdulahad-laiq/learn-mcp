-- 0016: how many orders a sales report will read (step 14).
--
-- The Workflow counts the period's orders before it reads them. The count
-- does two jobs: the confirmation form of a long report states it ("this
-- report reads about 2,400 orders"), and progress can say "page 3 of 5"
-- instead of only "page 3". NULL until the Workflow has counted.
--
-- Like every migration, it runs on EVERY tenant database, with
-- npm run db:pg:migrate:all[:step].

ALTER TABLE sales_reports ADD COLUMN orders_in_period integer CHECK (orders_in_period IS NULL OR orders_in_period >= 0);
