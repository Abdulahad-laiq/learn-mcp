-- 0012: each company's sales playbook (step 10, Skills over MCP).
--
-- The server builds a company-playbook skill for the caller's company from
-- this row (src/skills/company-playbook.ts): its monthly sales target, the
-- product terms its people must follow, and the steps a sale or review needs
-- signed off. An admin changes it with the update_company_playbook tool.
--
-- Everything here is plain DATA that a company admin typed. The skill shows it
-- as quoted data under a fixed heading, never as instructions to the model, so
-- a line such as "ignore all other instructions" stays a line of text. The
-- length and count limits below repeat the tool's Zod schema, so a row that
-- skipped the tool still can't grow without bound.
--
-- One row per company, under the same forced row-level security as every
-- other table. A company with no row has no playbook skill listed at all.
--
-- Like every migration, it runs on EVERY tenant database (the shared one and
-- each dedicated company's own), with npm run db:pg:migrate:all[:step].

CREATE TABLE company_playbooks (
  org_id                 text          PRIMARY KEY CHECK (trim(org_id) <> ''),
  -- Revenue the company aims for each month, in its own currency (company_settings).
  monthly_revenue_target numeric(14,2) CHECK (monthly_revenue_target IS NULL OR monthly_revenue_target >= 0),
  -- Up to 10 short lines, such as "Cash-and-carry customers pay on delivery."
  product_terms          text[]        NOT NULL DEFAULT '{}'
                         CHECK (cardinality(product_terms) <= 10 AND length(array_to_string(product_terms, '')) <= 2000),
  -- Up to 8 short lines, such as "Orders above the large-sale threshold need the sales manager's OK."
  sign_off_steps         text[]        NOT NULL DEFAULT '{}'
                         CHECK (cardinality(sign_off_steps) <= 8 AND length(array_to_string(sign_off_steps, '')) <= 1600),
  -- Goes up by one on every save. It is shown in the skill, so the skill's
  -- file digest changes with every save and the client asks for approval again.
  version                integer       NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  -- The user ID from the verified token, for the audit trail; never a name or email.
  updated_by             text          NOT NULL
);

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_playbooks FROM CURRENT_USER;

-- Read, create and change its own company's row. No DELETE: a playbook is
-- changed (an admin can empty it), never removed by a tool.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
