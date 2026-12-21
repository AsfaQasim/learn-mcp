-- Step 07: the tenant directory and per-company settings.
--
-- These migrations run on EVERY tenant database (the shared one and each dedicated one,
-- `npm run neon:migrate:all`), so every database has the same schema. Only the shared
-- database's `tenants` rows are ever read: it is the directory the tenant router uses.

-- Which isolation tier each company is on, and for a dedicated company, which Hyperdrive
-- binding reaches its own database. A company with no row is on the shared tier.
-- The binding name is checked against a fixed list in code (src/tenant.ts) as well.
CREATE TABLE tenants (
  org_id           text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  tier             text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database_binding text        CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,40}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company must name its database; a shared one must not.
  CHECK ((tier = 'dedicated') = (database_binding IS NOT NULL))
);

-- Each company's own settings: rules and limits without per-company code (lesson 19.11).
CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  currency                text          NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
  fiscal_year_start_month integer       NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(12,2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0 AND sales_threshold <= 1000000000),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The user who last changed them (a Better Auth user ID; for the audit trail only).
  updated_by              text          CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);

-- Same guard as every business table (step 06): forced row-level security, one policy for
-- all roles and commands, failing closed when no company is set. A company can read its
-- own directory row only, so it cannot even learn which other companies are dedicated.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.tenants', 'public.company_settings'] LOOP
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

-- The Worker reads its own tier, and reads and writes its own settings. Tiers are changed
-- only by the operator's provisioning script (scripts/provision-tenant.ts), as the owner.
GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
