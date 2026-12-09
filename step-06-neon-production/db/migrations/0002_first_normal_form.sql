-- 0002: first normal form (1NF).
--
-- The rule: every cell holds one value, every row says one thing, and a key
-- identifies each row. No lists in a cell, no repeating groups.
--
-- What breaks it in staging.flat_sales:
-- - product_name, category, unit_price and quantity hold comma-separated
--   lists on the four hand-typed rows (SO-2001 to SO-2004), such as
--   'Sugar 1kg, Black Tea 900g' with '160.00, 1650.00' and '20, 3'. You
--   can't total quantity or find every tea sale without taking cells apart.
-- - The cells are text, so nothing stops '12 bags' in quantity. A 1NF table
--   gives each column one type (date, numeric, integer).
-- - The only key is the spreadsheet's row number, which says nothing about
--   the sale. The real identity of a line is (company, order, product).
--
-- The fix: one row per product per order, typed, keyed by
-- (org_id, order_no, product_name). The lists are split together: the
-- second product goes with the second category, price and quantity.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  product_name   text          NOT NULL,
  category       text          NOT NULL,
  unit_price     numeric(10, 2) NOT NULL,
  quantity       integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name)
);

-- unnest() with several arrays walks them side by side. If one list were
-- shorter than the others, the missing values would be NULL, NOT NULL would
-- refuse them, and this migration would stop instead of guessing.
INSERT INTO staging.sales_1nf
SELECT
  f.org_id,
  f.order_no,
  f.order_date::date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  trim(item.product_name),
  trim(item.category),
  trim(item.unit_price)::numeric(10, 2),
  trim(item.quantity)::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.category, ','),
  string_to_array(f.unit_price, ','),
  string_to_array(f.quantity, ',')
) AS item (product_name, category, unit_price, quantity);
