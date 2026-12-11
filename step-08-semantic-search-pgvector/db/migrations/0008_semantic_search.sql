-- Step 08: search by meaning with pgvector, in the same tables and under the same
-- row-level security as every other business row (no separate vector database).
--
-- policy_documents   one row per company document (discounts, returns, credit terms)
-- policy_passages    one row per numbered rule: its text and its embedding, so a search
--                    can cite "document returns, line 3"
-- products           a plain one-sentence description, and its embedding, for find_products
--
-- Embeddings come from bge-m3 on Workers AI: 1,024 numbers each. A question and the
-- passages must be embedded by the SAME model, or their distances mean nothing.
-- Applied to every tenant database (shared and dedicated) by `npm run neon:migrate`.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE policy_documents (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,40}$'),
  title       text        NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 120),
  version     integer     NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
  org_id      text         NOT NULL,
  document_id text         NOT NULL,
  line        integer      NOT NULL CHECK (line > 0),
  content     text         NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- The company is part of the foreign key too (step 5's rule), and replacing a document
  -- removes its old passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE products ADD COLUMN description text CHECK (description IS NULL OR length(trim(description)) BETWEEN 1 AND 300);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- HNSW indexes for cosine distance. At a few hundred rows a sequential scan is as fast
-- (see NOTES.md for EXPLAIN); the index starts to matter at tens of thousands of rows.
CREATE INDEX policy_passages_embedding_idx ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_idx ON products USING hnsw (description_embedding vector_cosine_ops);

-- Forced row-level security, exactly as in step 06.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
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

-- Searches read; add_policy_document replaces a document (delete + insert, one transaction).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;

-- One plain sentence per sample product, for the demo company. Written as the demo company
-- (the migration sets the company for its own transaction, like every script under RLS).
-- Seeded companies get these with the rest of the demo data; `npm run embed` embeds them.
SELECT set_config('app.tenant_id', 'demo-stockroom', true);
UPDATE products p SET description = v.description
FROM (VALUES
  ('Basmati Rice 5kg',       'Long-grain aromatic basmati rice for biryani and pulao, in a 5 kg family bag.'),
  ('Sella Rice 5kg',         'Parboiled sella rice that stays firm and separate when cooked in bulk for restaurants.'),
  ('Chakki Atta 10kg',       'Stone-ground whole wheat flour for soft rotis and chapatis, in a 10 kg sack.'),
  ('Red Lentils 1kg',        'Split red lentils (masoor daal) that cook quickly into a thick everyday daal.'),
  ('Cooking Oil 1L',         'Light refined vegetable cooking oil for everyday frying and sauteing.'),
  ('Banaspati Ghee 1kg',     'Vegetable ghee with a rich taste for parathas, halwa and deep frying.'),
  ('Canola Oil 5L',          'Heart-friendly canola oil low in saturated fat, in a 5 litre can for kitchens.'),
  ('Black Tea 950g',         'Strong loose black tea leaves for doodh patti and karak chai.'),
  ('Green Tea 30 bags',      'Light green tea in 30 individually wrapped bags, a caffeine-light drink after meals.'),
  ('Mango Juice 1L',         'Sweet mango fruit drink in a one litre carton, served chilled.'),
  ('Mineral Water 1.5L x6',  'Six bottles of purified mineral drinking water, 1.5 litres each.'),
  ('Salted Crisps 70g x12',  'Twelve packs of crunchy salted potato chips for snacking.'),
  ('Chocolate Biscuits x12', 'Twelve packs of chocolate cream sandwich biscuits for tea time and lunch boxes.'),
  ('Roasted Peanuts 500g',   'Dry-roasted salted peanuts, a protein-rich snack in a resealable bag.'),
  ('Laundry Powder 2kg',     'Washing powder that removes tough stains from clothes in machines and by hand.'),
  ('Floor Cleaner 1L',       'Disinfectant floor cleaner that kills germs and leaves tiles fresh.'),
  ('Dish Soap Bar x6',       'Six dishwashing bars that cut grease from pots, pans and plates.'),
  ('Bleach 1L',              'Chlorine bleach for whitening fabrics and disinfecting bathrooms.'),
  ('Bath Soap x4',           'Four moisturising bath soap bars for daily skin care.'),
  ('Shampoo 400ml',          'Anti-dandruff shampoo for clean, soft hair, in a 400 ml bottle.'),
  ('Toothpaste 150g',        'Fluoride toothpaste that protects teeth against cavities and freshens breath.'),
  ('Hand Wash 500ml',        'Antibacterial liquid hand wash in a pump bottle for kitchens and washrooms.'),
  ('Pink Salt 800g',         'Natural Himalayan pink rock salt, finely ground for cooking and the table.'),
  ('Olive Oil 500ml',        'Extra virgin olive oil for salads and light cooking, in a glass bottle.'),
  ('Dishwashing Liquid 1L',  'Concentrated dishwashing liquid that removes grease with a few drops.')
) AS v(name, description)
WHERE p.org_id = 'demo-stockroom' AND p.name = v.name;
