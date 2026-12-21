-- Step 10: each company's playbook, the settings behind its company-playbook skill.
--
-- A company admin sets them with the admin-only update_company_playbook tool, and the server
-- renders them into the skill as QUOTED DATA (src/playbook.ts), never as instructions.
-- Stored as JSON arrays of short strings; the tool's Zod schema is the main gate, and these
-- CHECKs are the backstop if anything else ever writes the table.
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

CREATE TABLE company_playbooks (
  org_id        text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- [{ "metric": "...", "target": "..." }], at most 10
  sales_targets jsonb       NOT NULL DEFAULT '[]'::jsonb
                CHECK (jsonb_typeof(sales_targets) = 'array' AND jsonb_array_length(sales_targets) <= 10),
  -- [{ "term": "...", "meaning": "..." }], at most 20
  product_terms jsonb       NOT NULL DEFAULT '[]'::jsonb
                CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 20),
  -- ["...", "..."], at most 10, in order
  signoff_steps jsonb       NOT NULL DEFAULT '[]'::jsonb
                CHECK (jsonb_typeof(signoff_steps) = 'array' AND jsonb_array_length(signoff_steps) <= 10),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it (a Better Auth user ID; for the audit trail only).
  updated_by    text        CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The whole playbook stays small, so the skill stays small in the model's context.
  CHECK (octet_length(sales_targets::text) + octet_length(product_terms::text) + octet_length(signoff_steps::text) <= 16000)
);

-- Same guard as every business table (step 06): forced row-level security, one policy for
-- all roles and commands, failing closed when no company is set.
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
-- Row-level security does not apply to TRUNCATE, so nobody may truncate it.
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app, CURRENT_USER;

-- The Worker reads the playbook for the skill and upserts it for update_company_playbook.
-- No DELETE: clearing a section stores an empty list.
GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
