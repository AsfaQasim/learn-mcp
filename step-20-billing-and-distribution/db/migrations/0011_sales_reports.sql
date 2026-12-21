-- Step 13: sales reports, built by a Cloudflare Workflow (src/report-workflow.ts).
--
-- One row per start_sales_report call. The Workflow engine remembers WHERE a run is; this
-- table is what people read: who started it, how far it got, the finished report, and how it
-- ended. report_id is also the Workflow instance's ID.
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

CREATE TABLE sales_reports (
  org_id       text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  report_id    uuid        NOT NULL,
  -- The member who started it (a Better Auth user ID).
  created_by   text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  from_date    date        NOT NULL,
  to_date      date        NOT NULL,
  status       text        NOT NULL DEFAULT 'running'
               CHECK (status IN ('running', 'waiting_approval', 'published', 'refused', 'failed')),
  current_step text        NOT NULL DEFAULT 'starting' CHECK (char_length(current_step) <= 100),
  orders_read  integer     NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  -- The finished report: totals by month, product and customer.
  content      jsonb,
  -- Why the run was refused or failed, in words for the user.
  reason       text        CHECK (char_length(reason) <= 300),
  approved_by  text        CHECK (approved_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  PRIMARY KEY (org_id, report_id),
  CHECK (from_date <= to_date),
  CHECK (status NOT IN ('waiting_approval', 'published') OR content IS NOT NULL),
  CHECK ((status = 'published') = (published_at IS NOT NULL AND approved_by IS NOT NULL)),
  CHECK ((status IN ('refused', 'failed')) = (reason IS NOT NULL))
);
CREATE INDEX sales_reports_recent_idx ON sales_reports (org_id, created_at DESC);

-- Same guard as every business table (step 06): forced row-level security, one policy for
-- all roles and commands, failing closed when no company is set.
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app, CURRENT_USER;

-- The Worker starts reports and moves them along; it never deletes one.
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
