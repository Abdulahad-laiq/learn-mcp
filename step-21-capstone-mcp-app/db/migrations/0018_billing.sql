-- 0018: plans and billing (step 20).
--
-- Payment happens on Stripe's own Checkout page, outside the chat. Stripe
-- tells the server by webhook, and the server writes the company's plan here
-- (book lesson 17.9). Four tables:
--
--   plans                  the three plans and their monthly limits. A price
--                          list, the same for every company, so it has no
--                          org_id and no row policy; the connector role may
--                          only read it.
--   company_plans          each company's current plan (row-level security).
--   checkout_sessions      which company started each Stripe Checkout session
--                          (row-level security). The webhook finds the company
--                          HERE, never from Stripe metadata or anything the
--                          browser sent.
--   stripe_events          the ID of every Stripe event already processed, so
--                          a webhook delivered twice changes the plan once.
--                          Stripe's IDs, no company data, no row policy.
--
-- Billing rows always live in the SHARED database (like the tenants table),
-- whatever the company's tier, so src/db.ts reaches them with forBilling().
-- Like every migration it still runs on every tenant database, where these
-- tables simply stay empty.

CREATE TABLE plans (
  plan_id             text    PRIMARY KEY CHECK (plan_id IN ('free', 'team', 'business')),
  name                text    NOT NULL,
  -- US cents a month. 0 for free.
  price_cents         integer NOT NULL CHECK (price_cents >= 0),
  monthly_tool_calls  integer NOT NULL CHECK (monthly_tool_calls > 0),
  monthly_reports     integer NOT NULL CHECK (monthly_reports >= 0),
  monthly_import_rows integer NOT NULL CHECK (monthly_import_rows >= 0),
  max_members         integer NOT NULL CHECK (max_members > 0),
  -- The Stripe price's lookup key (scripts/stripe-setup.ts creates it), so
  -- no account-specific price ID is written down anywhere. NULL for free.
  stripe_lookup_key   text    UNIQUE
);

-- The numbers in BILLING.md. src/billing/plans.ts holds the same table for
-- the code; test/billing.test.ts checks the two agree.
INSERT INTO plans VALUES
  ('free',     'Free',     0,     500,   2,   500,    3,  NULL),
  ('team',     'Team',     2900,  5000,  20,  10000,  10, 'stockroom_team_monthly'),
  ('business', 'Business', 9900,  25000, 100, 100000, 50, 'stockroom_business_monthly');

CREATE TABLE company_plans (
  org_id                 text        PRIMARY KEY CHECK (trim(org_id) <> ''),
  plan_id                text        NOT NULL REFERENCES plans (plan_id),
  -- Stripe's subscription status, kept as is: active, trialing, past_due,
  -- canceled, unpaid, incomplete... A company counts as paid only while
  -- active or trialing (src/billing/plans.ts, effectivePlan).
  status                 text        NOT NULL CHECK (length(status) BETWEEN 1 AND 40),
  stripe_customer_id     text        CHECK (stripe_customer_id LIKE 'cus\_%'),
  stripe_subscription_id text        UNIQUE CHECK (stripe_subscription_id LIKE 'sub\_%'),
  current_period_end     timestamptz,
  -- The `created` time of the newest Stripe event applied to this row. An
  -- event created before it arrived late (Stripe doesn't promise order) and
  -- is ignored, so an old "active" can't undo a newer "canceled".
  last_event_at          timestamptz NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkout_sessions (
  session_id   text        PRIMARY KEY CHECK (session_id LIKE 'cs\_%'),
  org_id       text        NOT NULL CHECK (trim(org_id) <> ''),
  -- The plan the owner or admin chose on OUR page. The webhook applies this,
  -- not a plan named in metadata.
  plan_id      text        NOT NULL REFERENCES plans (plan_id) CHECK (plan_id <> 'free'),
  -- The verified user who started it (an owner or admin at that moment).
  created_by   text        NOT NULL CHECK (trim(created_by) <> ''),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX checkout_sessions_org ON checkout_sessions (org_id, created_at DESC);

CREATE TABLE stripe_events (
  event_id     text        PRIMARY KEY CHECK (event_id LIKE 'evt\_%'),
  type         text        NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  -- What we did with it: applied, ignored_older, ignored_type, unknown_session...
  outcome      text        NOT NULL CHECK (length(outcome) BETWEEN 1 AND 40),
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- The same forced row-level security as every other company table (0007).
ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_plans FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_plans FROM CURRENT_USER;

ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON checkout_sessions FROM CURRENT_USER;

GRANT SELECT ON plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_plans TO stockroom_app;
GRANT SELECT, INSERT ON checkout_sessions TO stockroom_app;
GRANT UPDATE (completed_at) ON checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- THE NARROW LOOKUPS. Stripe's webhook arrives with no signed-in user, so no
-- company is set and forced row-level security hides every row above. These
-- two functions run as their owner (SECURITY DEFINER, which walks around the
-- policies: lesson 19.10), so each one does exactly one thing: given an ID
-- that only Stripe and this server know, return the ONE company it belongs
-- to, or NULL. They return nothing else, take no company as input, and can't
-- list or change anything. The webhook then sets that company with the
-- step 6 helper before it touches the plan.
CREATE FUNCTION billing_org_for_checkout_session(p_session_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT org_id FROM public.checkout_sessions WHERE session_id = p_session_id
$$;

CREATE FUNCTION billing_org_for_subscription(p_subscription_id text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT org_id FROM public.company_plans WHERE stripe_subscription_id = p_subscription_id
$$;

-- Functions are not executable by default here (0007), so grant these two on purpose.
GRANT EXECUTE ON FUNCTION billing_org_for_checkout_session(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION billing_org_for_subscription(text) TO stockroom_app;
