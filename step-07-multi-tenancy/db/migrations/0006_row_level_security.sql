-- Step 07: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- Every table that holds a company's rows gets:
--   ENABLE ROW LEVEL SECURITY  the policies apply...
--   FORCE ROW LEVEL SECURITY   ...even to the table's owner, so no role we connect as skips them
--                              by accident (only a role with BYPASSRLS does, which is why the
--                              Worker's role has none).
--   one policy for ALL commands and ALL roles (TO PUBLIC):
--     USING      which existing rows a query may see, update or delete
--     WITH CHECK which new or changed rows it may write
--   both comparing org_id with the company set for the current transaction.
--
-- current_setting('app.tenant_id', true) returns NULL when no company is set, and
-- org_id = NULL is never true, so a query with no company sees nothing and writes nothing:
-- the policy fails closed. The Worker sets the company once per transaction, from the verified
-- token, with set_config('app.tenant_id', $1, true) in src/db.ts (forTenant).
--
-- After this migration, any data change made by a script must set the company the same way
-- (scripts/lib/seed.ts does), because on a branch where the owner has no BYPASSRLS the policies
-- would hide every row from it too.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
    -- Row-level security does not apply to TRUNCATE, so nobody may truncate: not the
    -- connector, not PUBLIC, and not the owner (an owner can revoke its own privilege).
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_app, CURRENT_USER', t);
  END LOOP;
END
$$;
