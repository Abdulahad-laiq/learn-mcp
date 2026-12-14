-- 0007: row-level security on every table that holds a company's rows.
--
-- Until now the only thing keeping one company's rows from another was that
-- every query remembered `WHERE org_id = $1`. One forgotten filter would leak.
-- From here the DATABASE refuses: each table carries a policy that lets a
-- statement see and write only rows whose org_id equals the company set for
-- the current transaction (book lessons 19.8 and 19.9).
--
-- The company is set per TRANSACTION with
--     SELECT set_config('app.tenant_id', $1, true)      -- true = local to the transaction
-- by one helper, forTenant() in src/db.ts. Because Hyperdrive lends us a real
-- connection only for the length of a transaction, a company set on the
-- session could be inherited by the next request that gets the same
-- connection; a transaction-local setting cannot.
--
-- With no company set, current_setting(..., true) is NULL, `org_id = NULL` is
-- never true, and the query sees nothing and can write nothing.

-- The tables, listed one by one so a new table must be added here on purpose.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    -- FORCE: the table's owner is subject to the policy too, not only other roles.
    -- (On Neon the owner role also has BYPASSRLS through neon_superuser, which
    -- skips even a forced policy. The connector role is what matters, and it
    -- has neither; scripts set the company anyway so they work either way.)
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    -- No "TO role": the policy applies to ALL roles, so a role added later is covered.
    -- USING decides which existing rows a statement can see, update or delete.
    -- WITH CHECK decides which rows it may write. Both say the same thing, so
    -- a company can neither read, nor write, nor move a row into another's.
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
    -- Row-level security does not apply to TRUNCATE: a role that may TRUNCATE
    -- empties the table for every company. Take that privilege from the owner
    -- too (the connector role never had it, migration 0006).
    EXECUTE format('REVOKE TRUNCATE ON %s FROM %I', t, current_user);
  END LOOP;
END
$$;

-- A function created later should not be callable by the connector role just
-- because functions are executable by everyone by default. Whoever needs one
-- grants it, on purpose (lesson 19.10: a SECURITY DEFINER function runs as its
-- owner and walks around every policy).
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- copy_demo_sales (0005) read the demo company's rows and wrote the target
-- company's in the same statements. With the policy that is impossible in one
-- statement, because a statement sees one company. So it now copies in two
-- phases: read the demo rows into temporary tables with the demo company set,
-- then write the target's rows with the target company set. Whatever company
-- the caller had set is put back afterwards.
CREATE OR REPLACE FUNCTION staging.copy_demo_sales(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  demo   constant text := 'org_demo_stockroom';
  prev   text := coalesce(current_setting('app.tenant_id', true), '');
  copied integer;
BEGIN
  IF target_org IS NULL OR trim(target_org) = '' OR target_org = demo THEN
    RAISE EXCEPTION 'copy_demo_sales needs the ID of a real company, not %', coalesce(target_org, 'NULL');
  END IF;

  -- Phase 1: read the demo company (temporary tables are not subject to the policy).
  PERFORM set_config('app.tenant_id', demo, true);
  DROP TABLE IF EXISTS pg_temp.demo_categories, pg_temp.demo_customers, pg_temp.demo_products,
                       pg_temp.demo_orders, pg_temp.demo_items, pg_temp.demo_flat;
  CREATE TEMP TABLE demo_categories ON COMMIT DROP AS
    SELECT category_id, name FROM categories WHERE org_id = demo;
  CREATE TEMP TABLE demo_customers ON COMMIT DROP AS
    SELECT customer_id, name, email, city FROM customers WHERE org_id = demo;
  CREATE TEMP TABLE demo_products ON COMMIT DROP AS
    SELECT p.product_id, p.name, p.list_price, c.name AS category_name
    FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = demo;
  CREATE TEMP TABLE demo_orders ON COMMIT DROP AS
    SELECT o.order_id, o.order_no, o.order_date, cu.name AS customer_name
    FROM orders o JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE o.org_id = demo;
  CREATE TEMP TABLE demo_items ON COMMIT DROP AS
    SELECT i.order_id, p.name AS product_name, i.quantity, i.unit_price
    FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
    WHERE i.org_id = demo;
  CREATE TEMP TABLE demo_flat ON COMMIT DROP AS
    SELECT row_no, order_no, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity
    FROM staging.flat_sales WHERE org_id = demo;

  -- Phase 2: write the target company, by natural key (names and order
  -- numbers), because its rows get new IDs. ON CONFLICT DO NOTHING makes a
  -- second run harmless.
  PERFORM set_config('app.tenant_id', target_org, true);

  INSERT INTO categories (org_id, name)
  SELECT target_org, name FROM demo_categories ORDER BY category_id
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM demo_customers ORDER BY customer_id
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO products (org_id, category_id, name, list_price)
  SELECT target_org, tc.category_id, p.name, p.list_price
  FROM demo_products p
  JOIN categories tc ON tc.org_id = target_org AND tc.name = p.category_name
  ORDER BY p.product_id
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO orders (org_id, order_no, customer_id, order_date)
  SELECT target_org, o.order_no, tcu.customer_id, o.order_date
  FROM demo_orders o
  JOIN customers tcu ON tcu.org_id = target_org AND tcu.name = o.customer_name
  ORDER BY o.order_id
  ON CONFLICT (org_id, order_no) DO NOTHING;

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, tor.order_id, tp.product_id, i.quantity, i.unit_price
  FROM demo_items i
  JOIN demo_orders o ON o.order_id = i.order_id
  JOIN orders tor    ON tor.org_id = target_org AND tor.order_no = o.order_no
  JOIN products tp   ON tp.org_id = target_org AND tp.name = i.product_name
  ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
  GET DIAGNOSTICS copied = ROW_COUNT;

  -- The flat spreadsheet too, so compare_designs has both designs to compare.
  INSERT INTO staging.flat_sales
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
  FROM demo_flat
  ON CONFLICT (org_id, row_no) DO NOTHING;

  -- Put back whatever company the caller had set.
  PERFORM set_config('app.tenant_id', prev, true);

  -- How many order lines were copied (0 when the company already had them).
  RETURN copied;
END;
$$;
