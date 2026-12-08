-- 0002: first normal form (1NF).
--
-- Rule: every cell holds ONE value, and there are no repeating groups.
-- What breaks it in staging.flat_sales: product_name, category, quantity and
-- unit_price sometimes hold a list ("Basmati Rice 5kg, Cooking Oil 1L").
--
-- Fix: split each list into one row per product, give every row a real key,
-- and give every column a real type (integer quantity, numeric price).
-- The key is (org_id, order_no, product_name): a product appears once per order.
--
-- While splitting, the values are also cleaned: spaces trimmed, emails in
-- lower case, and the two spellings of the same rice made one. The row
-- still repeats customer and product facts: 2NF and 3NF deal with that.

CREATE TABLE staging.sales_1nf (
  org_id         text          NOT NULL,
  order_no       text          NOT NULL,
  product_name   text          NOT NULL,
  line_no        integer       NOT NULL CHECK (line_no > 0),
  order_date     date          NOT NULL,
  customer_name  text          NOT NULL,
  customer_email text          NOT NULL,
  customer_city  text          NOT NULL,
  category       text          NOT NULL,
  quantity       integer       NOT NULL CHECK (quantity > 0),
  unit_price     numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name)
);

-- unnest() with several arrays walks them side by side, so the 2nd product
-- gets the 2nd category, quantity and price. If the lists ever had different
-- lengths, a NULL would appear and the NOT NULL constraints would stop the migration.
INSERT INTO staging.sales_1nf
  (org_id, order_no, product_name, line_no, order_date, customer_name, customer_email,
   customer_city, category, quantity, unit_price)
SELECT f.org_id,
       f.order_no,
       CASE trim(v.product_name) WHEN 'Basmati Rice 5 kg' THEN 'Basmati Rice 5kg' ELSE trim(v.product_name) END,
       row_number() OVER (PARTITION BY f.org_id, f.order_no ORDER BY f.row_id, v.n)::integer,
       f.order_date,
       trim(f.customer_name),
       lower(trim(f.customer_email)),
       trim(f.customer_city),
       trim(v.category),
       trim(v.quantity)::integer,
       trim(v.unit_price)::numeric(10,2)
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ','),
  string_to_array(f.category, ','),
  string_to_array(f.quantity, ','),
  string_to_array(f.unit_price, ',')
) WITH ORDINALITY AS v(product_name, category, quantity, unit_price, n);
