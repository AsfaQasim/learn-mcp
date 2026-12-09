-- Step 07: the connector role, the only role the Worker connects as (through Hyperdrive).
--
-- Two roles, two jobs:
--   neondb_owner   owns the tables and runs these migrations. On Neon it is a member of
--                  neon_superuser and has BYPASSRLS, so the Worker must NEVER use it.
--   stockroom_app  reads and writes business rows, nothing else: it cannot create, alter or
--                  drop anything, it has no BYPASSRLS, and it inherits no other role's rights.
--
-- The role is created here, in SQL, and not in the Neon console: a role made in the console
-- or API joins neon_superuser and gets BYPASSRLS, which would skip every policy in 0006.
--
-- Roles belong to the whole Neon branch, not to one database, so creation is idempotent
-- (each test run creates a fresh database on the same branch and runs this file again).
-- The role starts NOLOGIN: scripts/set-connector-password.ts turns on LOGIN with a random
-- password that is written only to the git-ignored .env.neon, never to git.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

-- Re-assert the attributes even if the role already existed, so a role someone changed by
-- hand is put back to least privilege. (LOGIN and the password are left as they are.)
-- SUPERUSER is checked, not altered: since Postgres 16 only a superuser may even name that
-- attribute in ALTER ROLE, and neondb_owner is not one. A superuser connector fails closed.
DO $$
BEGIN
  IF (SELECT rolsuper FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    RAISE EXCEPTION 'stockroom_app is a superuser: refusing to continue (it would skip every policy)';
  END IF;
END
$$;
ALTER ROLE stockroom_app NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT NOBYPASSRLS;

-- Nobody but the owner may create objects in these schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Reference data and history: read only.
GRANT SELECT ON categories, customers, products TO stockroom_app;
-- create_order writes new orders and their lines. No UPDATE or DELETE: no tool needs them.
GRANT SELECT, INSERT ON orders, order_items TO stockroom_app;
-- compare_designs and describe_schema read the step 5 staging tables.
GRANT SELECT ON staging.flat_sales, staging.sales_1nf, staging.orders_2nf, staging.products_2nf, staging.order_lines_2nf
  TO stockroom_app;
-- schema_migrations is deliberately not granted: the Worker has no reason to read it.
