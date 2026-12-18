-- 0004: third normal form (3NF), and the tables the server uses.
--
-- The rule: be in 2NF, and no non-key column depends on another non-key
-- column. Every fact depends on the key, the whole key, and nothing but the
-- key.
--
-- What still breaks it after 0003:
-- - orders_2nf: customer_email and customer_city depend on customer_name, a
--   non-key column, not on the order. So a customer's city is still stored
--   once per order, and Al-Madina Traders still has two cities.
-- - products_2nf: category is a name typed on every product. A category is
--   a thing of its own: renaming "Personal Care" should be one change, and
--   anything we later learn about a category (a description, a tax rate)
--   would depend on the category, not the product. It gets its own table.
--
-- The result is five tables in the public schema, each fact stored once:
--   categories   a category's name
--   customers    a customer's name, email and city
--   products     a product's name, category and catalog price
--   orders       which customer ordered, and when
--   order_items  how many of which product an order had, and at what price
--
-- Every table starts with org_id, the company from the verified sign-in
-- (step 4), and every key includes it (book lesson 19.7): the primary keys
-- are (org_id, x_id), and every foreign key is (org_id, x_id) too. So an
-- order can only point at a customer of the same company; Postgres refuses
-- a cross-company link even if the code has a bug.
--
-- The one copy we keep on purpose: order_items.unit_price. It looks like it
-- repeats products.list_price, but it is a different fact, the price this
-- order paid. When the catalog price changes (rice went from 2,100 to 2,250
-- in March), past orders must keep what the customer was actually charged,
-- or last year's revenue would change every time a price does.

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  category_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  customer_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  email       text    NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  city        text    NOT NULL CHECK (length(trim(city)) > 0),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, name),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  product_id  integer       GENERATED ALWAYS AS IDENTITY,
  category_id integer       NOT NULL,
  name        text          NOT NULL CHECK (length(trim(name)) > 0),
  list_price  numeric(10, 2) NOT NULL CHECK (list_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL CHECK (org_id <> ''),
  order_id    integer GENERATED ALWAYS AS IDENTITY,
  order_no    text    NOT NULL CHECK (length(trim(order_no)) > 0),
  customer_id integer NOT NULL,
  order_date  date    NOT NULL CHECK (order_date >= date '2000-01-01'),
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  order_id   integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  -- The copy on purpose: the price this order paid (see the top of this file).
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  -- One line per product per order: buying more of it raises the quantity.
  PRIMARY KEY (org_id, order_id, product_id),
  -- Deleting an order deletes its lines, and nothing else: the customer and
  -- the products stay (the delete anomaly is gone).
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Postgres indexes primary keys and UNIQUE columns itself, but not foreign
-- keys. These cover the joins and the date filters the tools run.
CREATE INDEX products_category_idx   ON products (org_id, category_id);
CREATE INDEX orders_customer_idx     ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx         ON orders (org_id, order_date);
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);

-- Move the data, parents before children, so every foreign key has a row
-- to point at.

INSERT INTO categories (org_id, name)
SELECT DISTINCT org_id, category FROM staging.products_2nf ORDER BY org_id, category;

-- Each customer's details, settled once. A city is a fact that changes over
-- time, so the most recent order wins (Al-Madina Traders: Hyderabad). An
-- email that differs on a few rows is a typing slip, so the one most rows
-- use wins (Gulberg Superstore: accounts@).
INSERT INTO customers (org_id, name, email, city)
SELECT
  o.org_id,
  o.customer_name,
  (SELECT e.customer_email FROM staging.orders_2nf AS e
    WHERE e.org_id = o.org_id AND e.customer_name = o.customer_name
    GROUP BY e.customer_email ORDER BY count(*) DESC, max(e.order_date) DESC LIMIT 1),
  (SELECT c.customer_city FROM staging.orders_2nf AS c
    WHERE c.org_id = o.org_id AND c.customer_name = o.customer_name
    ORDER BY c.order_date DESC, c.order_no DESC LIMIT 1)
FROM staging.orders_2nf AS o
GROUP BY o.org_id, o.customer_name
ORDER BY o.org_id, o.customer_name;

INSERT INTO products (org_id, category_id, name, list_price)
SELECT p.org_id, c.category_id, p.product_name, p.list_price
FROM staging.products_2nf AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.name = p.category
ORDER BY p.org_id, p.product_name;

INSERT INTO orders (org_id, order_no, customer_id, order_date)
SELECT o.org_id, o.order_no, c.customer_id, o.order_date
FROM staging.orders_2nf AS o
JOIN customers AS c ON c.org_id = o.org_id AND c.name = o.customer_name
ORDER BY o.org_id, o.order_date, o.order_no;

INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf AS l
JOIN orders AS o ON o.org_id = l.org_id AND o.order_no = l.order_no
JOIN products AS p ON p.org_id = l.org_id AND p.name = l.product_name;
