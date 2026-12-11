-- 0005: a way to give a real company the demo company's sample data.
--
-- The sample sales belong to org_demo_stockroom, a company nobody can sign
-- in to. When you sign in, your token carries your own company's ID, so the
-- tools show only your company's rows, and you would see none.
-- staging.copy_demo_sales('<your org id>') copies the demo data into your
-- company. Run it with `npm run db:seed` (scripts/seed-my-company.ts); the
-- tests use it too, to give each test company its own data.
--
-- It copies by natural key (names and order numbers), because the target
-- company's rows get new IDs. ON CONFLICT DO NOTHING makes running it again
-- harmless: rows that are already there are skipped. It lives in the staging
-- schema because it is a setup tool, not something the MCP tools ever call.

CREATE FUNCTION staging.copy_demo_sales(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  demo   constant text := 'org_demo_stockroom';
  copied integer;
BEGIN
  IF target_org IS NULL OR trim(target_org) = '' OR target_org = demo THEN
    RAISE EXCEPTION 'copy_demo_sales needs the ID of a real company, not %', coalesce(target_org, 'NULL');
  END IF;

  INSERT INTO categories (org_id, name)
  SELECT target_org, name FROM categories WHERE org_id = demo ORDER BY category_id
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO customers (org_id, name, email, city)
  SELECT target_org, name, email, city FROM customers WHERE org_id = demo ORDER BY customer_id
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO products (org_id, category_id, name, list_price)
  SELECT target_org, tc.category_id, p.name, p.list_price
  FROM products AS p
  JOIN categories AS c  ON c.org_id = p.org_id AND c.category_id = p.category_id
  JOIN categories AS tc ON tc.org_id = target_org AND tc.name = c.name
  WHERE p.org_id = demo ORDER BY p.product_id
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO orders (org_id, order_no, customer_id, order_date)
  SELECT target_org, o.order_no, tcu.customer_id, o.order_date
  FROM orders AS o
  JOIN customers AS cu  ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN customers AS tcu ON tcu.org_id = target_org AND tcu.name = cu.name
  WHERE o.org_id = demo ORDER BY o.order_id
  ON CONFLICT (org_id, order_no) DO NOTHING;

  INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT target_org, tor.order_id, tp.product_id, i.quantity, i.unit_price
  FROM order_items AS i
  JOIN orders AS o    ON o.org_id = i.org_id AND o.order_id = i.order_id
  JOIN orders AS tor  ON tor.org_id = target_org AND tor.order_no = o.order_no
  JOIN products AS p  ON p.org_id = i.org_id AND p.product_id = i.product_id
  JOIN products AS tp ON tp.org_id = target_org AND tp.name = p.name
  WHERE i.org_id = demo
  ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
  GET DIAGNOSTICS copied = ROW_COUNT;

  -- The flat spreadsheet too, so compare_designs has both designs to compare.
  INSERT INTO staging.flat_sales
  SELECT target_org, row_no, order_no, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity
  FROM staging.flat_sales WHERE org_id = demo
  ON CONFLICT (org_id, row_no) DO NOTHING;

  -- How many order lines were copied (0 when the company already had them).
  RETURN copied;
END;
$$;
