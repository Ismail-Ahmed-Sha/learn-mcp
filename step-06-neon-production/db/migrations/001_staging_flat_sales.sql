-- 001: the flat spreadsheet, exactly as the client sends it.
--
-- One row per order line. The customer's name, email and city and the
-- product's name, category and price are repeated on every row. Three rows
-- hold several products in one cell. This is deliberately unnormalized; the
-- next three migrations fix it one normal form at a time.
--
-- Every row carries org_id, so the demo company's data is already separated
-- from any other company. The flat table has no foreign keys, because there
-- is nothing to point at yet.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(12, 2) NOT NULL
);

WITH customers(customer_no, full_name, email, city) AS (
  VALUES
    (1, 'Amina Khan',  'amina.khan@example.com',  'Karachi'),
    (2, 'Bilal Ahmed', 'bilal.ahmed@example.com', 'Lahore'),
    (3, 'Sana Malik',  'sana.malik@example.com',  'Karachi'),
    (4, 'Usman Iqbal', 'usman.iqbal@example.com', 'Islamabad'),
    (5, 'Hira Shah',   'hira.shah@example.com',   'Faisalabad'),
    (6, 'Danish Raza', 'danish.raza@example.com', 'Multan')
),
catalog(product_no, product_name, category_name, unit_price) AS (
  VALUES
    (1, 'Stapler',      'Office Supplies',   4.50),
    (2, 'Tape',         'Office Supplies',   2.25),
    (3, 'Notebook',     'Office Supplies',   3.75),
    (4, 'Pen',          'Office Supplies',   1.50),
    (5, 'Keyboard',     'Electronics',      25.00),
    (6, 'Mouse',        'Electronics',      15.00),
    (7, 'Desk Lamp',    'Electronics',      32.00),
    (8, 'Office Chair', 'Furniture',       120.00)
),
months AS (
  SELECT generate_series(
    '2025-12-01'::timestamp,
    '2026-11-01'::timestamp,
    interval '1 month'
  )::date AS month_start
),
orders AS (
  SELECT
    m.month_start,
    n,
    (m.month_start + ((n * 6) + 2))::date AS order_date,
    'ORD-' || to_char(m.month_start, 'YYYYMM') || '-' || lpad(n::text, 2, '0') AS order_id,
    (((extract(month FROM m.month_start)::int + (n * 2)) % 6) + 1) AS customer_no
  FROM months m
  CROSS JOIN generate_series(1, 4) AS n
),
lines AS (
  SELECT
    o.order_id,
    o.order_date,
    o.customer_no,
    line_no,
    (((extract(month FROM o.order_date)::int * 2) + o.n + (line_no * 3)) % 8) + 1 AS product_no,
    ((o.n + line_no) % 3) + 1 AS quantity
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, ((o.n % 2) + 2)) AS line_no
)
INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price
)
SELECT
  'demo-company',
  l.order_id,
  l.order_date,
  c.full_name,
  c.email,
  c.city,
  p.product_name,
  p.category_name,
  l.quantity,
  p.unit_price
FROM lines l
JOIN customers c ON c.customer_no = l.customer_no
JOIN catalog p ON p.product_no = l.product_no
ORDER BY l.order_date, l.order_id, l.product_no;

-- Three order lines put several products in one cell. This is the 1NF
-- violation the next migration fixes. The quantity and price are the bundle
-- the customer was charged, so the flat total is wrong in a different way from
-- the normalized total: the split lines use each product's own price.
INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price
)
VALUES
  ('demo-company', 'ORD-202603-05', '2026-03-25', 'Sana Malik',
   'sana.malik@example.com', 'Karachi', 'Stapler, Tape', 'Office Supplies', 2, 4.50),
  ('demo-company', 'ORD-202607-05', '2026-07-14', 'Usman Iqbal',
   'usman.iqbal@example.com', 'Islamabad', 'Notebook, Pen', 'Office Supplies', 2, 3.75),
  ('demo-company', 'ORD-202611-05', '2026-11-20', 'Danish Raza',
   'danish.raza@example.com', 'Multan', 'Keyboard, Mouse', 'Electronics', 2, 25.00);

-- One customer's details disagree between rows: this is the update anomaly.
-- The rest of Bilal's orders still say Lahore; one order says Lahore Cantt.
UPDATE staging.flat_sales
SET customer_city = 'Lahore Cantt'
WHERE org_id = 'demo-company'
  AND customer_email = 'bilal.ahmed@example.com'
  AND order_id = (
    SELECT min(order_id)
    FROM staging.flat_sales
    WHERE org_id = 'demo-company'
      AND customer_email = 'bilal.ahmed@example.com'
  );
