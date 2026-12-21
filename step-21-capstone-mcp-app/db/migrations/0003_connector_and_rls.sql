-- Step 21: the role the Worker connects as, and row-level security on every table.
--
-- The owner (neondb_owner) runs these migrations and may skip policies, so the Worker never uses
-- it. stockroom_app can only do what is granted below. A role made in Neon's console would get
-- BYPASSRLS, which is why it is made here, in SQL. It starts without a password:
-- scripts/set-connector-password.ts gives it one.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
  END IF;
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    RAISE EXCEPTION 'stockroom_app is a superuser: refusing to continue (it would skip every policy)';
  END IF;
END
$$;
ALTER ROLE stockroom_app NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- FORCE: the policies apply to the tables' owner as well. With no company set,
-- current_setting(..., true) is NULL, and org_id = NULL is never true: no rows at all.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'purchase_orders', 'purchase_order_lines', 'stock_movements', 'company_settings', 'company_playbooks', 'audit_log'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- TRUNCATE does not look at policies, so nobody may use it.
    EXECUTE format('REVOKE TRUNCATE ON public.%I FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;

-- What the tools need, and nothing else. No DELETE anywhere: orders are cancelled, not deleted.
GRANT SELECT, INSERT ON suppliers, products, purchase_orders, purchase_order_lines, stock_movements, audit_log TO stockroom_app;
-- An order can change its status. Its supplier, lines, note and author can not.
GRANT UPDATE (status, decided_by, decided_at, received_by, received_at) ON purchase_orders TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings, company_playbooks TO stockroom_app;
