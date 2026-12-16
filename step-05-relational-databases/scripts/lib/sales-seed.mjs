// Copy the demo company's sales data into another company.
//
// The course's demo rows live under the fixed org_id "demo-company". A
// learner's own company gets the same rows, with the same IDs, under their own
// org_id, so the read-only tools have something to answer from after deploy.
// The copy keeps the IDs so the orders and order lines still point at the same
// customers and products. Run it against an empty company: it does nothing when
// a row already exists.

const DEMO_ORG = "demo-company";

const COPY_STATEMENTS = [
  {
    table: "customers",
    sql: `
      INSERT INTO sales.customers (org_id, customer_id, name, email, city)
      SELECT $1, customer_id, name, email, city
      FROM sales.customers
      WHERE org_id = $2
      ON CONFLICT DO NOTHING`,
  },
  {
    table: "categories",
    sql: `
      INSERT INTO sales.categories (org_id, category_id, name)
      SELECT $1, category_id, name
      FROM sales.categories
      WHERE org_id = $2
      ON CONFLICT DO NOTHING`,
  },
  {
    table: "products",
    sql: `
      INSERT INTO sales.products (org_id, product_id, name, category_id, unit_price)
      SELECT $1, product_id, name, category_id, unit_price
      FROM sales.products
      WHERE org_id = $2
      ON CONFLICT DO NOTHING`,
  },
  {
    table: "orders",
    sql: `
      INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
      SELECT $1, order_id, customer_id, order_date
      FROM sales.orders
      WHERE org_id = $2
      ON CONFLICT DO NOTHING`,
  },
  {
    table: "order_items",
    sql: `
      INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
      SELECT $1, order_id, product_id, quantity, unit_price
      FROM sales.order_items
      WHERE org_id = $2
      ON CONFLICT DO NOTHING`,
  },
  {
    // compare_designs needs the flat sheet too, so the new company can run the
    // same comparison the demo company runs. There is no unique key on the flat
    // table, so copy only when the company has no flat rows yet.
    table: "flat_sales",
    sql: `
      INSERT INTO staging.flat_sales (
        org_id, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, category_name, quantity, unit_price
      )
      SELECT
        $1, order_id, order_date, customer_name, customer_email, customer_city,
        product_name, category_name, quantity, unit_price
      FROM staging.flat_sales
      WHERE org_id = $2
        AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`,
  },
];

/**
 * Copies the demo rows into `orgId` using the caller's transaction.
 * Returns the number of rows actually inserted per table.
 */
export async function seedCompany(client, orgId) {
  const counts = {};
  for (const statement of COPY_STATEMENTS) {
    const result = await client.query(statement.sql, [orgId, DEMO_ORG]);
    counts[statement.table] = result.rowCount ?? 0;
  }
  return counts;
}

export { DEMO_ORG };
