-- 0003: second normal form (2NF).
--
-- The rule: be in 1NF, and every non-key column depends on the WHOLE key,
-- not on part of it. It only matters when the key has several columns.
--
-- staging.sales_1nf has the key (org_id, order_no, product_name). Within one
-- company, the columns depend on:
-- - order_no alone (part of the key): order_date, customer_name,
--   customer_email, customer_city. Every line of an order repeats them.
-- - product_name alone (part of the key): category. Every sale of a product
--   repeats it, which is how one tea row came to say Grocery.
-- - the whole key: unit_price and quantity. They describe this product on
--   this order, so they stay with the line.
--
-- The fix: a table for each part of the key, so each fact sits beside the
-- thing it depends on.
--   orders_2nf       (org_id, order_no)               date and customer
--   products_2nf     (org_id, product_name)           category and list price
--   order_lines_2nf  (org_id, order_no, product_name) price paid and quantity

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_no)
);

-- One row per order. Where the lines of one order disagree (one line of a
-- Gulberg Superstore order has the mistyped email), keep the first line's
-- copy: they describe the same order. 0004 then settles each customer's
-- details across all of their orders.
INSERT INTO staging.orders_2nf
SELECT DISTINCT ON (org_id, order_no)
  org_id, order_no, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_no, product_name;

CREATE TABLE staging.products_2nf (
  org_id       text          NOT NULL,
  product_name text          NOT NULL,
  category     text          NOT NULL,
  list_price   numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

-- A product has one category, so the copies have to agree. Where they
-- don't, the category most of its rows use wins (Black Tea: 42 rows say
-- Beverages, 1 says Grocery). list_price, today's catalog price, is the
-- price of its most recent sale.
INSERT INTO staging.products_2nf
SELECT
  p.org_id,
  p.product_name,
  (SELECT s.category FROM staging.sales_1nf AS s
    WHERE s.org_id = p.org_id AND s.product_name = p.product_name
    GROUP BY s.category ORDER BY count(*) DESC, s.category LIMIT 1),
  (SELECT s.unit_price FROM staging.sales_1nf AS s
    WHERE s.org_id = p.org_id AND s.product_name = p.product_name
    ORDER BY s.order_date DESC, s.order_no DESC LIMIT 1)
FROM staging.sales_1nf AS p
GROUP BY p.org_id, p.product_name;

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  unit_price   numeric(10, 2) NOT NULL,
  quantity     integer       NOT NULL,
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_no, product_name, unit_price, quantity
FROM staging.sales_1nf;
