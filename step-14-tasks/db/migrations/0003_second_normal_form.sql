-- 0003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on the
-- WHOLE key, not on part of it.
-- What breaks it in staging.sales_1nf, whose key is (org_id, order_no, product_name):
--   order_date, customer_name, customer_email, customer_city depend only on order_no;
--   category depends only on product_name.
-- Only quantity, unit_price and line_no depend on the whole key (this product in this order).
--
-- Fix: one table per part of the key.
--   orders_2nf       key (org_id, order_no)                  the order's facts
--   products_2nf     key (org_id, product_name)              the product's facts
--   order_lines_2nf  key (org_id, order_no, product_name)    facts about the pair
--
-- SELECT DISTINCT doubles as a check: if one order had two different dates or
-- customers on its lines, it would give two rows and the primary key would
-- stop the migration. The same holds for a product with two categories.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_no       text NOT NULL,
  order_date     date NOT NULL,
  customer_email text NOT NULL,
  customer_name  text NOT NULL,
  customer_city  text NOT NULL,   -- still repeated per order: 3NF moves it
  PRIMARY KEY (org_id, order_no)
);

INSERT INTO staging.orders_2nf (org_id, order_no, order_date, customer_email, customer_name, customer_city)
SELECT DISTINCT org_id, order_no, order_date, customer_email, customer_name, customer_city
FROM staging.sales_1nf;

CREATE TABLE staging.products_2nf (
  org_id       text NOT NULL,
  product_name text NOT NULL,
  category     text NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf (org_id, product_name, category)
SELECT DISTINCT org_id, product_name, category
FROM staging.sales_1nf;

CREATE TABLE staging.order_lines_2nf (
  org_id       text          NOT NULL,
  order_no     text          NOT NULL,
  product_name text          NOT NULL,
  line_no      integer       NOT NULL,
  quantity     integer       NOT NULL CHECK (quantity > 0),
  unit_price   numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_no, product_name),
  FOREIGN KEY (org_id, order_no) REFERENCES staging.orders_2nf (org_id, order_no),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_lines_2nf (org_id, order_no, product_name, line_no, quantity, unit_price)
SELECT org_id, order_no, product_name, line_no, quantity, unit_price
FROM staging.sales_1nf;
