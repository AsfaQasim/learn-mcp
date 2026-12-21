-- Step 20: plans, each company's plan, and what Stripe told us about it.
--
-- Runs on EVERY tenant database, like every migration. Only the SHARED database's billing rows
-- are used (as with `tenants`, 0007): Stripe's webhook arrives before we know the company, so
-- its record cannot sit in a database that only the company's name leads to.

-- The price list. It is the same for everybody and belongs to no company, so it has no org_id.
-- The Worker can read it and cannot change it: a new price is a new migration.
CREATE TABLE plans (
  plan_id           text          PRIMARY KEY CHECK (plan_id ~ '^[a-z]{2,20}$'),
  name              text          NOT NULL,
  position          integer       NOT NULL UNIQUE,
  price_usd         numeric(8,2)  NOT NULL CHECK (price_usd >= 0),
  -- The name of the price in Stripe (a lookup key), so test and live mode need no IDs here.
  stripe_lookup_key text          UNIQUE,
  monthly_units     integer       NOT NULL CHECK (monthly_units > 0),
  report_months_max integer       NOT NULL CHECK (report_months_max > 0),
  import_rows_max   integer       NOT NULL CHECK (import_rows_max > 0),
  CHECK ((price_usd = 0) = (stripe_lookup_key IS NULL))
);
INSERT INTO plans (plan_id, name, position, price_usd, stripe_lookup_key, monthly_units, report_months_max, import_rows_max) VALUES
  ('free', 'Free', 1,  0, NULL,                        300, 12,  50),
  ('pro',  'Pro',  2, 19, 'stockroom_pro_monthly',   5000, 24, 200),
  ('team', 'Team', 3, 79, 'stockroom_team_monthly', 25000, 60, 500);
GRANT SELECT ON plans TO stockroom_app;

-- Which plan a company has. No row means Free.
CREATE TABLE company_plans (
  org_id          text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  plan_id         text        NOT NULL DEFAULT 'free' REFERENCES plans (plan_id),
  customer_id     text        CHECK (char_length(customer_id) <= 255),
  subscription_id text        CHECK (char_length(subscription_id) <= 255),
  -- When Stripe created the newest event applied here. An older one must not undo it.
  last_event_at   timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session this server created, and for which company. The webhook finds the
-- company HERE, never in anything the event says about itself.
CREATE TABLE checkout_sessions (
  org_id          text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  session_id      text        NOT NULL CHECK (char_length(session_id) <= 255),
  plan_id         text        NOT NULL REFERENCES plans (plan_id),
  created_by      text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- Known once Stripe says the checkout is complete; later events name only the subscription.
  subscription_id text        CHECK (char_length(subscription_id) <= 255),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, session_id)
);
-- A Stripe ID belongs to one company for good.
CREATE UNIQUE INDEX checkout_sessions_session_idx ON checkout_sessions (session_id);
CREATE UNIQUE INDEX checkout_sessions_subscription_idx ON checkout_sessions (subscription_id);

-- Stripe delivers an event at least once, so each one leaves a receipt.
CREATE TABLE billing_events (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_id    text        NOT NULL CHECK (char_length(event_id) <= 255),
  type        text        NOT NULL CHECK (char_length(type) <= 100),
  created_at  timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

-- Same guard as every business table (step 06): forced row-level security, one policy for all
-- roles and commands, failing closed when no company is set.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.company_plans', 'public.checkout_sessions', 'public.billing_events'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON company_plans, checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON billing_events TO stockroom_app;

-- THE ONE NARROW LOOKUP. A webhook comes with no signed-in user, so no company is set and
-- forced row-level security hides every record above. This function answers exactly one
-- question: "for which company did we create this Stripe session or subscription?" It takes an
-- ID that only Stripe and we know, returns one company ID or nothing, and can list nothing.
-- It runs as the owner, which on Neon may read past the policies (0005). It lives in a schema of
-- its own, so the rule "no SECURITY DEFINER function beside the business tables" still holds.
CREATE SCHEMA billing;
REVOKE ALL ON SCHEMA billing FROM PUBLIC;
GRANT USAGE ON SCHEMA billing TO stockroom_app;

CREATE FUNCTION billing.company_of(stripe_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
  AS $$ SELECT s.org_id FROM public.checkout_sessions s WHERE s.session_id = stripe_id OR s.subscription_id = stripe_id LIMIT 1 $$;
REVOKE ALL ON FUNCTION billing.company_of(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing.company_of(text) TO stockroom_app;
