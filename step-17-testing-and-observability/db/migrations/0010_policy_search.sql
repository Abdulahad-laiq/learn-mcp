-- 0010: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Two new tables hold each company's sales policies, split into passages
-- (one numbered rule per row), and each passage's embedding: 1,024 numbers
-- from the bge-m3 model on Workers AI that stand for what the rule means.
-- Products get a one-sentence description and an embedding of it, so
-- find_products can search the catalog by meaning too.
--
-- Everything stays inside the system of record, under the same rules as
-- every other table: org_id in every key, and forced row-level security on
-- the company set per transaction. There is no separate vector database,
-- so there is no second place where one company's documents could leak.
--
-- Like every migration, it runs on EVERY tenant database (the shared one and
-- each dedicated company's own), with npm run db:pg:migrate:all[:step].

-- pgvector. Installed per database (not per Neon project), so a dedicated
-- company's database gets its own copy when this file runs there.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document a company has, such as its discount rules.
-- A document is replaced as a whole (version goes up), never edited rule by
-- rule, so its passages and their line numbers always match one version.
CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (trim(org_id) <> ''),
  -- A short name, used in citations: discounts, returns, credit-terms.
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  version     integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- The user ID from the verified token, or 'embed-script'; never a name or email.
  updated_by  text        NOT NULL,
  PRIMARY KEY (org_id, document_id)
);

-- One row per passage: one numbered rule of one document. The line is the
-- rule's number, so a citation reads "Discounts, rule 3" and a person can
-- check it in seconds.
--
-- org_id and the embedding sit on the SAME row on purpose. If the vectors
-- lived in a table of their own, joined to the company afterwards, an
-- approximate index would pick its nearest candidates from every company
-- first and drop most of them at the join (lesson 19.13 measures this).
CREATE TABLE policy_passages (
  org_id          text         NOT NULL CHECK (trim(org_id) <> ''),
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line >= 1),
  content         text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  -- The column size must match the model: bge-m3 returns 1,024 numbers, and
  -- Postgres refuses a vector of any other length.
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. A question must be embedded by the same
  -- model, or the distances mean nothing (two maps at different scales), so
  -- the search compares only rows of the model it is using.
  embedding_model text         NOT NULL CHECK (length(trim(embedding_model)) > 0),
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the foreign key too, so a passage can only ever
  -- belong to a document of its own company. Deleting a document deletes its
  -- passages.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products: a plain sentence about each one, and its embedding. Both may be
-- empty: a product added later has no description until someone writes one,
-- and npm run embed fills in the embeddings.
ALTER TABLE products
  ADD COLUMN description                 text         CHECK (length(trim(description)) BETWEEN 1 AND 500),
  ADD COLUMN description_embedding       vector(1024),
  ADD COLUMN description_embedding_model text,
  -- An embedding always says which model made it.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- A description for every sample product, in every company that has it (the
-- demo company and every company it was copied to). Matched by name, because
-- each company's copy has its own product_id. Described the way a customer
-- would ask for it, not by the product's name, so search by meaning has
-- something to find: "something to wash plates" should find the dish liquid.
UPDATE products AS p SET description = d.description
FROM (VALUES
  ('Basmati Rice 5kg',         'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday cooking.'),
  ('Sugar 1kg',                'Refined white sugar in a 1 kg pack, for tea, baking and sweets.'),
  ('Cooking Oil 5L',           'Vegetable cooking oil in a 5 litre bottle, for frying and everyday cooking.'),
  ('Chakki Atta 10kg',         'Stone-ground whole wheat flour in a 10 kg bag, for rotis, chapatis and parathas.'),
  ('Black Tea 900g',           'Strong loose black tea leaves in a 900 g pack, for brewing doodh patti and chai.'),
  ('Mango Juice 1L x12',       'Mango fruit drink, a case of twelve 1 litre packs, served chilled.'),
  ('Mineral Water 1.5L x6',    'Bottled drinking water, a pack of six 1.5 litre bottles.'),
  ('Laundry Detergent 1kg',    'Washing powder in a 1 kg pack, for cleaning clothes by hand or in a machine.'),
  ('Dishwashing Liquid 750ml', 'Lemon dish soap in a 750 ml bottle, for washing plates, pots and pans.'),
  ('Bath Soap 6-pack',         'Six bars of moisturising body soap for bathing.'),
  ('Shampoo 400ml',            'Hair shampoo in a 400 ml bottle, for washing and conditioning hair.'),
  ('Cream Biscuits carton',    'A carton of cream-filled sandwich biscuits, a snack to have with tea.'),
  ('Pure Honey 500g',          'Natural pure honey in a 500 g jar, a sweetener and home remedy.')
) AS d(name, description)
WHERE p.name = d.name;

-- Row-level security, exactly as migration 0007 set it on every other
-- company table: forced (the table owner is subject to it too), for all
-- roles, and the same rule for reading (USING) and writing (WITH CHECK), so a
-- company can neither see, nor write, nor move a passage into another
-- company. With no company set, nothing is visible.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
    -- Row-level security does not apply to TRUNCATE.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM %I', t, current_user);
  END LOOP;
END
$$;

-- The connector role: read the policies (search_sales_policy), and replace a
-- document with its passages (add_policy_document, admins only; the tool
-- checks the role, the policy keeps it to the caller's company). Products
-- already have SELECT and UPDATE from migration 0006.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;

-- New companies get the descriptions too: copy_demo_sales (0005, then 0007)
-- now copies each product's description. The embeddings are not copied:
-- npm run embed makes them for each company.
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
    SELECT p.product_id, p.name, p.list_price, p.description, c.name AS category_name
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

  INSERT INTO products (org_id, category_id, name, list_price, description)
  SELECT target_org, tc.category_id, p.name, p.list_price, p.description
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
