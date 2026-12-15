-- 0009: each company's own settings (book lesson 19.11).
--
-- One row per company, read inside that company's transaction, so row-level
-- security keeps every company to its own row. There is no shared default
-- row: a company that hasn't saved settings yet has no row, and the tools say
-- so instead of quietly using someone else's values.
--
-- Workers KV caches a copy under org:<orgId>:settings (src/company/settings.ts).
-- This table is the source of truth: the cache is cleared on every update.
--
-- It lives in every tenant database (shared and dedicated), like every table:
-- the router decides which one a company's row is in.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY CHECK (trim(org_id) <> ''),
  -- ISO 4217 code, such as PKR or USD.
  currency                char(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts: 1 = January, 7 = July.
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order whose total is at or above this counts as a large sale.
  sales_threshold         numeric(14,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The user ID from the verified token, for the audit trail; never a name or email.
  updated_by              text          NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;

-- Read, create and change its own company's row. No DELETE: settings are
-- changed, never removed by a tool.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
