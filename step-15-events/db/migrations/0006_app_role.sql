-- 0006: the least-privilege role the Worker connects as.
--
-- Two roles, two jobs:
--   * the OWNER role (neondb_owner) runs migrations and seed scripts. It owns
--     the tables, so it can change the schema. Only scripts on your machine
--     ever use it; the Worker never holds its connection string.
--   * stockroom_app, created here, is the CONNECTOR role the Worker uses
--     (through Hyperdrive). It can read and write the business rows and
--     nothing else: no CREATE/ALTER/DROP, no TRUNCATE, no migration table.
--
-- Why a migration and not the Neon console or API: a role created there is
-- made a member of neon_superuser, which carries BYPASSRLS, and BYPASSRLS
-- skips every row-level security policy (step 6, migration 0007). A role made
-- with CREATE ROLE ... NOBYPASSRLS here is subject to every policy. The test
-- in test/app-role.test.ts reads rolbypassrls and fails if that ever changes.
--
-- A migration can't hold a password (it would sit in git). The role is
-- created with no password, so nobody can log in as it yet. Set one with
-- `npm run db:app-role` (scripts/app-role.ts), which generates a random one.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN
      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

-- Nobody but the owner creates objects in public (PostgreSQL 15+ already
-- does this; saying it keeps the file honest on any version).
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Read and write the business tables, listed one by one. Not "ALL TABLES":
-- that would also hand over schema_migrations, the runner's own record.
-- Not TRUNCATE (row-level security does not apply to TRUNCATE), not
-- REFERENCES or TRIGGER. A table added later gets its own GRANT in its own
-- migration, so access to new data is always a decision, never a default.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, customers, products, orders, order_items
  TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;

-- describe_schema and compare_designs read the step 5 staging tables: read only.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_app;

-- Functions are executable by everyone unless revoked. copy_demo_sales is a
-- setup tool for the owner's seed script; the Worker must never call it.
REVOKE EXECUTE ON FUNCTION staging.copy_demo_sales(text) FROM PUBLIC;
