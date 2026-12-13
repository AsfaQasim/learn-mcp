-- 0004: third normal form (3NF), the design the tools read.
--
-- Rule: no column depends on another NON-key column; each fact is stored once,
-- in the table it describes.
-- What breaks it in the 2NF tables:
--   orders_2nf:   customer_name and customer_city depend on customer_email, which
--                 is not the key (order_no is). So a customer's city is copied onto
--                 every order, and Ali Traders ends up in two cities.
--   products_2nf: the category's name is repeated on every product, so renaming a
--                 category means editing many rows, and a category with no products
--                 cannot exist.
-- Fix: customers and categories get their own tables, and orders and products
-- point to them by key.
--
-- Multi-tenancy (book lesson 19.7): every table carries org_id, and org_id is
-- part of every primary key AND every foreign key, so a row can only ever point
-- at a row of the SAME company. Even a bug that mixed IDs could not link one
-- company's order to another company's customer: the database refuses it.
--
-- A copy on purpose: order_items.unit_price repeats a price that also lives in
-- products.list_price. That breaks 3NF deliberately: the price on an old sale
-- must stay what the customer paid, even after the catalog price changes.

CREATE TABLE categories (
  org_id      text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  category_id integer NOT NULL CHECK (category_id > 0),
  name        text    NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE customers (
  org_id      text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  customer_id integer NOT NULL CHECK (customer_id > 0),
  name        text    NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  email       text    NOT NULL CHECK (email = lower(email) AND email LIKE '%_@_%'),
  city        text    NOT NULL CHECK (length(trim(city)) BETWEEN 1 AND 100),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE products (
  org_id      text          NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  product_id  integer       NOT NULL CHECK (product_id > 0),
  sku         text          NOT NULL CHECK (sku ~ '^SKU-[0-9]{3,}$'),
  name        text          NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  category_id integer       NOT NULL,
  list_price  numeric(10,2) NOT NULL CHECK (list_price >= 0),  -- today's catalog price
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id      text    NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  order_id    integer NOT NULL CHECK (order_id > 0),
  order_no    text    NOT NULL CHECK (order_no ~ '^SO-[0-9]+$'),
  customer_id integer NOT NULL,
  order_date  date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_no),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text          NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  order_id   integer       NOT NULL,
  line_no    integer       NOT NULL CHECK (line_no > 0),
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity > 0),
  unit_price numeric(10,2) NOT NULL CHECK (unit_price >= 0),  -- the price at the time of sale (copy on purpose)
  PRIMARY KEY (org_id, order_id, line_no),
  UNIQUE (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Every query filters by company first, then by date, customer or product.
CREATE INDEX orders_org_date_idx      ON orders (org_id, order_date);
CREATE INDEX orders_org_customer_idx  ON orders (org_id, customer_id);
CREATE INDEX order_items_org_product_idx ON order_items (org_id, product_id);

-- Move the data. IDs are numbered within each company, in a stable order.

INSERT INTO categories (org_id, category_id, name)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY category)::integer, category
FROM (SELECT DISTINCT org_id, category FROM staging.products_2nf) c;

-- One row per customer. Name and city come from the customer's LATEST order:
-- the flat file disagreed with itself, and the newest row is the best evidence.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY customer_email)::integer,
       customer_name, customer_email, customer_city
FROM (
  SELECT DISTINCT ON (org_id, customer_email) org_id, customer_email, customer_name, customer_city
  FROM staging.orders_2nf
  ORDER BY org_id, customer_email, order_date DESC, order_no DESC
) latest;

-- list_price is today's catalog price: the price on the product's latest sale.
INSERT INTO products (org_id, product_id, sku, name, category_id, list_price)
SELECT p.org_id, p.product_id, 'SKU-' || lpad(p.product_id::text, 3, '0'), p.product_name, c.category_id, p.list_price
FROM (
  SELECT pr.org_id, pr.product_name, pr.category,
         row_number() OVER (PARTITION BY pr.org_id ORDER BY pr.product_name)::integer AS product_id,
         (SELECT l.unit_price
            FROM staging.order_lines_2nf l
            JOIN staging.orders_2nf o ON o.org_id = l.org_id AND o.order_no = l.order_no
           WHERE l.org_id = pr.org_id AND l.product_name = pr.product_name
           ORDER BY o.order_date DESC, o.order_no DESC
           LIMIT 1) AS list_price
  FROM staging.products_2nf pr
) p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.category;

INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
SELECT o.org_id, row_number() OVER (PARTITION BY o.org_id ORDER BY o.order_date, o.order_no)::integer,
       o.order_no, cu.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers cu ON cu.org_id = o.org_id AND cu.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN orders o   ON o.org_id = l.org_id AND o.order_no = l.order_no
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;

-- Now possible, and impossible in the flat file (the insert anomaly): two new
-- catalog products that nobody has bought yet.
INSERT INTO products (org_id, product_id, sku, name, category_id, list_price)
SELECT 'demo-stockroom', n.next_id + v.k, 'SKU-' || lpad((n.next_id + v.k)::text, 3, '0'), v.name, c.category_id, v.price
FROM (VALUES (0, 'Olive Oil 500ml', 'Oils & Ghee', 1890.00), (1, 'Dishwashing Liquid 1L', 'Cleaning', 640.00)) AS v(k, name, category, price)
JOIN categories c ON c.org_id = 'demo-stockroom' AND c.name = v.category
CROSS JOIN (SELECT COALESCE(max(product_id), 0) + 1 AS next_id FROM products WHERE org_id = 'demo-stockroom') n;
