-- 0008: the tenants table, the directory the tenant router reads.
--
-- One row per company that is NOT on the default tier: which tier it is on,
-- and for the enterprise ("dedicated") tier, the name of the Worker's
-- Hyperdrive binding that reaches its own Neon database (TENANCY.md).
-- A company with no row is on the shared tier: every company starts there
-- (book lesson 19.7), so sign-up never has to write here.
--
-- The router reads it from the SHARED database only. Every tenant database
-- gets the same numbered migrations, so a dedicated database has this table
-- too, always empty and never read.
--
-- Only the owner writes it (scripts/set-tenant-tier.ts, a reviewed operator
-- step, never a tool). The connector role may read just the caller's own row:
-- row-level security below, with the company set for the transaction.

CREATE TABLE tenants (
  org_id           text        PRIMARY KEY CHECK (trim(org_id) <> ''),
  tier             text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  -- The binding name in wrangler.jsonc, never a connection string: secrets
  -- don't belong in a table, and the binding is fixed at deploy time.
  database_binding text        CHECK (database_binding ~ '^HYPERDRIVE_TENANT_[A-Z0-9_]+$'),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company must name its database; a shared one must not.
  CONSTRAINT tenants_binding_matches_tier CHECK ((tier = 'dedicated') = (database_binding IS NOT NULL))
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON tenants FROM CURRENT_USER;

-- Read only: a request may learn its own company's route, never change it.
GRANT SELECT ON tenants TO stockroom_app;
