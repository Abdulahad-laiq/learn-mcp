-- 0020: Stockroom Inventory (step 21, the capstone).
--
-- Migrations 0001 to 0019 built Stockroom's SALES assistant (steps 5 to 20).
-- Step 21 builds a new product on the same platform, so this migration:
--   1. drops the sales-only tables and the demo-sales staging schema,
--   2. creates the inventory schema, normalized to 3NF (NOTES.md, "Neon tables"),
--   3. puts every new table under the same forced row-level security as 0007,
--   4. grants the connector role (stockroom_app) only what the tools need,
--   5. adds seed_inventory_demo(), which gives a company a small sample stockroom.
--
-- Kept from earlier steps: tenants (0008), company_settings (0009), the
-- policy_documents / policy_passages tables (0010), which now hold each
-- company's SUPPLIER TERMS for search by meaning, and billing (0018, 0019).

-- ------------------------------------------------------------ 1. drop sales

DROP TABLE IF EXISTS event_outbox, event_streams, import_failures, imports, sales_reports,
                     company_playbooks, order_items, orders, customers, products, categories CASCADE;
-- The demo spreadsheet, its 1NF/2NF steps and copy_demo_sales() (0001 to 0005).
DROP SCHEMA IF EXISTS staging CASCADE;

-- ------------------------------------------------------- 2. inventory tables
--
-- Every table starts with org_id, and every key and foreign key includes it,
-- so a row can only ever point at another row of the SAME company (0004's rule).

-- Where stock is kept: a stockroom, a shop or a warehouse.
CREATE TABLE locations (
  org_id      text    NOT NULL CHECK (trim(org_id) <> ''),
  location_id integer GENERATED ALWAYS AS IDENTITY,
  name        text    NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, location_id),
  UNIQUE (org_id, name)
);

-- Who the company buys from, with the two terms reordering needs most.
CREATE TABLE suppliers (
  org_id          text          NOT NULL CHECK (trim(org_id) <> ''),
  supplier_id     integer       GENERATED ALWAYS AS IDENTITY,
  name            text          NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  email           text          CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  lead_time_days  integer       NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  min_order_value numeric(12, 2) NOT NULL DEFAULT 0 CHECK (min_order_value >= 0),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

-- The catalog. Reorder rules live on the product: below reorder_point, order
-- reorder_qty from the preferred supplier. description and its embedding make
-- the catalog searchable by meaning (step 8's columns, same names).
CREATE TABLE products (
  org_id                      text          NOT NULL CHECK (trim(org_id) <> ''),
  product_id                  integer       GENERATED ALWAYS AS IDENTITY,
  sku                         text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{0,31}$'),
  name                        text          NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  unit                        text          NOT NULL DEFAULT 'each' CHECK (length(trim(unit)) BETWEEN 1 AND 20),
  unit_cost                   numeric(10, 2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point               integer       NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty                 integer       NOT NULL DEFAULT 1 CHECK (reorder_qty >= 1),
  preferred_supplier_id       integer,
  description                 text          CHECK (length(trim(description)) BETWEEN 1 AND 500),
  description_embedding       vector(1024),
  description_embedding_model text,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES suppliers (org_id, supplier_id),
  CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL))
);

-- How many of a product are on hand at a location. Changed ONLY together with
-- a stock_movements row, in the same transaction (src/inventory/stock.ts).
CREATE TABLE stock_levels (
  org_id      text    NOT NULL CHECK (trim(org_id) <> ''),
  product_id  integer NOT NULL,
  location_id integer NOT NULL,
  on_hand     integer NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  PRIMARY KEY (org_id, product_id, location_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations (org_id, location_id)
);

-- Every change to stock: the audit trail behind stock_levels. idempotency_key
-- makes a retried record_stock_movement harmless (unique per company).
CREATE TABLE stock_movements (
  org_id          text        NOT NULL CHECK (trim(org_id) <> ''),
  movement_id     integer     GENERATED ALWAYS AS IDENTITY,
  product_id      integer     NOT NULL,
  location_id     integer     NOT NULL,
  qty_change      integer     NOT NULL CHECK (qty_change <> 0),
  reason          text        NOT NULL CHECK (reason IN ('received', 'sold', 'adjusted', 'returned')),
  note            text        CHECK (length(note) <= 500),
  created_by      text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  idempotency_key text        NOT NULL CHECK (length(trim(idempotency_key)) BETWEEN 8 AND 64),
  PRIMARY KEY (org_id, movement_id),
  UNIQUE (org_id, idempotency_key),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations (org_id, location_id)
);

-- Orders to suppliers. A draft is approved by a manager, then sent, then received.
CREATE TABLE purchase_orders (
  org_id      text        NOT NULL CHECK (trim(org_id) <> ''),
  po_id       integer     GENERATED ALWAYS AS IDENTITY,
  po_no       text        NOT NULL CHECK (po_no ~ '^PO-[0-9]{4,}$'),
  supplier_id integer     NOT NULL,
  location_id integer     NOT NULL,
  status      text        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent', 'received', 'cancelled')),
  note        text        CHECK (length(note) <= 500),
  created_by  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  approved_by text,
  approved_at timestamptz,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_no),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  FOREIGN KEY (org_id, location_id) REFERENCES locations (org_id, location_id),
  -- An approved order names who approved it; a draft names no one.
  CHECK ((status = 'draft') = (approved_by IS NULL) OR status = 'cancelled')
);

CREATE TABLE purchase_order_lines (
  org_id     text          NOT NULL CHECK (trim(org_id) <> ''),
  po_id      integer       NOT NULL,
  product_id integer       NOT NULL,
  qty        integer       NOT NULL CHECK (qty BETWEEN 1 AND 100000),
  -- The copy on purpose: the cost agreed on this order, which later price changes don't rewrite.
  unit_cost  numeric(10, 2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX products_supplier_idx        ON products (org_id, preferred_supplier_id);
CREATE INDEX stock_levels_location_idx    ON stock_levels (org_id, location_id);
CREATE INDEX stock_movements_product_idx  ON stock_movements (org_id, product_id, created_at);
CREATE INDEX purchase_orders_status_idx   ON purchase_orders (org_id, status, created_at);
CREATE INDEX purchase_order_lines_product ON purchase_order_lines (org_id, product_id);
-- Search by meaning over the catalog (0011's index, for the new table).
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);

-- ------------------------------------------------- 3. row-level security (0007)

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.locations', 'public.suppliers', 'public.products', 'public.stock_levels',
    'public.stock_movements', 'public.purchase_orders', 'public.purchase_order_lines'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
    EXECUTE format('REVOKE TRUNCATE ON %s FROM %I', t, current_user);
  END LOOP;
END
$$;

-- ------------------------------------------------------------ 4. privileges
--
-- Least privilege: the movement log is append-only for the Worker (no UPDATE,
-- no DELETE), stock levels are never deleted, and a purchase order is never
-- deleted (it is cancelled). Lines may be replaced while an order is a draft.
GRANT SELECT, INSERT, UPDATE ON locations, suppliers, products TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON stock_levels TO stockroom_app;
GRANT SELECT, INSERT ON stock_movements TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON purchase_orders TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON purchase_order_lines TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;

-- ------------------------------------------------------------- 5. sample data
--
-- seed_inventory_demo(org) gives a company a small, realistic stockroom: two
-- locations, three suppliers, twelve products (four of them below their
-- reorder point), opening stock and one draft purchase order. It runs as the
-- caller (no SECURITY DEFINER) with the company set for its own statements,
-- and the connector role can't run it (0007's default privileges): only the
-- owner's scripts and tests do (npm run db:seed, test/seed.ts).
-- A second run adds nothing (ON CONFLICT DO NOTHING throughout).
CREATE FUNCTION seed_inventory_demo(target_org text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  prev text := coalesce(current_setting('app.tenant_id', true), '');
  added integer;
BEGIN
  IF target_org IS NULL OR trim(target_org) = '' THEN
    RAISE EXCEPTION 'seed_inventory_demo needs a company ID';
  END IF;
  PERFORM set_config('app.tenant_id', target_org, true);

  INSERT INTO locations (org_id, name) VALUES
    (target_org, 'Main stockroom'), (target_org, 'Shop floor')
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO suppliers (org_id, name, email, lead_time_days, min_order_value) VALUES
    (target_org, 'Indus Foods',         'orders@indusfoods.example',   5, 25000),
    (target_org, 'Ravi Home Care',      'sales@ravihome.example',      7, 15000),
    (target_org, 'Margalla Beverages',  'supply@margalla.example',     3, 10000)
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id, description)
  SELECT target_org, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, s.supplier_id, p.description
  FROM (VALUES
    ('BR-5K',   'Basmati Rice 5kg',         'bag',    1650.00, 20, 40, 'Indus Foods',        'Long-grain aged basmati rice in a 5 kg bag, for biryani, pulao and everyday cooking.'),
    ('SG-1K',   'Sugar 1kg',                'pack',    145.00, 60, 120, 'Indus Foods',       'Refined white sugar in a 1 kg pack, for tea, baking and sweets.'),
    ('CO-5L',   'Cooking Oil 5L',           'bottle', 2350.00, 15, 30, 'Indus Foods',        'Vegetable cooking oil in a 5 litre bottle, for frying and everyday cooking.'),
    ('AT-10K',  'Chakki Atta 10kg',         'bag',    1180.00, 25, 50, 'Indus Foods',        'Stone-ground whole wheat flour in a 10 kg bag, for rotis, chapatis and parathas.'),
    ('BT-900',  'Black Tea 900g',           'pack',   1450.00, 30, 60, 'Indus Foods',        'Strong loose black tea leaves in a 900 g pack, for brewing doodh patti and chai.'),
    ('MJ-12',   'Mango Juice 1L x12',       'case',   2100.00, 10, 20, 'Margalla Beverages', 'Mango fruit drink, a case of twelve 1 litre packs, served chilled.'),
    ('MW-6',    'Mineral Water 1.5L x6',    'pack',    540.00, 40, 80, 'Margalla Beverages', 'Bottled drinking water, a pack of six 1.5 litre bottles.'),
    ('LD-1K',   'Laundry Detergent 1kg',    'pack',    480.00, 30, 60, 'Ravi Home Care',     'Washing powder in a 1 kg pack, for cleaning clothes by hand or in a machine.'),
    ('DL-750',  'Dishwashing Liquid 750ml', 'bottle',  390.00, 25, 50, 'Ravi Home Care',     'Lemon dish soap in a 750 ml bottle, for washing plates, pots and pans.'),
    ('BS-6',    'Bath Soap 6-pack',         'pack',    620.00, 20, 40, 'Ravi Home Care',     'Six bars of moisturising body soap for bathing.'),
    ('SH-400',  'Shampoo 400ml',            'bottle',  780.00, 20, 40, 'Ravi Home Care',     'Hair shampoo in a 400 ml bottle, for washing and conditioning hair.'),
    ('HN-500',  'Pure Honey 500g',          'jar',     950.00,  8, 16, 'Indus Foods',        'Natural pure honey in a 500 g jar, a sweetener and home remedy.')
  ) AS p(sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier, description)
  JOIN suppliers s ON s.org_id = target_org AND s.name = p.supplier
  ON CONFLICT (org_id, sku) DO NOTHING;

  -- Opening stock in the main stockroom. Four products start below their
  -- reorder point (rice, cooking oil, mango juice, shampoo), so list_low_stock
  -- has something to show.
  INSERT INTO stock_levels (org_id, product_id, location_id, on_hand)
  SELECT target_org, p.product_id, l.location_id, q.on_hand
  FROM (VALUES
    ('BR-5K', 12), ('SG-1K', 150), ('CO-5L', 9), ('AT-10K', 60), ('BT-900', 45), ('MJ-12', 4),
    ('MW-6', 90), ('LD-1K', 35), ('DL-750', 40), ('BS-6', 33), ('SH-400', 11), ('HN-500', 10)
  ) AS q(sku, on_hand)
  JOIN products p ON p.org_id = target_org AND p.sku = q.sku
  JOIN locations l ON l.org_id = target_org AND l.name = 'Main stockroom'
  ON CONFLICT (org_id, product_id, location_id) DO NOTHING;
  GET DIAGNOSTICS added = ROW_COUNT;

  -- The movement behind each opening level, so the log explains the stock.
  INSERT INTO stock_movements (org_id, product_id, location_id, qty_change, reason, note, created_by, idempotency_key)
  SELECT target_org, sl.product_id, sl.location_id, sl.on_hand, 'adjusted', 'Opening stock count', 'seed',
         'seed-opening-' || sl.product_id || '-' || sl.location_id
  FROM stock_levels sl
  WHERE sl.org_id = target_org AND sl.on_hand > 0
  ON CONFLICT (org_id, idempotency_key) DO NOTHING;

  -- One draft purchase order for the low beverages.
  INSERT INTO purchase_orders (org_id, po_no, supplier_id, location_id, status, note, created_by)
  SELECT target_org, 'PO-1001', s.supplier_id, l.location_id, 'draft', 'Restock juice before the weekend', 'seed'
  FROM suppliers s JOIN locations l ON l.org_id = s.org_id AND l.name = 'Main stockroom'
  WHERE s.org_id = target_org AND s.name = 'Margalla Beverages'
  ON CONFLICT (org_id, po_no) DO NOTHING;
  INSERT INTO purchase_order_lines (org_id, po_id, product_id, qty, unit_cost)
  SELECT target_org, po.po_id, p.product_id, p.reorder_qty, p.unit_cost
  FROM purchase_orders po JOIN products p ON p.org_id = po.org_id AND p.sku = 'MJ-12'
  WHERE po.org_id = target_org AND po.po_no = 'PO-1001'
  ON CONFLICT (org_id, po_id, product_id) DO NOTHING;

  PERFORM set_config('app.tenant_id', prev, true);
  -- How many stock levels were added (0 when the company already had them).
  RETURN added;
END;
$$;
REVOKE EXECUTE ON FUNCTION seed_inventory_demo(text) FROM PUBLIC;

-- The two sample companies of the design (NOTES.md): every fresh database has
-- them, so npm run dev and the tests have a stockroom to look at straight away.
SELECT seed_inventory_demo('org_sample_alpha');
SELECT seed_inventory_demo('org_sample_beta');
