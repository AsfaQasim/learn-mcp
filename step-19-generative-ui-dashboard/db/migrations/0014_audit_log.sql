-- Step 16: the audit log. One row per tool call: who, which tool, when, how it ended.
-- Never arguments, results, names or emails (src/audit.ts).
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

CREATE TABLE audit_log (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  audit_id    bigint      GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     text        NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z_]{1,60}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'refused', 'needs_confirmation', 'error')),
  duration_ms integer     NOT NULL CHECK (duration_ms >= 0),
  request_id  text        NOT NULL CHECK (char_length(request_id) <= 100),
  PRIMARY KEY (org_id, audit_id)
);

-- Same guard as every business table (step 06): forced row-level security, one policy for
-- all roles and commands, failing closed when no company is set.
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON audit_log FROM PUBLIC, stockroom_app, CURRENT_USER;

-- Append only: the Worker can add a row and read the company's rows, never change or delete one.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
