-- 0021: Stockroom Inventory's plan meters (step 21, extra 1: self-serve plans).
--
-- Step 20 metered the sales app's costly actions: sales reports and imported
-- order rows. Stockroom Inventory has neither. Its costly actions are:
--
--   monthly_purchase_orders  draft purchase orders created (create_purchase_order)
--   monthly_searches         searches by meaning (search_supplier_terms, and
--                            find_products when no name or SKU matched): each
--                            one is a Workers AI embedding
--
-- Every tool call still counts against monthly_tool_calls. src/billing/plans.ts
-- holds the same numbers; test/billing.test.ts checks the two agree.

ALTER TABLE plans RENAME COLUMN monthly_reports TO monthly_purchase_orders;
ALTER TABLE plans RENAME COLUMN monthly_import_rows TO monthly_searches;

UPDATE plans SET monthly_purchase_orders = 20,   monthly_searches = 200   WHERE plan_id = 'free';
UPDATE plans SET monthly_purchase_orders = 200,  monthly_searches = 3000  WHERE plan_id = 'team';
UPDATE plans SET monthly_purchase_orders = 2000, monthly_searches = 20000 WHERE plan_id = 'business';
