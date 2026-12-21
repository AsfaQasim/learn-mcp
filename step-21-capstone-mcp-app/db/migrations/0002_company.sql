-- Step 21: what belongs to a company and not to its stock: settings, playbook, audit log.

CREATE TABLE company_settings (
  org_id      text          PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  currency    text          NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
  -- The most that one purchase order may be worth. 0: no limit.
  order_limit numeric(12,2) NOT NULL DEFAULT 0 CHECK (order_limit >= 0),
  updated_at  timestamptz   NOT NULL DEFAULT now(),
  updated_by  text          CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$')
);

-- Each company's own rules, behind its company-playbook skill: lists of short strings.
CREATE TABLE company_playbooks (
  org_id         text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  reorder_rules  jsonb       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(reorder_rules) = 'array' AND jsonb_array_length(reorder_rules) <= 15),
  approval_steps jsonb       NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(approval_steps) = 'array' AND jsonb_array_length(approval_steps) <= 10),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     text        CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  CHECK (octet_length(reorder_rules::text) + octet_length(approval_steps::text) <= 12000)
);

-- One row for each tool call: who, which tool, when, how it ended. Never arguments or results.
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
