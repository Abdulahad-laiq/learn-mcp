-- 0001: the flat sales spreadsheet, loaded as it arrived.
--
-- Stockroom's customers keep their sales history in one spreadsheet: one row
-- per order line, with the customer's name, email and city and the product's
-- name, category and price typed out again on every row. This migration loads
-- a year of it (December 2025 to November 2026) into staging.flat_sales, so
-- you can see what goes wrong with this design before migrations 0002 onward
-- normalize it.
--
-- The staging schema keeps raw imports apart from the real tables. Every
-- column is text, exactly as exported: the spreadsheet doesn't promise that
-- a price is a number or a date is a date, and cleaning that up is part of
-- normalizing it. org_id records which company uploaded the spreadsheet;
-- this sample belongs to the demo company.
--
-- The rows are generated, but from md5 of the row number rather than
-- random(), so every database that runs this file gets exactly the same rows.

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  org_id         text    NOT NULL,
  row_no         integer NOT NULL, -- the spreadsheet's row number
  order_no       text,
  order_date     text,
  customer_name  text,
  customer_email text,
  customer_city  text,
  product_name   text,
  category       text,
  unit_price     text,
  quantity       text,
  PRIMARY KEY (org_id, row_no)
);

-- Ten regular customers and twelve products. Temporary: they exist only
-- while this migration runs, to generate the rows.
CREATE TEMP TABLE sample_customers (n int PRIMARY KEY, name text, email text, city text) ON COMMIT DROP;
INSERT INTO sample_customers VALUES
  (0, 'Al-Madina Traders',       'orders@almadina.pk',            'Karachi'),
  (1, 'Bismillah General Store', 'bismillah.store@gmail.com',     'Lahore'),
  (2, 'Rehman Cash & Carry',     'purchase@rehmancc.pk',          'Faisalabad'),
  (3, 'Gulberg Superstore',      'accounts@gulbergsuperstore.pk', 'Lahore'),
  (4, 'Khyber Wholesale',        'khyber.wholesale@outlook.com',  'Peshawar'),
  (5, 'Saddar Mini Mart',        'saddarminimart@gmail.com',      'Rawalpindi'),
  (6, 'Clifton Grocers',         'orders@cliftongrocers.pk',      'Karachi'),
  (7, 'Model Town Kiryana',      'modeltown.kiryana@gmail.com',   'Lahore'),
  (8, 'Blue Area Provisions',    'buy@blueareaprovisions.pk',     'Islamabad'),
  (9, 'Ghanta Ghar Traders',     'ghantaghar.traders@yahoo.com',  'Multan');

CREATE TEMP TABLE sample_products (n int PRIMARY KEY, name text, category text, price numeric(10, 2)) ON COMMIT DROP;
INSERT INTO sample_products VALUES
  (0,  'Basmati Rice 5kg',         'Grocery',       2100.00),
  (1,  'Sugar 1kg',                'Grocery',        160.00),
  (2,  'Cooking Oil 5L',           'Grocery',       2950.00),
  (3,  'Chakki Atta 10kg',         'Grocery',       1350.00),
  (4,  'Black Tea 900g',           'Beverages',     1650.00),
  (5,  'Mango Juice 1L x12',       'Beverages',     2400.00),
  (6,  'Mineral Water 1.5L x6',    'Beverages',      540.00),
  (7,  'Laundry Detergent 1kg',    'Household',      620.00),
  (8,  'Dishwashing Liquid 750ml', 'Household',      380.00),
  (9,  'Bath Soap 6-pack',         'Personal Care',  720.00),
  (10, 'Shampoo 400ml',            'Personal Care',  890.00),
  (11, 'Cream Biscuits carton',    'Snacks',        1150.00);

-- 240 orders spread over the year, each from one customer, with 1 to 3 lines.
-- pick(seed, n) is a repeatable "random" whole number from 0 to n - 1.
CREATE TEMP TABLE sample_orders ON COMMIT DROP AS
SELECT
  i,
  'SO-' || (1000 + i) AS order_no,
  date '2025-12-01' + ((i - 1) * 364 / 240) + get_byte(decode(md5('day' || i), 'hex'), 0) % 2 AS order_date,
  get_byte(decode(md5('customer' || i), 'hex'), 0) % 10 AS customer,
  1 + get_byte(decode(md5('lines' || i), 'hex'), 0) % 3 AS lines,
  get_byte(decode(md5('product' || i), 'hex'), 0) AS first_product
FROM generate_series(1, 240) AS i;

CREATE TEMP TABLE sample_lines ON COMMIT DROP AS
SELECT
  o.order_no, o.order_date, o.customer,
  -- Steps of 5 through 12 products, so one order never repeats a product.
  (o.first_product + k * 5) % 12 AS product,
  1 + get_byte(decode(md5('qty' || o.i || '-' || k), 'hex'), 0) % 24 AS quantity
FROM sample_orders AS o, generate_series(1, o.lines) AS k;

INSERT INTO staging.flat_sales
SELECT
  'org_demo_stockroom',
  row_number() OVER (ORDER BY l.order_date, l.order_no, l.product),
  l.order_no,
  to_char(l.order_date, 'YYYY-MM-DD'),
  c.name,
  c.email,
  -- Al-Madina Traders moved to Hyderabad in mid-June. Only rows typed after
  -- the move say so; nobody went back and changed the older rows.
  CASE WHEN c.n = 0 AND l.order_date >= date '2026-06-15' THEN 'Hyderabad' ELSE c.city END,
  p.name,
  p.category,
  -- Two real price changes: rice went up in March and tea in July. Each row
  -- keeps the price it was sold at.
  to_char(
    CASE
      WHEN p.n = 0 AND l.order_date >= date '2026-03-01' THEN 2250.00
      WHEN p.n = 4 AND l.order_date >= date '2026-07-01' THEN 1790.00
      ELSE p.price
    END,
    'FM999990.00'),
  l.quantity::text
FROM sample_lines AS l
JOIN sample_customers AS c ON c.n = l.customer
JOIN sample_products AS p ON p.n = l.product;

-- Rows typed in by hand at the bottom of the sheet. The first four put
-- several products in one cell, with the categories, prices and quantities
-- listed in the same order (this breaks first normal form). The last is the
-- only order Sunrise Mart ever placed, and the only sale of honey.
INSERT INTO staging.flat_sales
SELECT 'org_demo_stockroom', (SELECT max(row_no) FROM staging.flat_sales) + n, order_no, order_date,
       customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
FROM (VALUES
  (1, 'SO-2001', '2026-02-14', 'Bismillah General Store', 'bismillah.store@gmail.com', 'Lahore',
      'Sugar 1kg, Black Tea 900g', 'Grocery, Beverages', '160.00, 1650.00', '20, 3'),
  (2, 'SO-2002', '2026-05-09', 'Khyber Wholesale', 'khyber.wholesale@outlook.com', 'Peshawar',
      'Bath Soap 6-pack, Shampoo 400ml, Laundry Detergent 1kg', 'Personal Care, Personal Care, Household',
      '720.00, 890.00, 620.00', '5, 4, 6'),
  (3, 'SO-2003', '2026-08-22', 'Clifton Grocers', 'orders@cliftongrocers.pk', 'Karachi',
      'Cooking Oil 5L, Chakki Atta 10kg', 'Grocery, Grocery', '2950.00, 1350.00', '4, 8'),
  (4, 'SO-2004', '2026-10-30', 'Model Town Kiryana', 'modeltown.kiryana@gmail.com', 'Lahore',
      'Cream Biscuits carton, Mango Juice 1L x12', 'Snacks, Beverages', '1150.00, 2400.00', '6, 2'),
  (5, 'SO-2005', '2026-04-03', 'Sunrise Mart', 'sunrise.mart.qta@gmail.com', 'Quetta',
      'Pure Honey 500g', 'Grocery', '1450.00', '3')
) AS typed (n, order_no, order_date, customer_name, customer_email, customer_city,
            product_name, category, unit_price, quantity);

-- Two typing slips, the kind every real spreadsheet has: one row spells
-- Gulberg Superstore's email wrongly, and one files tea under Grocery.
UPDATE staging.flat_sales SET customer_email = 'acounts@gulbergsuperstore.pk'
WHERE row_no = (SELECT min(row_no) FROM staging.flat_sales
                WHERE customer_name = 'Gulberg Superstore' AND order_date >= '2026-09-01');

UPDATE staging.flat_sales SET category = 'Grocery'
WHERE row_no = (SELECT min(row_no) FROM staging.flat_sales
                WHERE product_name = 'Black Tea 900g' AND order_date >= '2026-10-01');
