-- Step 14: a report can wait for its starter's confirmation, and can be cancelled.
--
--   waiting_confirmation  the window covers more than a year: expected_orders holds the size
--                         the person is asked to confirm (an MCP task in input_required)
--   cancelled             stopped before it was finished, with the reason in words
--
-- Runs on EVERY tenant database (shared and dedicated), like every migration.

ALTER TABLE sales_reports ADD COLUMN expected_orders integer CHECK (expected_orders >= 0);

-- The two checks that list every status (step 13) are replaced. They are found by what they
-- say, because Postgres chose their names.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'sales_reports'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%refused%'
  LOOP
    EXECUTE format('ALTER TABLE sales_reports DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_status_known
    CHECK (status IN ('running', 'waiting_confirmation', 'waiting_approval', 'published', 'refused', 'failed', 'cancelled')),
  ADD CONSTRAINT sales_reports_reason_when_stopped
    CHECK ((status IN ('refused', 'failed', 'cancelled')) = (reason IS NOT NULL)),
  ADD CONSTRAINT sales_reports_size_when_asking
    CHECK (status <> 'waiting_confirmation' OR expected_orders IS NOT NULL);
