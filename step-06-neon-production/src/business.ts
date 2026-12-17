// The SQL behind the business tools, kept in one file so the same statements
// can be run by the Worker and checked by the tests.
//
// Every statement is fixed, reviewed here and parameterized. A tool never takes
// SQL from the model, and the only value a caller supplies is the company from
// the verified token, passed as $1. Every query names the tenant column in the
// WHERE clause, so one company can never read another company's rows.
//
// Amounts are cast to float8 because node-postgres returns numeric as a string;
// dates are formatted as text so the results are plain JSON, with no Date
// objects to serialize.

export type BusinessQuestionName = keyof typeof BUSINESS_QUESTIONS;

export type BusinessQuestionDefinition = {
  description: string;
  sql: string;
};

export const BUSINESS_QUESTIONS = {
  monthly_revenue: {
    description: "Revenue and order count for every month, oldest first",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.orders o
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1`,
  },
  top_products: {
    description: "The five products with the most revenue",
    sql: `
      SELECT
        p.name AS product,
        c.name AS category,
        count(DISTINCT i.order_id)::int AS orders,
        sum(i.quantity)::int AS units,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.order_items i
      JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY p.name, c.name
      ORDER BY revenue DESC, p.name
      LIMIT 5`,
  },
  top_customers: {
    description: "The five customers with the most revenue",
    sql: `
      SELECT
        cu.name AS customer,
        cu.city,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.customers cu
      JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.name, cu.city
      ORDER BY revenue DESC, cu.name
      LIMIT 5`,
  },
  revenue_by_category: {
    description: "Revenue, units and orders for every product category",
    sql: `
      SELECT
        c.name AS category,
        count(DISTINCT i.order_id)::int AS orders,
        sum(i.quantity)::int AS units,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.order_items i
      JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = $1
      GROUP BY c.name
      ORDER BY revenue DESC, c.name`,
  },
  average_order_value: {
    description: "How many orders there were, total revenue and the average, smallest and largest order",
    sql: `
      WITH per_order AS (
        SELECT o.order_id, sum(i.quantity * i.unit_price) AS total
        FROM sales.orders o
        JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1
        GROUP BY o.order_id
      )
      SELECT
        count(*)::int AS orders,
        round(sum(total)::numeric, 2)::float8 AS revenue,
        round(avg(total)::numeric, 2)::float8 AS average_order_value,
        round(min(total)::numeric, 2)::float8 AS smallest_order,
        round(max(total)::numeric, 2)::float8 AS largest_order
      FROM per_order
      HAVING count(*) > 0`,
  },
  units_by_product: {
    description: "How many units of each product sold, most first",
    sql: `
      SELECT
        p.name AS product,
        sum(i.quantity)::int AS units,
        count(DISTINCT i.order_id)::int AS orders
      FROM sales.order_items i
      JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1
      GROUP BY p.name
      ORDER BY units DESC, p.name
      LIMIT 10`,
  },
  revenue_by_city: {
    description: "Revenue by the city customers live in",
    sql: `
      SELECT
        cu.city,
        count(DISTINCT cu.customer_id)::int AS customers,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.customers cu
      JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.city
      ORDER BY revenue DESC, cu.city`,
  },
  repeat_customers: {
    description: "Customers with more than one order, with their order count and lifetime revenue",
    sql: `
      SELECT
        cu.name AS customer,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue,
        to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM sales.customers cu
      JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.name
      HAVING count(DISTINCT o.order_id) > 1
      ORDER BY orders DESC, revenue DESC, cu.name
      LIMIT 10`,
  },
  best_month: {
    description: "The single month with the highest revenue",
    sql: `
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.orders o
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY revenue DESC
      LIMIT 1`,
  },
  customer_last_order: {
    description: "Each customer's most recent order date, order count and lifetime revenue",
    sql: `
      SELECT
        cu.name AS customer,
        cu.email,
        cu.city,
        to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS lifetime_revenue
      FROM sales.customers cu
      JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE cu.org_id = $1
      GROUP BY cu.name, cu.email, cu.city
      ORDER BY max(o.order_date) DESC, cu.name`,
  },
} as const satisfies Record<string, BusinessQuestionDefinition>;

export const BUSINESS_QUESTION_NAMES = Object.keys(BUSINESS_QUESTIONS) as BusinessQuestionName[];

// describe_schema reads the live catalog, not a hard-coded copy, so the answer
// cannot drift from the migrations. It returns columns and keys only: no sample
// rows and no indexes, because a small shaped result is easier for the model to
// use than a dump of pg_catalog.
export const SCHEMA_COLUMNS_SQL = `
  SELECT
    c.relname AS table_name,
    a.attname AS column_name,
    format_type(a.atttypid, a.atttypmod) AS data_type,
    NOT a.attnotnull AS nullable,
    a.attnum
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE n.nspname = 'sales' AND c.relkind = 'r'
  ORDER BY c.relname, a.attnum`;

export const SCHEMA_CONSTRAINTS_SQL = `
  SELECT
    rel.relname AS table_name,
    con.conname AS constraint_name,
    con.contype AS constraint_type,
    (
      SELECT json_agg(att.attname ORDER BY u.ord)
      FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = u.attnum
    ) AS columns,
    frel.relname AS referenced_table,
    (
      SELECT json_agg(att.attname ORDER BY u.ord)
      FROM unnest(con.confkey) WITH ORDINALITY AS u(attnum, ord)
      JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = u.attnum
    ) AS referenced_columns
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = rel.relnamespace
  LEFT JOIN pg_class frel ON frel.oid = con.confrelid
  WHERE n.nspname = 'sales' AND con.contype IN ('p', 'u', 'f')
  ORDER BY rel.relname, con.contype, con.conname`;

// compare_designs runs the same business question twice: once on the flat
// staging table and once on the normalized tables. The questions are fixed, and
// the difference is the point of the lesson.
export const COMPARE_QUESTIONS = {
  monthly_revenue: {
    description: "Revenue per month: the flat sheet totals each line as it was recorded",
    flatSql: `
      SELECT
        to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
        count(DISTINCT order_id)::int AS orders,
        round(sum(quantity * unit_price)::numeric, 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY 1
      ORDER BY 1`,
    normalizedSql: BUSINESS_QUESTIONS.monthly_revenue.sql,
  },
  top_products: {
    description: "Top products: bundle cells in the flat sheet keep the bundle's name and price",
    flatSql: `
      SELECT
        regexp_replace(product_name, '\\s*,\\s*', ' + ', 'g') AS product,
        count(DISTINCT order_id)::int AS orders,
        sum(quantity)::int AS units,
        round(sum(quantity * unit_price)::numeric, 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY revenue DESC
      LIMIT 5`,
    normalizedSql: BUSINESS_QUESTIONS.top_products.sql,
  },
  customer_cities: {
    description: "Customers and cities: the flat sheet repeats customer details on every order line",
    flatSql: `
      SELECT
        customer_name AS customer,
        customer_city AS city,
        count(*)::int AS records
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name, customer_city
      ORDER BY customer_name, city`,
    normalizedSql: `
      SELECT
        cu.name AS customer,
        cu.city,
        count(o.order_id)::int AS records
      FROM sales.customers cu
      LEFT JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
      WHERE cu.org_id = $1
      GROUP BY cu.name, cu.city
      ORDER BY cu.name, cu.city`,
  },
} as const;

export type CompareQuestionName = keyof typeof COMPARE_QUESTIONS;

export const COMPARE_QUESTION_NAMES = Object.keys(COMPARE_QUESTIONS) as CompareQuestionName[];

// The update anomaly, found by the database instead of by a person: one
// customer whose rows disagree about the city.
export const ANOMALY_SQL = `
  SELECT
    customer_email AS email,
    customer_name AS customer,
    count(DISTINCT customer_city)::int AS cities,
    string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS city_names
  FROM staging.flat_sales
  WHERE org_id = $1
  GROUP BY customer_email, customer_name
  HAVING count(DISTINCT customer_city) > 1
  ORDER BY customer_email`;

// Order lines that put more than one product in one cell: the 1NF violation.
export const BUNDLED_ROWS_SQL = `
  SELECT count(*)::int AS bundled_rows
  FROM staging.flat_sales
  WHERE org_id = $1 AND product_name LIKE '%,%'`;
