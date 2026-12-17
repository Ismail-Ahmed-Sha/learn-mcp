-- 003: second normal form (2NF).
--
-- Rule: in a table with a composite key, every non-key column depends on the
-- whole key, not just part of it.
--
-- In staging.sales_1nf the key is (org_id, order_id, product_name). Two groups
-- of facts depend on only part of that key:
--   * the order date and the customer's details depend on order_id alone;
--   * the category and the price depend on product_name alone.
-- Quantity is the only fact that depends on both parts (how many of this
-- product were in this order).
--
-- So the data moves into three tables, each keyed by what its facts describe.

CREATE TABLE staging.orders_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, order_date;

CREATE TABLE staging.products_2nf (
  org_id text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, product_name)
);

INSERT INTO staging.products_2nf (org_id, product_name, category_name, unit_price)
SELECT DISTINCT ON (org_id, product_name)
  org_id, product_name, category_name, unit_price
FROM staging.sales_1nf
ORDER BY org_id, product_name, unit_price;

CREATE TABLE staging.order_items_2nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  product_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, product_name),
  FOREIGN KEY (org_id, order_id)
    REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_name)
    REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.order_items_2nf (org_id, order_id, product_name, quantity)
SELECT org_id, order_id, product_name, quantity
FROM staging.sales_1nf;
