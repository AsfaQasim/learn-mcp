-- Step 12: bulk order imports, processed in the background by a Cloudflare Queue consumer.
--
--   order_imports      one row per bulk_import_orders call: who started it, how many rows,
--                      and whether it is still running, finished or was refused.
--   order_import_rows  one row per CSV row that has been dealt with, and how it ended.
--
-- Queues deliver a message AT LEAST once, so the same batch can arrive twice. The primary key
-- of order_import_rows (company, import, row number) is what makes a repeat harmless: the
-- consumer claims the row here and inserts the order in the SAME transaction, so a row that
-- is already claimed never becomes a second order.
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

CREATE TABLE order_imports (
  org_id         text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id      uuid        NOT NULL,
  -- The admin who started it (a Better Auth user ID). Only they can read its status.
  created_by     text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  status         text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused')),
  -- Set only when the consumer stopped the import (for example, the user was removed).
  refused_reason text        CHECK (char_length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'refused') = (refused_reason IS NOT NULL)),
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE INDEX order_imports_user_idx ON order_imports (org_id, created_by, created_at DESC);

CREATE TABLE order_import_rows (
  org_id    text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  import_id uuid    NOT NULL,
  -- 1 is the first row under the CSV header.
  row_no    integer NOT NULL CHECK (row_no BETWEEN 1 AND 500),
  status    text    NOT NULL CHECK (status IN ('done', 'failed')),
  -- The order the row became, or why it did not become one.
  order_no  text    CHECK (order_no ~ '^SO-[0-9]+$'),
  reason    text    CHECK (char_length(reason) <= 300),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES order_imports (org_id, import_id),
  CHECK ((status = 'done') = (order_no IS NOT NULL)),
  CHECK ((status = 'failed') = (reason IS NOT NULL))
);

-- Same guard as every business table (step 06): forced row-level security, one policy for
-- all roles and commands, failing closed when no company is set.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.order_imports', 'public.order_import_rows'] LOOP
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

-- The Worker starts imports and finishes them; a row's outcome, once written, never changes.
GRANT SELECT, INSERT, UPDATE ON order_imports TO stockroom_app;
GRANT SELECT, INSERT ON order_import_rows TO stockroom_app;
