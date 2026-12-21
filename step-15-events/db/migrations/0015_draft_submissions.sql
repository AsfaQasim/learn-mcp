-- A durable identity for draft submissions. The order and this receipt commit together.
-- The company-scoped primary key makes retries safe across Worker restarts and lost replies.
CREATE TABLE draft_submissions (
  org_id text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  draft_id uuid NOT NULL,
  draft_version integer NOT NULL CHECK (draft_version > 0),
  order_no text NOT NULL,
  PRIMARY KEY (org_id, draft_id)
);
ALTER TABLE draft_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE draft_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON draft_submissions AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON draft_submissions FROM PUBLIC, stockroom_app, CURRENT_USER;
GRANT SELECT, INSERT ON draft_submissions TO stockroom_app;
