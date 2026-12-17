-- 002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
--
-- The flat table breaks the rule in three rows: "Stapler, Tape" and two
-- similar cells put two products in one product_name cell. Splitting them into
-- one row per product gives one value per cell.
--
-- A bundle line recorded one price for the whole bundle, so after the split the
-- price of a product in a bundle is looked up from that product's own rows. The
-- lookup is the point: a bundle hides what each product actually cost, which is
-- exactly the information the normalized tables will store.
--
-- The key becomes (org_id, order_id, product_name): a product appears once in
-- an order.

CREATE TABLE staging.sales_1nf (
  org_id text NOT NULL,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category_name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, product_name)
);

INSERT INTO staging.sales_1nf (
  org_id, order_id, order_date, customer_name, customer_email, customer_city,
  product_name, category_name, quantity, unit_price
)
SELECT
  f.org_id,
  f.order_id,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  part.product_name,
  f.category_name,
  -- A bundle cell like "Stapler, Tape" with quantity 2 means one of each.
  CASE WHEN part.parts > 1 THEN 1 ELSE f.quantity END,
  CASE
    WHEN part.parts > 1 THEN COALESCE(
      (
        SELECT min(catalog.unit_price)
        FROM staging.flat_sales catalog
        WHERE catalog.org_id = f.org_id
          AND catalog.product_name = part.product_name
      ),
      f.unit_price
    )
    ELSE f.unit_price
  END
FROM staging.flat_sales f
CROSS JOIN LATERAL (
  SELECT btrim(t.value) AS product_name, count(*) OVER () AS parts
  FROM unnest(string_to_array(f.product_name, ',')) AS t(value)
) AS part;
