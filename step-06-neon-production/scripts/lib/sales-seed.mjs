// Copy the demo company's sales data into another company.
//
// The course's demo rows live under the fixed org_id "demo-company". A
// learner's own company gets the same rows, with the same IDs, under their own
// org_id, so the tools have something to answer from after deploy.
//
// Every business table has forced row-level security, so this helper sets the
// tenant context explicitly on the caller's transaction: first it reads the
// demo rows with app.tenant_id = "demo-company", then it switches to the target
// company's context and writes them. That way the seed works whether the owner
// role bypasses row-level security or not. It leaves the context set to the
// target company. It is safe to run twice: existing rows are skipped.
//
// The writes use one set-based INSERT per table through json_to_recordset, so a
// seed is a handful of round trips to Neon rather than one per row.

const DEMO_ORG = "demo-company";

async function setTenant(client, orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// json_to_recordset receives every field as text and the INSERT casts it to
// the column's real type, so PostgreSQL's JSON parser never has to guess how
// to coerce a numeric string or a date.
function asTextRows(rows, columns) {
  return rows.map((row) =>
    Object.fromEntries(
      columns.map((column) => [
        column,
        row[column] === null || row[column] === undefined ? null : String(row[column]),
      ]),
    ),
  );
}

export async function seedCompany(client, orgId) {
  const counts = {
    customers: 0,
    categories: 0,
    products: 0,
    orders: 0,
    order_items: 0,
    flat_sales: 0,
  };

  // Read the demo rows inside the demo company's tenant context.
  await setTenant(client, DEMO_ORG);

  const customers = (
    await client.query(
      `SELECT customer_id, name, email, city
       FROM sales.customers
       WHERE org_id = $1
       ORDER BY customer_id`,
      [DEMO_ORG],
    )
  ).rows;
  const categories = (
    await client.query(
      `SELECT category_id, name
       FROM sales.categories
       WHERE org_id = $1
       ORDER BY category_id`,
      [DEMO_ORG],
    )
  ).rows;
  const products = (
    await client.query(
      `SELECT product_id, name, category_id, unit_price
       FROM sales.products
       WHERE org_id = $1
       ORDER BY product_id`,
      [DEMO_ORG],
    )
  ).rows;
  const orders = (
    await client.query(
      `SELECT order_id, customer_id, to_char(order_date, 'YYYY-MM-DD') AS order_date
       FROM sales.orders
       WHERE org_id = $1
       ORDER BY order_id`,
      [DEMO_ORG],
    )
  ).rows;
  const orderItems = (
    await client.query(
      `SELECT order_id, product_id, quantity, unit_price
       FROM sales.order_items
       WHERE org_id = $1
       ORDER BY order_id, product_id`,
      [DEMO_ORG],
    )
  ).rows;
  const flatSales = (
    await client.query(
      `SELECT
         order_id, to_char(order_date, 'YYYY-MM-DD') AS order_date,
         customer_name, customer_email, customer_city,
         product_name, category_name, quantity, unit_price
       FROM staging.flat_sales
       WHERE org_id = $1
       ORDER BY row_id`,
      [DEMO_ORG],
    )
  ).rows;

  // Switch to the target company's context and write the copy.
  await setTenant(client, orgId);

  const customerInsert = await client.query(
    `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
     SELECT $1, x.customer_id::bigint, x.name, x.email, x.city
     FROM json_to_recordset($2::json) AS x(customer_id text, name text, email text, city text)
     ON CONFLICT DO NOTHING`,
    [orgId, JSON.stringify(asTextRows(customers, ["customer_id", "name", "email", "city"]))],
  );
  counts.customers += customerInsert.rowCount ?? 0;

  const categoryInsert = await client.query(
    `INSERT INTO sales.categories (org_id, category_id, name)
     SELECT $1, x.category_id::bigint, x.name
     FROM json_to_recordset($2::json) AS x(category_id text, name text)
     ON CONFLICT DO NOTHING`,
    [orgId, JSON.stringify(asTextRows(categories, ["category_id", "name"]))],
  );
  counts.categories += categoryInsert.rowCount ?? 0;

  const productInsert = await client.query(
    `INSERT INTO sales.products (org_id, product_id, name, category_id, unit_price)
     SELECT $1, x.product_id::bigint, x.name, x.category_id::bigint, x.unit_price::numeric(12, 2)
     FROM json_to_recordset($2::json) AS x(product_id text, name text, category_id text, unit_price text)
     ON CONFLICT DO NOTHING`,
    [
      orgId,
      JSON.stringify(asTextRows(products, ["product_id", "name", "category_id", "unit_price"])),
    ],
  );
  counts.products += productInsert.rowCount ?? 0;

  const orderInsert = await client.query(
    `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
     SELECT $1, x.order_id, x.customer_id::bigint, x.order_date::date
     FROM json_to_recordset($2::json) AS x(order_id text, customer_id text, order_date text)
     ON CONFLICT DO NOTHING`,
    [orgId, JSON.stringify(asTextRows(orders, ["order_id", "customer_id", "order_date"]))],
  );
  counts.orders += orderInsert.rowCount ?? 0;

  const itemInsert = await client.query(
    `INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, x.order_id, x.product_id::bigint, x.quantity::int, x.unit_price::numeric(12, 2)
     FROM json_to_recordset($2::json) AS x(order_id text, product_id text, quantity text, unit_price text)
     ON CONFLICT DO NOTHING`,
    [
      orgId,
      JSON.stringify(
        asTextRows(orderItems, ["order_id", "product_id", "quantity", "unit_price"]),
      ),
    ],
  );
  counts.order_items += itemInsert.rowCount ?? 0;

  // The flat table has no unique key, so copy only when the company has no
  // flat rows yet.
  const existingFlat = await client.query(
    `SELECT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1) AS has_rows`,
    [orgId],
  );
  if (!existingFlat.rows[0]?.has_rows && flatSales.length > 0) {
    const flatInsert = await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, customer_name, customer_email, customer_city,
         product_name, category_name, quantity, unit_price
       )
       SELECT
         $1, x.order_id, x.order_date::date, x.customer_name, x.customer_email, x.customer_city,
         x.product_name, x.category_name, x.quantity::int, x.unit_price::numeric(12, 2)
       FROM json_to_recordset($2::json) AS x(
         order_id text, order_date text, customer_name text, customer_email text, customer_city text,
         product_name text, category_name text, quantity text, unit_price text
       )`,
      [
        orgId,
        JSON.stringify(
          asTextRows(flatSales, [
            "order_id",
            "order_date",
            "customer_name",
            "customer_email",
            "customer_city",
            "product_name",
            "category_name",
            "quantity",
            "unit_price",
          ]),
        ),
      ],
    );
    counts.flat_sales += flatInsert.rowCount ?? 0;
  }

  return counts;
}

export { DEMO_ORG, setTenant };
