-- 0001: the flat spreadsheet, exactly as Stockroom's customers send it.
--
-- One row per order line, and every row repeats the customer's name, email
-- and city and the product's name, category and price. A few rows put several
-- products in one cell ("Rice, Oil"), the way people type into a spreadsheet.
-- Quantity and price are text, as a spreadsheet import gives them.
--
-- This table deliberately has NO keys between facts and almost no
-- constraints: it is the "before" picture that 0002 to 0004 normalize.
-- The data is synthetic and deterministic (no random()), so every database
-- built from these migrations holds exactly the same rows.
-- It belongs to the demo company 'demo-stockroom'; scripts/seed-company.ts
-- copies it into a real company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  org_id         text    NOT NULL,      -- the company that sent the file
  row_id         integer NOT NULL,      -- the spreadsheet's row number
  order_no       text,
  order_date     date,
  customer_name  text,
  customer_email text,
  customer_city  text,
  product_name   text,                  -- sometimes "A, B, C" (several products)
  category       text,                  -- same, one per product
  quantity       text,                  -- same, one per product
  unit_price     text,                  -- same, one per product
  PRIMARY KEY (org_id, row_id)          -- row 7 of one company's file, not a business key
);

WITH customers (c, name, email, city) AS (
  VALUES
    (1,  'Ali Traders',            'orders@alitraders.example',       'Hyderabad'),
    (2,  'Karachi Foods',          'buying@karachifoods.example',     'Karachi'),
    (3,  'Lahore Mart',            'purchase@lahoremart.example',     'Lahore'),
    (4,  'Capital Grocers',        'info@capitalgrocers.example',     'Islamabad'),
    (5,  'Pindi Wholesale',        'sales@pindiwholesale.example',    'Rawalpindi'),
    (6,  'Faisal Stores',          'faisal@faisalstores.example',     'Faisalabad'),
    (7,  'Multan Supply Co',       'orders@multansupply.example',     'Multan'),
    (8,  'Khyber Distributors',    'ops@khyberdist.example',          'Peshawar'),
    (9,  'Quetta Fresh',           'hello@quettafresh.example',       'Quetta'),
    (10, 'Sialkot Superstore',     'buy@sialkotsuper.example',        'Sialkot'),
    (11, 'Clifton Corner Shop',    'clifton@cornershop.example',      'Karachi'),
    (12, 'Gulberg General Store',  'gulberg@generalstore.example',    'Lahore'),
    (13, 'Blue Area Mart',         'bluearea@mart.example',           'Islamabad'),
    (14, 'Saddar Retail',          'saddar@retail.example',           'Rawalpindi'),
    (15, 'Clock Tower Traders',    'clocktower@traders.example',      'Faisalabad'),
    (16, 'Hussain Agahi Grocers',  'hussain@agahigrocers.example',    'Multan'),
    (17, 'University Road Store',  'uniroad@store.example',           'Peshawar'),
    (18, 'Jinnah Road Wholesale',  'jinnahroad@wholesale.example',    'Quetta'),
    (19, 'Latifabad Mart',         'latifabad@mart.example',          'Hyderabad'),
    (20, 'Cantt Bazaar Supplies',  'cantt@bazaar.example',            'Sialkot'),
    (21, 'Defence Daily Needs',    'defence@dailyneeds.example',      'Karachi'),
    (22, 'Model Town Grocers',     'modeltown@grocers.example',       'Lahore'),
    (23, 'F-7 Fresh Market',       'f7@freshmarket.example',          'Islamabad'),
    (24, 'Satellite Town Store',   'satellite@town.example',          'Rawalpindi'),
    (25, 'Madina Town Mart',       'madina@townmart.example',         'Faisalabad'),
    (26, 'Gulgasht Traders',       'gulgasht@traders.example',        'Multan'),
    (27, 'Hayatabad Stores',       'hayatabad@stores.example',        'Peshawar'),
    (28, 'Samungli Road Mart',     'samungli@roadmart.example',       'Quetta'),
    (29, 'Qasimabad Grocers',      'qasimabad@grocers.example',       'Hyderabad'),
    (30, 'Paris Road Wholesale',   'parisroad@wholesale.example',     'Sialkot')
),
-- price is the catalog price at the start of the year; three products have a
-- price rise on change_date, so their old sales keep the old price.
products (p, name, category, price, new_price, change_date) AS (
  VALUES
    (1,  'Basmati Rice 5kg',        'Grains',        1450.00, 1520.00, DATE '2026-03-01'),
    (2,  'Sella Rice 5kg',          'Grains',        1250.00, NULL,    NULL),
    (3,  'Chakki Atta 10kg',        'Grains',        1180.00, NULL,    NULL),
    (4,  'Red Lentils 1kg',         'Grains',         420.00, NULL,    NULL),
    (5,  'Cooking Oil 1L',          'Oils & Ghee',    520.00,  565.00, DATE '2026-06-01'),
    (6,  'Banaspati Ghee 1kg',      'Oils & Ghee',    610.00, NULL,    NULL),
    (7,  'Canola Oil 5L',           'Oils & Ghee',   2650.00, NULL,    NULL),
    (8,  'Black Tea 950g',          'Beverages',     1650.00, 1780.00, DATE '2026-09-01'),
    (9,  'Green Tea 30 bags',       'Beverages',      380.00, NULL,    NULL),
    (10, 'Mango Juice 1L',          'Beverages',      290.00, NULL,    NULL),
    (11, 'Mineral Water 1.5L x6',   'Beverages',      540.00, NULL,    NULL),
    (12, 'Salted Crisps 70g x12',   'Snacks',         780.00, NULL,    NULL),
    (13, 'Chocolate Biscuits x12',  'Snacks',         960.00, NULL,    NULL),
    (14, 'Roasted Peanuts 500g',    'Snacks',         650.00, NULL,    NULL),
    (15, 'Laundry Powder 2kg',      'Cleaning',       890.00, NULL,    NULL),
    (16, 'Floor Cleaner 1L',        'Cleaning',       430.00, NULL,    NULL),
    (17, 'Dish Soap Bar x6',        'Cleaning',       360.00, NULL,    NULL),
    (18, 'Bleach 1L',               'Cleaning',       240.00, NULL,    NULL),
    (19, 'Bath Soap x4',            'Personal Care',  520.00, NULL,    NULL),
    (20, 'Shampoo 400ml',           'Personal Care',  840.00, NULL,    NULL),
    (21, 'Toothpaste 150g',         'Personal Care',  310.00, NULL,    NULL),
    (22, 'Hand Wash 500ml',         'Personal Care',  450.00, NULL,    NULL)
),
-- 360 orders spread over a year, 2025-12-01 to 2026-11-29.
orders AS (
  SELECT i,
         'SO-' || (10000 + i) AS order_no,
         DATE '2025-12-01' + ((i - 1) * 365 / 360) AS order_date
  FROM generate_series(1, 360) AS i
),
-- From June, customers 26 to 30 stop ordering (so some customers go inactive).
order_customers AS (
  SELECT o.*,
         CASE WHEN o.order_date >= DATE '2026-06-01' THEN ((o.i * 7) % 25) + 1
              ELSE ((o.i * 7) % 30) + 1 END AS c
  FROM orders o
),
-- One to four lines per order, each a different product (7k mod 22 = 0, 7, 14, 21 for k = 0..3).
lines AS (
  SELECT oc.i, oc.order_no, oc.order_date, k,
         cu.name AS customer_name, cu.email AS customer_email,
         -- Ali Traders moved from Hyderabad to Karachi on 2026-07-01, but some
         -- rows typed in July and August still say Hyderabad (copied from old rows).
         CASE WHEN cu.c = 1 AND oc.order_date >= DATE '2026-07-01'
                   AND NOT (oc.order_date < DATE '2026-09-01' AND oc.i % 2 = 0)
              THEN 'Karachi' ELSE cu.city END AS customer_city,
         -- The same rice is sometimes typed with a space: "5 kg".
         CASE WHEN pr.p = 1 AND oc.i % 10 = 3 THEN 'Basmati Rice 5 kg' ELSE pr.name END AS product_name,
         pr.category,
         1 + ((oc.i * 3 + k * 5) % 9) AS quantity,
         CASE WHEN pr.change_date IS NOT NULL AND oc.order_date >= pr.change_date
              THEN pr.new_price ELSE pr.price END AS unit_price
  FROM order_customers oc
  CROSS JOIN LATERAL generate_series(0, oc.i % 4) AS k
  JOIN customers cu ON cu.c = oc.c
  JOIN products pr ON pr.p = ((oc.i * 5 + k * 7) % 22) + 1
),
spreadsheet_rows AS (
  -- Most orders: one row per order line.
  SELECT order_no, order_date, customer_name, customer_email, customer_city,
         product_name, category, quantity::text AS quantity, unit_price::text AS unit_price, k AS first_k
  FROM lines
  WHERE i % 40 <> 2
  UNION ALL
  -- Nine orders typed as ONE row, with several products in each cell (breaks 1NF).
  SELECT order_no, order_date, customer_name, customer_email, customer_city,
         string_agg(product_name, ', ' ORDER BY k),
         string_agg(category, ', ' ORDER BY k),
         string_agg(quantity::text, ', ' ORDER BY k),
         string_agg(unit_price::text, ', ' ORDER BY k),
         0
  FROM lines
  WHERE i % 40 = 2
  GROUP BY order_no, order_date, customer_name, customer_email, customer_city
  UNION ALL
  -- The only sale ever of Pink Salt: delete this order and the product is gone
  -- from the spreadsheet (the delete anomaly).
  SELECT 'SO-10361', DATE '2026-11-30', 'Karachi Foods', 'buying@karachifoods.example', 'Karachi',
         'Pink Salt 800g', 'Spices', '5', '180.00', 0
)
INSERT INTO staging.flat_sales
  (row_id, org_id, order_no, order_date, customer_name, customer_email, customer_city,
   product_name, category, quantity, unit_price)
SELECT row_number() OVER (ORDER BY order_date, order_no, first_k),
       'demo-stockroom',
       order_no, order_date, customer_name, customer_email, customer_city,
       product_name, category, quantity, unit_price
FROM spreadsheet_rows;
