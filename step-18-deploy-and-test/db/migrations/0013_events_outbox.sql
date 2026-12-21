-- Step 15: business events, written by the same transaction as the change that caused them
-- (the transactional outbox pattern).
--
-- An order and its event commit together or not at all, so a rolled-back order never sends an
-- event and a saved order never loses one. Publishing happens later, from this table, through
-- a queue (src/event-delivery.ts).
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

-- The month's sales total the company wants to hear about. NULL: no such event.
ALTER TABLE company_settings
  ADD COLUMN monthly_sales_threshold numeric(14,2) CHECK (monthly_sales_threshold > 0);

CREATE TABLE events_outbox (
  org_id       text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- 1, 2, 3... per company, given out under the company's order lock. So the numbers follow
  -- commit order, a reader that has seen 7 has seen everything before it, and one company's
  -- numbers say nothing about another company's business.
  seq          integer     NOT NULL CHECK (seq > 0),
  event_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- What makes the event unique, for example order:SO-12 or threshold:2026-12:500000.
  dedupe_key   text        NOT NULL CHECK (char_length(dedupe_key) <= 120),
  data         jsonb       NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- When the event was handed to the queue for every subscriber; NULL until then.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  UNIQUE (org_id, dedupe_key)
);
CREATE INDEX events_outbox_unpublished_idx ON events_outbox (org_id, seq) WHERE published_at IS NULL;

-- Same guard as every business table (step 06): forced row-level security, one policy for
-- all roles and commands, failing closed when no company is set.
ALTER TABLE events_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE events_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events_outbox AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON events_outbox FROM PUBLIC, stockroom_app, CURRENT_USER;

-- The Worker adds events and marks them published. It never rewrites or deletes one.
GRANT SELECT, INSERT, UPDATE (published_at) ON events_outbox TO stockroom_app;
