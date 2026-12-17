// Database tests for step 6, run as the owner role against TEST_DATABASE_URL,
// which npm test has just dropped and rebuilt from db/migrations.
//
// These are real Postgres tests, not mocks. Every business table now has
// forced row-level security, so each test opens a transaction and sets the
// tenant context with set_config('app.tenant_id', $1, true) before reading
// business rows. The SQL under test is the same SQL the Worker runs, imported
// from src/business.ts.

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
import { runInTenant } from "../src/db.ts";
import {
  ORDER_NOT_FOUND_MESSAGE,
  OrderToolError,
  createOrder,
  createOrderInput,
  getSalesSummary,
  listOrders,
} from "../src/orders.ts";

const DEMO = "demo-company";
const client = await connect({ test: true, applicationName: "learn-mcp-step-06-test" });
// A second connection as the least-privilege connector role, for the checks
// where RLS must actually filter: the owner role on Neon bypasses RLS.
const connector = await connect({
  test: true,
  connector: true,
  applicationName: "learn-mcp-step-06-test-connector",
});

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

async function setTenant(orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

async function withTenant(orgId, fn) {
  await client.query("BEGIN");
  try {
    await setTenant(orgId);
    return await fn();
  } finally {
    await client.query("ROLLBACK");
  }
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
  await test("the owner role's rolbypassrls is reported", async () => {
    const role = (await rows("SELECT current_user AS name, rolbypassrls FROM pg_roles WHERE rolname = current_user"))[0];
    console.log(`    owner role: ${role.name}, rolbypassrls=${role.rolbypassrls}`);
    assert.ok(role.name);
  });

  await test("the six migrations are recorded once, in order", async () => {
    const applied = await rows("SELECT version, name FROM public.schema_migrations ORDER BY version");
    assert.deepEqual(
      applied.map((row) => row.version),
      ["001", "002", "003", "004", "005", "006"],
    );
    assert.equal(applied.length, 6);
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
    const counts = await withTenant(DEMO, async () => {
      const result = (
        await rows(`
          SELECT
            (SELECT count(*)::int FROM sales.customers WHERE org_id = $1) AS customers,
            (SELECT count(*)::int FROM sales.categories WHERE org_id = $1) AS categories,
            (SELECT count(*)::int FROM sales.products WHERE org_id = $1) AS products,
            (SELECT count(*)::int FROM sales.orders WHERE org_id = $1) AS orders,
            (SELECT count(*)::int FROM sales.order_items WHERE org_id = $1) AS order_items
        `, [DEMO])
      )[0];
      return result;
    });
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
      await setTenant(DEMO);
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
      await withTenant(DEMO, async () =>
        rows("SELECT customer_id FROM sales.customers WHERE org_id = $1 LIMIT 1", [DEMO]),
      )
    )[0];
    const product = (
      await withTenant(DEMO, async () =>
        rows("SELECT product_id FROM sales.products WHERE org_id = $1 LIMIT 1", [DEMO]),
      )
    )[0];

    await client.query("BEGIN");
    try {
      await setTenant("other-company");
      await expectPgError(
        `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
         VALUES ('other-company', 'ORDER-X', $1, '2026-01-01')`,
        [customer.customer_id],
        23503,
      );
      await setTenant(DEMO);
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
    await client.query("BEGIN");
    try {
      await setTenant(DEMO);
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
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("no business question returns rows for an unknown company or under another tenant's context", async () => {
    await client.query("BEGIN");
    try {
      await setTenant("no-such-company");
      for (const question of BUSINESS_QUESTION_NAMES) {
        const result = await rows(BUSINESS_QUESTIONS[question].sql, ["no-such-company"]);
        assert.equal(result.length, 0, `${question} leaked rows for an unknown company`);
      }
    } finally {
      await client.query("ROLLBACK");
    }

    // The owner role on Neon has BYPASSRLS, so only the connector role can
    // prove the policy holds when a query is passed another company's id.
    await runInTenant(connector, "no-such-company", async (tenantClient) => {
      for (const question of BUSINESS_QUESTION_NAMES) {
        const hidden = await tenantClient.query(BUSINESS_QUESTIONS[question].sql, [DEMO]);
        assert.equal(hidden.rows.length, 0, `${question} leaked rows despite the tenant context`);
      }
    });
  });

  await test("compare_designs finds the anomaly and a real difference in revenue", async () => {
    await client.query("BEGIN");
    try {
      await setTenant(DEMO);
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
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("list_orders pages with a cursor, filters, escapes wildcards and refuses bad cursors", async () => {
    await client.query("BEGIN");
    try {
      await setTenant(DEMO);

      const seen = new Set();
      let cursor;
      let pages = 0;
      while (pages < 10) {
        const page = await listOrders(client, DEMO, {
          limit: 20,
          ...(cursor ? { cursor } : {}),
        });
        pages += 1;
        assert.ok(page.orders.length <= 20, `page ${pages} returned ${page.orders.length} rows`);
        for (const order of page.orders) {
          assert.ok(!seen.has(order.orderId), `cursor repeated ${order.orderId}`);
          seen.add(order.orderId);
        }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      assert.equal(seen.size, 51, "paging did not visit all 51 demo orders");
      assert.equal(pages, 3, "51 orders at 20 per page should take 3 pages");

      const ranged = await listOrders(client, DEMO, {
        dateFrom: "2026-01-01",
        dateTo: "2026-06-30",
        limit: 50,
      });
      assert.equal(ranged.orders.length, 25, "Jan-Jun 2026 should have 25 orders");
      assert.ok(ranged.nextCursor === null, "the full date range still returned a cursor");
      assert.ok(
        ranged.orders.every((order) => order.orderDate >= "2026-01-01" && order.orderDate <= "2026-06-30"),
        "a date-filtered order fell outside the range",
      );

      const byCustomer = await listOrders(client, DEMO, { customer: "bilal", limit: 50 });
      assert.ok(byCustomer.orders.length > 0, "customer filter returned no rows");
      assert.ok(
        byCustomer.orders.every((order) => order.customer.toLowerCase().includes("bilal")),
        "customer filter returned another customer",
      );

      const byProduct = await listOrders(client, DEMO, { product: "Stapler", limit: 50 });
      assert.ok(byProduct.orders.length > 0, "product filter returned no rows");

      // A wildcard in the search text must match literally, not as a pattern.
      const percent = await listOrders(client, DEMO, { customer: "%", limit: 50 });
      assert.equal(percent.orders.length, 0, "customer '%' acted as a wildcard");
      const underscore = await listOrders(client, DEMO, { product: "_", limit: 50 });
      assert.equal(underscore.orders.length, 0, "product '_' acted as a wildcard");

      await assert.rejects(
        () => listOrders(client, DEMO, { cursor: "not-a-real-cursor" }),
        (error) => error instanceof OrderToolError && /cursor/i.test(error.message),
      );
      assert.equal(
        createOrderInput.safeParse({ customerEmail: "not-an-email", items: [] }).success,
        false,
        "createOrderInput accepted an invalid email and empty items",
      );
      assert.equal(
        createOrderInput.safeParse({ customerEmail: "a@b.co", items: [] }).success,
        false,
        "createOrderInput accepted an empty item list",
      );
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("get_sales_summary groups by month, product and customer and matches totals", async () => {
    await client.query("BEGIN");
    try {
      await setTenant(DEMO);
      const expected = (
        await rows(
          `SELECT
             count(DISTINCT o.order_id)::int AS orders,
             coalesce(sum(i.quantity), 0)::int AS units,
             round(coalesce(sum(i.quantity * i.unit_price), 0)::numeric, 2)::float8 AS revenue
           FROM sales.orders o
           JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1`,
          [DEMO],
        )
      )[0];

      for (const [groupBy, expectedRows] of [
        ["month", 12],
        ["product", 8],
        ["customer", 6],
      ]) {
        const summary = await getSalesSummary(client, DEMO, { groupBy, limit: 50 });
        assert.deepEqual(summary.totals, {
          orders: Number(expected.orders),
          units: Number(expected.units),
          revenue: Number(expected.revenue),
        });
        assert.equal(summary.rows.length, expectedRows, `${groupBy} row count`);
        const sumRevenue = summary.rows.reduce((sum, row) => sum + row.revenue, 0);
        assert.ok(
          Math.abs(sumRevenue - Number(expected.revenue)) < 0.01,
          `${groupBy} rows add to ${sumRevenue}, expected ${expected.revenue}`,
        );
        if (groupBy === "month") {
          assert.equal(summary.rows[0].label, "2026-11");
          assert.equal(summary.rows.at(-1).label, "2025-12");
        } else {
          for (let index = 1; index < summary.rows.length; index += 1) {
            assert.ok(
              summary.rows[index - 1].revenue >= summary.rows[index].revenue,
              `${groupBy} rows are not sorted by revenue descending`,
            );
          }
        }
      }

      const ranged = await getSalesSummary(client, DEMO, {
        groupBy: "month",
        dateFrom: "2026-01-01",
        dateTo: "2026-06-30",
        limit: 50,
      });
      assert.equal(ranged.rows.length, 6, "Jan-Jun 2026 should be six months");
      assert.equal(ranged.totals.orders, 25, "Jan-Jun 2026 should have 25 orders");
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("create_order writes header and lines, copies prices, sequences ids and validates", async () => {
    await client.query("BEGIN");
    try {
      await setTenant(DEMO);
      const before = (await rows("SELECT count(*)::int AS orders FROM sales.orders WHERE org_id = $1", [DEMO]))[0].orders;
      const prices = new Map(
        (
          await rows(
            "SELECT name, unit_price::float8 AS unit_price FROM sales.products WHERE org_id = $1 AND lower(name) IN ('stapler', 'tape')",
            [DEMO],
          )
        ).map((row) => [row.name, Number(row.unit_price)]),
      );

      const input = {
        customerEmail: "amina.khan@example.com",
        orderDate: "2026-11-15",
        items: [
          { productName: "Stapler", quantity: 2 },
          { productName: "Tape", quantity: 1 },
        ],
      };
      const first = await createOrder(client, DEMO, input);
      assert.equal(first.orderId, "ORD-202611-06");
      assert.equal(first.items.length, 2);
      assert.ok(Math.abs(first.total - (2 * prices.get("Stapler") + prices.get("Tape"))) < 0.01);
      assert.ok(
        first.items.every((item) => Math.abs(item.unitPrice - prices.get(item.productName)) < 0.01),
        "an order line did not copy the current product price",
      );

      const stored = await rows(
        `SELECT p.name, i.quantity, i.unit_price::float8 AS unit_price
         FROM sales.order_items i
         JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
         WHERE i.org_id = $1 AND i.order_id = $2
         ORDER BY p.name`,
        [DEMO, first.orderId],
      );
      assert.deepEqual(
        stored.map((row) => ({ name: row.name, quantity: row.quantity, unitPrice: Number(row.unit_price) })),
        [
          { name: "Stapler", quantity: 2, unitPrice: prices.get("Stapler") },
          { name: "Tape", quantity: 1, unitPrice: prices.get("Tape") },
        ],
      );

      const second = await createOrder(client, DEMO, {
        customerEmail: "amina.khan@example.com",
        orderDate: "2026-11-15",
        items: [{ productName: "Stapler", quantity: 1 }],
      });
      assert.equal(second.orderId, "ORD-202611-07");
      assert.equal(
        (await rows("SELECT count(*)::int AS orders FROM sales.orders WHERE org_id = $1", [DEMO]))[0].orders,
        before + 2,
      );

      const listed = await listOrders(client, DEMO, { customer: "amina.khan@example.com", limit: 50 });
      assert.ok(listed.orders.some((order) => order.orderId === first.orderId));
      assert.ok(listed.orders.some((order) => order.orderId === second.orderId));

      await assert.rejects(
        () =>
          createOrder(client, DEMO, {
            customerEmail: "amina.khan@example.com",
            orderDate: "2026-11-15",
            items: [
              { productName: "Stapler", quantity: 1 },
              { productName: "stapler", quantity: 2 },
            ],
          }),
        (error) => error instanceof OrderToolError && /only once/i.test(error.message),
      );
      await assert.rejects(
        () =>
          createOrder(client, DEMO, {
            customerEmail: "amina.khan@example.com",
            orderDate: "2999-01-01",
            items: [{ productName: "Stapler", quantity: 1 }],
          }),
        (error) => error instanceof OrderToolError && /future/i.test(error.message),
      );
      await assert.rejects(
        () =>
          createOrder(client, DEMO, {
            customerEmail: "amina.khan@example.com",
            orderDate: "2026-02-30",
            items: [{ productName: "Stapler", quantity: 1 }],
          }),
        (error) => error instanceof OrderToolError && /real date/i.test(error.message),
      );

      let missingCustomer;
      let missingProduct;
      try {
        await createOrder(client, DEMO, {
          customerEmail: "nobody@example.com",
          orderDate: "2026-11-15",
          items: [{ productName: "Stapler", quantity: 1 }],
        });
      } catch (error) {
        missingCustomer = error;
      }
      try {
        await createOrder(client, DEMO, {
          customerEmail: "amina.khan@example.com",
          orderDate: "2026-11-15",
          items: [{ productName: "No Such Product", quantity: 1 }],
        });
      } catch (error) {
        missingProduct = error;
      }
      assert.ok(missingCustomer instanceof OrderToolError);
      assert.ok(missingProduct instanceof OrderToolError);
      assert.equal(missingCustomer.message, ORDER_NOT_FOUND_MESSAGE);
      assert.equal(missingProduct.message, ORDER_NOT_FOUND_MESSAGE);

      assert.equal(
        (await rows("SELECT count(*)::int AS orders FROM sales.orders WHERE org_id = $1", [DEMO]))[0].orders,
        before + 2,
        "a rejected create_order changed the orders count",
      );
    } finally {
      await client.query("ROLLBACK");
    }
  });

  await test("create_order rolls back the order header when a line insert fails", async () => {
    const countOrders = async () =>
      runInTenant(client, DEMO, async (tenantClient) =>
        Number(
          (
            await tenantClient.query(
              "SELECT count(*)::int AS orders FROM sales.orders WHERE org_id = $1",
              [DEMO],
            )
          ).rows[0].orders,
        ),
      );
    const before = await countOrders();

    await assert.rejects(
      () =>
        runInTenant(client, DEMO, (tx) => {
          const failing = {
            query(text, params) {
              if (/INSERT\s+INTO\s+sales\.order_items/i.test(text)) {
                return Promise.reject(new Error("simulated line failure"));
              }
              return tx.query(text, params);
            },
          };
          return createOrder(failing, DEMO, {
            customerEmail: "amina.khan@example.com",
            orderDate: "2026-11-15",
            items: [{ productName: "Stapler", quantity: 1 }],
          });
        }),
      /simulated line failure/,
    );

    assert.equal(await countOrders(), before, "the failed order header was not rolled back");
    const leftover = await runInTenant(client, DEMO, async (tenantClient) =>
      Number(
        (
          await tenantClient.query(
            "SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1 AND order_id = $2",
            [DEMO, "ORD-202611-06"],
          )
        ).rows[0].n,
      ),
    );
    assert.equal(leftover, 0, "the rolled-back order id still exists");
  });

  await test("runInTenant sets app.tenant_id per transaction and clears it afterwards", async () => {
    const inside = await runInTenant(connector, DEMO, async (tenantClient) =>
      String((await tenantClient.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v),
    );
    assert.equal(inside, DEMO);

    const after = (await connector.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v;
    assert.ok(after === null || after === "", `tenant setting leaked after commit: ${JSON.stringify(after)}`);

    await assert.rejects(
      () => runInTenant(connector, "bad id!", async () => "never"),
      /Invalid tenant context/,
    );
    await assert.rejects(
      () =>
        runInTenant(connector, DEMO, async (tenantClient) => {
          await tenantClient.query("SELECT 1");
          throw new Error("boom");
        }),
      /boom/,
    );
    const afterFailure = (await connector.query("SELECT current_setting('app.tenant_id', true) AS v")).rows[0].v;
    assert.ok(
      afterFailure === null || afterFailure === "",
      `tenant setting leaked after rollback: ${JSON.stringify(afterFailure)}`,
    );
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

      await setTenant(DEMO);
      const demoRevenue = await revenueOf(DEMO);
      await setTenant(orgId);
      const seededRevenue = await revenueOf(orgId);
      assert.equal(seededRevenue, demoRevenue);

      // Run the seeded company's question and make sure it does not see the
      // demo company's rows as well: the monthly totals must match exactly.
      await setTenant(DEMO);
      const demoMonths = await rows(BUSINESS_QUESTIONS.monthly_revenue.sql, [DEMO]);
      await setTenant(orgId);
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
  await connector.end().catch(() => {});
  await client.end();
}

console.log(`\n${passed} passed, ${failures.length} failed.`);
if (failures.length > 0) process.exitCode = 1;
