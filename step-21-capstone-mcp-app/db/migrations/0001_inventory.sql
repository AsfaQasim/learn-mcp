-- Step 21: Stockroom Inventory. Products, stock, suppliers and purchase orders, in third normal form.
--
-- Every key starts with org_id, and every foreign key carries it, so a row can never point at
-- another company's row, not even through a bug in the server.

CREATE TABLE suppliers (
  org_id         text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  supplier_id    integer     NOT NULL CHECK (supplier_id > 0),
  name           text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  email          text        CHECK (char_length(email) <= 254),
  lead_time_days integer     NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  terms          text        NOT NULL DEFAULT '' CHECK (char_length(terms) <= 500),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id           text          NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  product_id       integer       NOT NULL CHECK (product_id > 0),
  sku              text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,30}$'),
  name             text          NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  unit             text          NOT NULL DEFAULT 'pcs' CHECK (char_length(unit) BETWEEN 1 AND 20),
  supplier_id      integer       NOT NULL,
  -- What the supplier charges today. A purchase order keeps its own copy: that one is history.
  unit_cost        numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point    integer       NOT NULL CHECK (reorder_point >= 0),
  reorder_quantity integer       NOT NULL CHECK (reorder_quantity > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

-- awaiting_approval -> approved -> received, or cancelled before the delivery.
CREATE TABLE purchase_orders (
  org_id        text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  po_id         integer     NOT NULL CHECK (po_id > 0),
  supplier_id   integer     NOT NULL,
  status        text        NOT NULL DEFAULT 'awaiting_approval' CHECK (status IN ('awaiting_approval', 'approved', 'received', 'cancelled')),
  note          text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 500),
  created_by    text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  decided_by    text        CHECK (decided_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  decided_at    timestamptz,
  received_by   text        CHECK (received_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  received_at   timestamptz,
  -- The draft this order was made from, and the version of it. A draft becomes one order at most,
  -- also when the answer was lost on the way and the user sends it again.
  draft_id      uuid,
  draft_version integer,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, draft_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  CHECK ((status = 'awaiting_approval') = (decided_at IS NULL)),
  CHECK ((status = 'received') = (received_at IS NOT NULL))
);
CREATE INDEX purchase_orders_by_status ON purchase_orders (org_id, status);

CREATE TABLE purchase_order_lines (
  org_id     text          NOT NULL,
  po_id      integer       NOT NULL,
  product_id integer       NOT NULL,
  quantity   integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost  numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- The stock of a product is the sum of its movements. There is no "stock" column, because a second
-- copy of the same fact can disagree with the first, and the movements also say who and why.
CREATE TABLE stock_movements (
  org_id      text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  movement_id bigint      GENERATED ALWAYS AS IDENTITY,
  product_id  integer     NOT NULL,
  quantity    integer     NOT NULL CHECK (quantity <> 0 AND abs(quantity) <= 100000),
  kind        text        NOT NULL CHECK (kind IN ('opening', 'delivery', 'sale', 'damage', 'return', 'count')),
  note        text        NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
  po_id       integer,
  created_by  text        NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,64}$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  -- A delivery is booked once for each product of an order.
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id, product_id) REFERENCES purchase_order_lines (org_id, po_id, product_id),
  CHECK ((kind = 'delivery') = (po_id IS NOT NULL)),
  CHECK (kind NOT IN ('opening', 'delivery', 'return') OR quantity > 0),
  CHECK (kind NOT IN ('sale', 'damage') OR quantity < 0)
);
CREATE INDEX stock_movements_by_product ON stock_movements (org_id, product_id);
