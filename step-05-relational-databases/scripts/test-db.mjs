// Database tests for step 5. They run only against TEST_DATABASE_URL, which
// npm test has just dropped and rebuilt from db/migrations.
//
// These are real Postgres tests, not mocks: a wrong join, a missing org_id or a
// constraint that does not fire would show up here. The SQL under test is the
// same SQL the Worker runs, imported from src/business.ts.

import assert from "node:assert/strict";
import { connect } from "./lib/db.mjs";
import { seedCompany } from "./lib/sales-seed.mjs";
import {
  ANOMALY_SQL,
  BUNDLED_ROWS_SQL,
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  COMPARE_QUESTIONS,
  COMPARE_QUESTION_NAMES,
  SCHEMA_COLUMNS_SQL,
  SCHEMA_CONSTRAINTS_SQL,
} from "../src/business.ts";

const DEMO = "demo-company";
const client = await connect({ test: true, applicationName: "learn-mcp-step-05-test" });

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.error(`FAIL - ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function rows(sql, params = []) {
  return (await client.query(sql, params)).rows;
}

async function revenueOf(orgId) {
  const result = await rows(
    `SELECT round(sum(quantity * unit_price)::numeric, 2)::float8 AS revenue
     FROM sales.order_items WHERE org_id = $1`,
    [orgId],
  );
  return Number(result[0]?.revenue ?? 0);
}

async function expectPgError(sql, params, code) {
  await client.query("SAVEPOINT expected_error");
  try {
    await client.query(sql, params);
    assert.fail(`expected PostgreSQL error ${code}, but the statement succeeded`);
  } catch (error) {
    // node-postgres exposes SQLSTATE as a string.
    assert.equal(String(error.code), String(code), `expected PostgreSQL error ${code}, got ${error.code}: ${error.message}`);
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT expected_error");
  }
}

try {
  await test("the four migrations are recorded once, in order", async () => {
    const applied = await rows("SELECT version, name FROM public.schema_migrations ORDER BY version");
    assert.deepEqual(
      applied.map((row) => row.version),
      ["001", "002", "003", "004"],
    );
    assert.equal(applied.length, 4);
  });

  await test("the normalized schema has the five expected tables and no staging table", async () => {
    const columns = await rows(SCHEMA_COLUMNS_SQL);
    const tables = [...new Set(columns.map((row) => row.table_name))].sort();
    assert.deepEqual(tables, ["categories", "customers", "order_items", "orders", "products"]);
  });

  await test("every sales table's primary key starts with org_id and its foreign keys include org_id", async () => {
    const constraints = await rows(SCHEMA_CONSTRAINTS_SQL);
    const primaryKeys = new Map();
    for (const constraint of constraints) {
      if (constraint.constraint_type === "p") primaryKeys.set(constraint.table_name, constraint.columns);
      if (constraint.constraint_type === "f") {
        assert.ok(
          constraint.columns.includes("org_id"),
          `${constraint.table_name}.${constraint.constraint_name} does not include org_id`,
        );
        assert.ok(
          constraint.referenced_columns.includes("org_id"),
          `${constraint.table_name}.${constraint.constraint_name} references a key without org_id`,
        );
      }
    }
    for (const table of ["categories", "customers", "order_items", "orders", "products"]) {
      assert.equal(primaryKeys.get(table)?.[0], "org_id", `${table} primary key does not start with org_id`);
    }
  });

  await test("the demo company has the expected rows, including split bundle lines", async () => {
    const counts = (
      await rows(`
        SELECT
          (SELECT count(*)::int FROM sales.customers WHERE org_id = $1) AS customers,
          (SELECT count(*)::int FROM sales.categories WHERE org_id = $1) AS categories,
          (SELECT count(*)::int FROM sales.products WHERE org_id = $1) AS products,
          (SELECT count(*)::int FROM sales.orders WHERE org_id = $1) AS orders,
          (SELECT count(*)::int FROM sales.order_items WHERE org_id = $1) AS order_items
      `, [DEMO])
    )[0];
    assert.deepEqual(counts, {
      customers: 6,
      categories: 3,
      products: 8,
      orders: 51,
      order_items: 126,
    });
  });

  await test("constraints reject duplicate emails, bad quantities and prices", async () => {
    await client.query("BEGIN");
    try {
      await expectPgError(
        `INSERT INTO sales.customers (org_id, name, email, city)
         VALUES ($1, 'Copy Cat', 'amina.khan@example.com', 'Karachi')`,
        [DEMO],
        23505,
      );
      await expectPgError(
        `INSERT INTO sales.products (org_id, name, category_id, unit_price)
         VALUES ($1, 'Free Sticker', (SELECT category_id FROM sales.categories WHERE org_id = $1 LIMIT 1), -1)`,
        [DEMO],
        23514,
      );
      await expectPgError(
        `INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, (SELECT order_id FROM sales.orders WHERE org_id = $1 LIMIT 1),
                 (SELECT product_id FROM sales.products WHERE org_id = $1 LIMIT 1), 0, 1.00)`,
        [DEMO],
        23514,
      );
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("a row cannot point at another company's customer or product", async () => {
    const customer = (
      await rows("SELECT customer_id FROM sales.customers WHERE org_id = $1 LIMIT 1", [DEMO])
    )[0];
    const product = (
      await rows("SELECT product_id FROM sales.products WHERE org_id = $1 LIMIT 1", [DEMO])
    )[0];

    await client.query("BEGIN");
    try {
      await expectPgError(
        `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
         VALUES ('other-company', 'ORDER-X', $1, '2026-01-01')`,
        [customer.customer_id],
        23503,
      );
      await expectPgError(
        `INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, (SELECT order_id FROM sales.orders WHERE org_id = $1 LIMIT 1), $2, 1, 1.00)`,
        [DEMO, product.product_id + 10_000],
        23503,
      );
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("all ten business questions return rows and add up to the same revenue", async () => {
    const total = await revenueOf(DEMO);
    assert.ok(total > 0, "the demo company has no revenue");

    for (const question of BUSINESS_QUESTION_NAMES) {
      const definition = BUSINESS_QUESTIONS[question];
      const result = await rows(definition.sql, [DEMO]);
      assert.ok(result.length > 0, `${question} returned no rows`);
      assert.ok(Object.keys(result[0]).length > 0, `${question} returned no columns`);
    }

    const months = await rows(BUSINESS_QUESTIONS.monthly_revenue.sql, [DEMO]);
    const summed = months.reduce((sum, row) => sum + Number(row.revenue), 0);
    assert.ok(Math.abs(summed - total) < 0.01, `monthly revenue ${summed} != order-item total ${total}`);

    const best = await rows(BUSINESS_QUESTIONS.best_month.sql, [DEMO]);
    assert.equal(best.length, 1);
    const highest = Math.max(...months.map((row) => Number(row.revenue)));
    assert.equal(Number(best[0].revenue), highest);
  });

  await test("no business question returns another company's rows", async () => {
    for (const question of BUSINESS_QUESTION_NAMES) {
      const result = await rows(BUSINESS_QUESTIONS[question].sql, ["no-such-company"]);
      assert.equal(result.length, 0, `${question} leaked rows for an unknown company`);
    }
  });

  await test("compare_designs finds the anomaly and a real difference in revenue", async () => {
    const anomalies = await rows(ANOMALY_SQL, [DEMO]);
    assert.equal(anomalies.length, 1);
    assert.equal(anomalies[0].email, "bilal.ahmed@example.com");
    assert.equal(anomalies[0].cities, 2);

    const bundled = await rows(BUNDLED_ROWS_SQL, [DEMO]);
    assert.equal(bundled[0].bundled_rows, 3);

    for (const question of COMPARE_QUESTION_NAMES) {
      const comparison = COMPARE_QUESTIONS[question];
      const flat = await rows(comparison.flatSql, [DEMO]);
      const normalized = await rows(comparison.normalizedSql, [DEMO]);
      assert.ok(flat.length > 0, `${question}: flat result is empty`);
      assert.ok(normalized.length > 0, `${question}: normalized result is empty`);
    }

    const flatMonths = await rows(COMPARE_QUESTIONS.monthly_revenue.flatSql, [DEMO]);
    const normalizedMonths = await rows(COMPARE_QUESTIONS.monthly_revenue.normalizedSql, [DEMO]);
    const normalizedByMonth = new Map(normalizedMonths.map((row) => [row.month, Number(row.revenue)]));
    const differences = flatMonths.filter(
      (row) => Math.abs(Number(row.revenue) - Number(normalizedByMonth.get(row.month) ?? 0)) > 0.01,
    );
    assert.equal(differences.length, 3, "expected the three bundle months to differ");
  });

  await test("seeding a second company copies every row and stays isolated", async () => {
    const orgId = `test-company-${Date.now()}`;

    await client.query("BEGIN");
    try {
      const counts = await seedCompany(client, orgId);
      assert.deepEqual(counts, {
        customers: 6,
        categories: 3,
        products: 8,
        orders: 51,
        order_items: 126,
        flat_sales: 123,
      });

      const demoRevenue = await revenueOf(DEMO);
      const seededRevenue = await revenueOf(orgId);
      assert.equal(seededRevenue, demoRevenue);

      // Run the seeded company's question and make sure it does not see the
      // demo company's rows as well: the monthly totals must match exactly.
      const demoMonths = await rows(BUSINESS_QUESTIONS.monthly_revenue.sql, [DEMO]);
      const seededMonths = await rows(BUSINESS_QUESTIONS.monthly_revenue.sql, [orgId]);
      assert.deepEqual(seededMonths, demoMonths);

      // A second seed run is idempotent.
      const again = await seedCompany(client, orgId);
      assert.deepEqual(again, {
        customers: 0,
        categories: 0,
        products: 0,
        orders: 0,
        order_items: 0,
        flat_sales: 0,
      });
    } finally {
      await client.query("ROLLBACK");
    }
  });
} finally {
  await client.end();
}

console.log(`\n${passed} passed, ${failures.length} failed.`);
if (failures.length > 0) process.exitCode = 1;
