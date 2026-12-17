// Row-level security proof for step 6, run as the connector role against
// TEST_CONNECTOR_DATABASE_URL (and as the owner role only for setup and for the
// dynamic query check).
//
// Three layers:
//   1. Role checks: stockroom_app has no BYPASSRLS, cannot create tables, cannot
//      TRUNCATE, cannot UPDATE or DELETE, and can only INSERT new orders/lines.
//   2. Catalog-driven policy checks: every table in sales/staging with an org_id
//      column has ENABLE + FORCE row level security and a policy for ALL with
//      both USING and WITH CHECK on current_setting('app.tenant_id', true).
//   3. A data matrix: company A tries every table and every tool while company
//      B's rows sit in the same database. A must never see or write B's rows.
//
// The planted bugs prove the tests can fail:
//   * Bug 1: policy WITH CHECK (true) on sales.orders -> the matrix's foreign
//     write attempt succeeds and the matrix reports a failure.
//   * Bug 2: list_orders run outside forTenant() -> the matrix sees no rows and
//     reports a failure.
//   * Bug 3: list_orders without its org_id filter -> under RLS the matrix still
//     passes (the database hides B), so the static and dynamic query checks
//     catch it instead. The dynamic check needs an owner role with BYPASSRLS;
//     when the owner does not bypass RLS it is skipped and reported, while the
//     static check still catches the missing org_id condition.

import { connect } from "./lib/db.mjs";
import { seedCompany, setTenant } from "./lib/sales-seed.mjs";
import {
  ANOMALY_SQL,
  BUNDLED_ROWS_SQL,
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  COMPARE_QUESTIONS,
  COMPARE_QUESTION_NAMES,
} from "../src/business.ts";
import { runInTenant } from "../src/db.ts";
import {
  ORDER_NOT_FOUND_MESSAGE,
  ORDER_SQL,
  OrderToolError,
  createOrder,
  escapeLike,
  getSalesSummary,
  listOrders,
} from "../src/orders.ts";
import { dynamicQueryCheck, staticQueryCheck } from "./lib/query-check.mjs";

const owner = await connect({ test: true, applicationName: "learn-mcp-step-06-rls-owner" });
const connector = await connect({
  test: true,
  connector: true,
  applicationName: "learn-mcp-step-06-rls-connector",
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

const stamp = Date.now().toString(36);
const orgA = `rls-a-${stamp}`;
const orgB = `rls-b-${stamp}`;
const bCustomerName = `B Only Customer ${stamp}`;
const bCustomerEmail = `b-only-${stamp}@example.test`;
const bProductName = `B Only Product ${stamp}`;

// The sql (and its mapping) for bug 3: the org_id condition is removed but
// $1 is still passed so the SQL keeps its parameter types.
const BUGGY_LIST_ORDERS_SQL = ORDER_SQL.listOrders.replace(
  "WHERE o.org_id = $1",
  "WHERE ($1::text IS NOT NULL)",
);
if (BUGGY_LIST_ORDERS_SQL === ORDER_SQL.listOrders || BUGGY_LIST_ORDERS_SQL.includes("o.org_id = $1")) {
  throw new Error("Could not build the bug 3 query");
}

function encodeCursor(orderDate, orderId) {
  const bytes = new TextEncoder().encode(JSON.stringify({ d: orderDate, id: orderId }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function buggyListOrders(client, _orgId, input) {
  const limit = input.limit ?? 20;
  const customerPattern = input.customer ? `%${escapeLike(input.customer)}%` : null;
  const productPattern = input.product ? `%${escapeLike(input.product)}%` : null;
  const result = await client.query(BUGGY_LIST_ORDERS_SQL, [
    _orgId,
    input.dateFrom ?? null,
    input.dateTo ?? null,
    customerPattern,
    productPattern,
    null,
    null,
    limit + 1,
  ]);
  const rows = result.rows.map((row) => ({
    orderId: String(row.order_id),
    orderDate: String(row.order_date),
    customer: String(row.customer),
    items: Number(row.items ?? 0),
    total: Number(row.total ?? 0),
  }));
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  return {
    orders: page,
    nextCursor: hasMore && last ? encodeCursor(last.orderDate, last.orderId) : null,
  };
}

async function transaction(client, fn) {
  await client.query("BEGIN");
  try {
    const result = await fn();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function expectPgError(client, sql, params, code, label) {
  await client.query("BEGIN");
  try {
    let caught = null;
    try {
      await client.query(sql, params);
    } catch (error) {
      caught = error;
    }
    assert(caught, `${label}: statement succeeded but should have been refused`);
    assertEqual(String(caught.code), String(code), `${label}: wrong PostgreSQL error`);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

async function countForeignRows(client, table, orgId, otherOrgId) {
  const result = await client.query(
    `SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE org_id <> $1)::int AS foreign_rows,
       count(*) FILTER (WHERE org_id = $2)::int AS target_rows
     FROM ${table}`,
    [orgId, otherOrgId],
  );
  return result.rows[0];
}

const orgTables = [];

async function setup() {
  await transaction(owner, async () => {
    await seedCompany(owner, orgA);
    await seedCompany(owner, orgB);
    await setTenant(owner, orgB);

    // Make B unmistakable: one renamed customer and product, and all B orders
    // and flat rows moved forward one year, so any cross-company read changes
    // labels, dates, totals and month counts.
    await owner.query(
      `UPDATE sales.customers SET name = $1, email = $2
       WHERE org_id = $3 AND customer_id = 1`,
      [bCustomerName, bCustomerEmail, orgB],
    );
    await owner.query(
      `UPDATE sales.products SET name = $1
       WHERE org_id = $2 AND product_id = 1`,
      [bProductName, orgB],
    );
    await owner.query(
      `UPDATE sales.orders SET order_date = (order_date + interval '1 year')::date
       WHERE org_id = $1`,
      [orgB],
    );
    await owner.query(
      `UPDATE staging.flat_sales
       SET order_date = (order_date + interval '1 year')::date
       WHERE org_id = $1`,
      [orgB],
    );
    await owner.query(
      `UPDATE staging.flat_sales
       SET customer_name = $1, customer_email = $2
       WHERE org_id = $3 AND customer_email = 'amina.khan@example.com'`,
      [bCustomerName, bCustomerEmail, orgB],
    );
    await owner.query(
      `UPDATE staging.flat_sales
       SET product_name = $1
       WHERE org_id = $2 AND product_name = 'Stapler'`,
      [bProductName, orgB],
    );
  });

  const tables = await owner.query(
    `SELECT n.nspname AS schema_name, c.relname AS table_name
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a
       ON a.attrelid = c.oid AND a.attname = 'org_id' AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname IN ('sales', 'staging') AND c.relkind = 'r'
     ORDER BY 1, 2`,
  );
  for (const row of tables.rows) orgTables.push(`${row.schema_name}.${row.table_name}`);
}

async function cleanupOrg(orgId) {
  await transaction(owner, async () => {
    await setTenant(owner, orgId);
    await owner.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
    await owner.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
  });
}

function markerIn(value) {
  const text = JSON.stringify(value ?? null);
  return text.includes("B Only") || text.includes("b-only-");
}

// Attempt to write a row for another company from inside A's tenant context.
// Healthy RLS refuses this (SQLSTATE 42501). With a WITH CHECK (true) policy
// on sales.orders the insert succeeds and the matrix reports it.
async function matrixForeignWrite(client, orgId, otherOrgId) {
  const problems = [];
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    try {
      await client.query(
        `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
         VALUES ($1, $2, 1, '2026-01-01')`,
        [otherOrgId, `ORD-RLS-PROBE-${stamp}`],
      );
      problems.push("foreign write: wrote an order for another company");
    } catch (error) {
      if (String(error.code) !== "42501") {
        problems.push(`foreign write: expected RLS refusal 42501, got ${error.code ?? "error"}: ${messageOf(error)}`);
      }
    }
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
  return problems;
}

async function expectedFor(orgId) {
  return runInTenant(connector, orgId, async (client) => {
    const totals = (
      await client.query(
        `SELECT
           count(DISTINCT o.order_id)::int AS orders,
           coalesce(sum(i.quantity), 0)::int AS units,
           round(coalesce(sum(i.quantity * i.unit_price), 0)::numeric, 2)::float8 AS revenue
         FROM sales.orders o
         JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE o.org_id = $1`,
        [orgId],
      )
    ).rows[0];
    const flat = (
      await client.query(
        `SELECT
           count(*)::int AS rows,
           round(coalesce(sum(quantity * unit_price), 0)::numeric, 2)::float8 AS revenue
         FROM staging.flat_sales
         WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0];
    const prices = (
      await client.query(
        `SELECT name, unit_price::float8 AS unit_price
         FROM sales.products WHERE org_id = $1 AND lower(name) IN ('stapler', 'tape')`,
        [orgId],
      )
    ).rows;
    return { totals, flat, prices };
  });
}

async function runToolMatrix(
  client,
  orgId,
  otherOrgId,
  {
    execute = (fn) => runInTenant(client, orgId, fn),
    listOrdersImpl = listOrders,
    createOrderImpl = createOrder,
  } = {},
) {
  const problems = [];
  const note = (label, error) => problems.push(`${label}: ${messageOf(error)}`);
  const expect = (condition, message) => {
    if (!condition) problems.push(message);
  };

  const expected = await expectedFor(orgId);
  const totalOrders = expected.totals.orders;
  const totalRevenue = expected.totals.revenue;
  const totalUnits = expected.totals.units;

  // list_orders: a page of A's orders only, with a cursor.
  try {
    const page = await execute((c) => listOrdersImpl(c, orgId, { limit: 20 }));
    expect(page.orders.length === Math.min(20, totalOrders), `list_orders returned ${page.orders.length} rows, expected ${Math.min(20, totalOrders)}`);
    expect(page.orders.length > 0, "list_orders returned no rows");
    expect((page.nextCursor !== null) === (totalOrders > 20), "list_orders nextCursor did not match whether more rows exist");
    expect(!markerIn(page), "list_orders leaked another company's marker");
    expect(page.orders.every((order) => order.orderId && order.orderDate && order.customer), "list_orders returned an incomplete row");
  } catch (error) {
    note("list_orders", error);
  }

  // get_sales_summary: totals and group sums match A only.
  for (const groupBy of ["month", "product", "customer"]) {
    try {
      const summary = await execute((c) => getSalesSummary(c, orgId, { groupBy, limit: 12 }));
      const totals = summary.totals;
      expect(totals.orders === totalOrders, `get_sales_summary(${groupBy}) orders ${totals.orders} != ${totalOrders}`);
      expect(totals.units === totalUnits, `get_sales_summary(${groupBy}) units ${totals.units} != ${totalUnits}`);
      expect(Math.abs(totals.revenue - totalRevenue) < 0.01, `get_sales_summary(${groupBy}) revenue ${totals.revenue} != ${totalRevenue}`);
      expect(!markerIn(summary), `get_sales_summary(${groupBy}) leaked another company's marker`);
      const rowRevenue = summary.rows.reduce((sum, row) => sum + row.revenue, 0);
      expect(Math.abs(rowRevenue - totalRevenue) < 0.01, `get_sales_summary(${groupBy}) rows add to ${rowRevenue}, expected ${totalRevenue}`);
      if (groupBy === "month") {
        expect(summary.rows.length === 12, `get_sales_summary(month) returned ${summary.rows.length} months, expected 12`);
      }
    } catch (error) {
      note(`get_sales_summary(${groupBy})`, error);
    }
  }

  // answer_business_question: every fixed query returns A's rows only.
  const questionRows = new Map();
  for (const question of BUSINESS_QUESTION_NAMES) {
    try {
      const result = await execute((c) => c.query(BUSINESS_QUESTIONS[question].sql, [orgId]));
      const rows = result.rows;
      questionRows.set(question, rows);
      expect(rows.length > 0, `answer_business_question(${question}) returned no rows`);
      expect(!markerIn(rows), `answer_business_question(${question}) leaked another company's marker`);
    } catch (error) {
      note(`answer_business_question(${question})`, error);
    }
  }
  const sumField = (rows, field) => rows.reduce((sum, row) => sum + Number(row[field] ?? 0), 0);
  const checkQuestion = (question, condition, message) => {
    const rows = questionRows.get(question);
    if (!rows) return; // already reported
    if (!condition(rows)) problems.push(`answer_business_question(${question}): ${message}`);
  };
  checkQuestion("monthly_revenue", (rows) => rows.length === 12 && Math.abs(sumField(rows, "revenue") - totalRevenue) < 0.01, "months or revenue do not match company A");
  checkQuestion("revenue_by_category", (rows) => Math.abs(sumField(rows, "revenue") - totalRevenue) < 0.01, "revenue does not match company A");
  checkQuestion("average_order_value", (rows) => rows.length === 1 && Number(rows[0].orders) === totalOrders && Math.abs(Number(rows[0].revenue) - totalRevenue) < 0.01, "orders or revenue do not match company A");
  checkQuestion("units_by_product", (rows) => sumField(rows, "units") === totalUnits, "units do not match company A");
  checkQuestion("revenue_by_city", (rows) => Math.abs(sumField(rows, "revenue") - totalRevenue) < 0.01, "revenue does not match company A");
  checkQuestion("customer_last_order", (rows) => Math.abs(sumField(rows, "lifetime_revenue") - totalRevenue) < 0.01, "lifetime revenue does not match company A");
  checkQuestion("best_month", (rows) => rows.length === 1 && String(rows[0].month) <= "2026-11", "best month is outside company A's months");

  // compare_designs: flat and normalized sides, anomalies and bundled rows.
  for (const question of COMPARE_QUESTION_NAMES) {
    const definition = COMPARE_QUESTIONS[question];
    for (const [side, sql] of [
      ["flat", definition.flatSql],
      ["normalized", definition.normalizedSql],
    ]) {
      try {
        const result = await execute((c) => c.query(sql, [orgId]));
        expect(result.rows.length > 0, `compare_designs(${question}:${side}) returned no rows`);
        expect(!markerIn(result.rows), `compare_designs(${question}:${side}) leaked another company's marker`);
        if (question === "monthly_revenue") {
          const revenue = sumField(result.rows, "revenue");
          const wanted = side === "flat" ? expected.flat.revenue : totalRevenue;
          expect(Math.abs(revenue - wanted) < 0.01, `compare_designs(${question}:${side}) revenue ${revenue} != ${wanted}`);
          if (side === "flat") expect(result.rows.length === 12, `compare_designs(flat monthly) returned ${result.rows.length} months, expected 12`);
        }
        if (question === "customer_cities" && side === "flat") {
          expect(
            sumField(result.rows, "records") === expected.flat.rows,
            `compare_designs(flat customer_cities) records do not equal company A's flat rows`,
          );
        }
      } catch (error) {
        note(`compare_designs(${question}:${side})`, error);
      }
    }
  }
  try {
    const anomalies = await execute((c) => c.query(ANOMALY_SQL, [orgId]));
    expect(anomalies.rows.length === 1, `compare_designs anomalies returned ${anomalies.rows.length} rows, expected 1`);
    expect(!markerIn(anomalies.rows), "compare_designs anomalies leaked another company's marker");
  } catch (error) {
    note("compare_designs(anomalies)", error);
  }
  try {
    const bundled = await execute((c) => c.query(BUNDLED_ROWS_SQL, [orgId]));
    expect(Number(bundled.rows[0]?.bundled_rows) === 3, `compare_designs bundledRows was ${bundled.rows[0]?.bundled_rows}, expected 3`);
  } catch (error) {
    note("compare_designs(bundled)", error);
  }

  // create_order: a valid write lands in A, is invisible to B through the tool,
  // and "not found" is identical for a missing customer and product.
  let createdId = null;
  try {
    const stapler = expected.prices.find((row) => row.name.toLowerCase() === "stapler");
    const tape = expected.prices.find((row) => row.name.toLowerCase() === "tape");
    const created = await execute((c) =>
      createOrderImpl(c, orgId, {
        customerEmail: "amina.khan@example.com",
        // An existing month, so the 12-month summary keeps all its rows.
        orderDate: "2026-11-15",
        items: [
          { productName: "Stapler", quantity: 2 },
          { productName: "Tape", quantity: 1 },
        ],
      }),
    );
    createdId = created.orderId;
    expect(/^ORD-202611-\d+$/.test(created.orderId), `create_order returned unexpected id ${created.orderId}`);
    expect(created.items.length === 2, `create_order returned ${created.items.length} lines, expected 2`);
    const wantedTotal = stapler && tape ? Number((stapler.unit_price * 2 + tape.unit_price).toFixed(2)) : null;
    if (wantedTotal !== null) {
      expect(Math.abs(created.total - wantedTotal) < 0.01, `create_order total ${created.total} != ${wantedTotal}`);
    }
    const ownList = await execute((c) =>
      listOrdersImpl(c, orgId, { customer: "amina.khan@example.com", limit: 50 }),
    );
    expect(ownList.orders.some((order) => order.orderId === createdId), "create_order's row is missing from the company's list_orders");
    const otherList = await runInTenant(client, otherOrgId, (c) =>
      listOrders(c, otherOrgId, { dateFrom: "2026-11-01", dateTo: "2026-11-30", limit: 50 }),
    );
    expect(!otherList.orders.some((order) => order.orderId === createdId), "another company's list_orders sees the created order");
  } catch (error) {
    note("create_order valid", error);
  }

  for (const [label, input] of [
    [
      "missing/foreign customer",
      {
        customerEmail: bCustomerEmail,
        orderDate: "2026-11-15",
        items: [{ productName: "Stapler", quantity: 1 }],
      },
    ],
    [
      "foreign product",
      {
        customerEmail: "amina.khan@example.com",
        orderDate: "2026-11-15",
        items: [{ productName: bProductName, quantity: 1 }],
      },
    ],
  ]) {
    try {
      let caught = null;
      try {
        await execute((c) => createOrderImpl(c, orgId, input));
      } catch (error) {
        caught = error;
      }
      expect(
        caught instanceof OrderToolError && caught.message === ORDER_NOT_FOUND_MESSAGE,
        `create_order (${label}) did not return the identical not-found message (got ${caught ? messageOf(caught) : "success"})`,
      );
    } catch (error) {
      note(`create_order (${label})`, error);
    }
  }

  return problems;
}

async function assertHealthyForeignWrite() {
  const problems = await matrixForeignWrite(connector, orgA, orgB);
  assert(
    problems.length === 0,
    `the healthy policy did not refuse a foreign write: ${problems.join("; ")}`,
  );
}

try {
  await setup();

  await test("connector role has no BYPASSRLS, no schema rights and least-privilege table grants", async () => {
    const role = (
      await connector.query(
        `SELECT current_user AS name, rolbypassrls, rolsuper, rolcreatedb, rolcreaterole
         FROM pg_roles WHERE rolname = current_user`,
      )
    ).rows[0];
    assertEqual(role.name, "stockroom_app", "connector role name");
    assertEqual(role.rolbypassrls, false, "connector rolbypassrls");
    assertEqual(role.rolsuper, false, "connector rolsuper");
    assertEqual(role.rolcreatedb, false, "connector rolcreatedb");
    assertEqual(role.rolcreaterole, false, "connector rolcreaterole");

    const schemaRights = (
      await connector.query(
        `SELECT
           has_schema_privilege(current_user, 'sales', 'CREATE') AS sales_create,
           has_schema_privilege(current_user, 'staging', 'CREATE') AS staging_create,
           has_schema_privilege(current_user, 'sales', 'USAGE') AS sales_usage,
           has_schema_privilege(current_user, 'staging', 'USAGE') AS staging_usage`,
      )
    ).rows[0];
    assertEqual(schemaRights.sales_create, false, "connector CREATE on sales");
    assertEqual(schemaRights.staging_create, false, "connector CREATE on staging");
    assertEqual(schemaRights.sales_usage, true, "connector USAGE on sales");
    assertEqual(schemaRights.staging_usage, true, "connector USAGE on staging");

    const grants = (
      await connector.query(
        `SELECT
           has_table_privilege(current_user, 'sales.orders', 'SELECT') AS orders_select,
           has_table_privilege(current_user, 'sales.orders', 'INSERT') AS orders_insert,
           has_table_privilege(current_user, 'sales.orders', 'UPDATE') AS orders_update,
           has_table_privilege(current_user, 'sales.orders', 'DELETE') AS orders_delete,
           has_table_privilege(current_user, 'sales.orders', 'TRUNCATE') AS orders_truncate,
           has_table_privilege(current_user, 'sales.customers', 'INSERT') AS customers_insert,
           has_table_privilege(current_user, 'staging.flat_sales', 'SELECT') AS flat_select,
           has_table_privilege(current_user, 'staging.flat_sales', 'INSERT') AS flat_insert,
           has_table_privilege(current_user, 'public.schema_migrations', 'SELECT') AS migrations_select`,
      )
    ).rows[0];
    assertEqual(grants.orders_select, true, "connector SELECT on sales.orders");
    assertEqual(grants.orders_insert, true, "connector INSERT on sales.orders");
    assertEqual(grants.orders_update, false, "connector UPDATE on sales.orders");
    assertEqual(grants.orders_delete, false, "connector DELETE on sales.orders");
    assertEqual(grants.orders_truncate, false, "connector TRUNCATE on sales.orders");
    assertEqual(grants.customers_insert, false, "connector INSERT on sales.customers");
    assertEqual(grants.flat_select, true, "connector SELECT on staging.flat_sales");
    assertEqual(grants.flat_insert, false, "connector INSERT on staging.flat_sales");
    assertEqual(grants.migrations_select, false, "connector SELECT on public.schema_migrations");

    const ownerTruncate = (
      await owner.query(
        `SELECT has_table_privilege(current_user, 'sales.orders', 'TRUNCATE') AS orders_truncate`
      )
    ).rows[0];
    assertEqual(ownerTruncate.orders_truncate, false, "owner TRUNCATE on sales.orders");
  });

  await test("connector is refused DDL, TRUNCATE, UPDATE, DELETE and migration-table reads", async () => {
    await expectPgError(
      connector,
      "CREATE TABLE sales.rls_should_not_exist (id int)",
      [],
      "42501",
      "create table",
    );
    await expectPgError(connector, "TRUNCATE sales.orders CASCADE", [], "42501", "truncate orders");
    await expectPgError(
      connector,
      "UPDATE sales.orders SET order_date = order_date WHERE org_id = $1",
      [orgA],
      "42501",
      "update orders",
    );
    await expectPgError(
      connector,
      "DELETE FROM sales.orders WHERE org_id = $1",
      [orgA],
      "42501",
      "delete orders",
    );
    await expectPgError(
      connector,
      "INSERT INTO sales.customers (org_id, name, email, city) VALUES ($1, 'X', 'x@example.test', 'X')",
      [orgA],
      "42501",
      "insert customers",
    );
    await expectPgError(
      connector,
      "SELECT count(*) FROM public.schema_migrations",
      [],
      "42501",
      "read schema_migrations",
    );
  });

  await test("every business table has ENABLE + FORCE RLS and one ALL policy with USING and WITH CHECK", async () => {
    const tables = (
      await owner.query(
        `SELECT
           n.nspname AS schema_name,
           c.relname AS table_name,
           c.relrowsecurity,
           c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a
           ON a.attrelid = c.oid AND a.attname = 'org_id' AND a.attnum > 0 AND NOT a.attisdropped
         WHERE n.nspname IN ('sales', 'staging') AND c.relkind = 'r'
         ORDER BY 1, 2`,
      )
    ).rows;
    assert(tables.length >= 6, `expected at least 6 business tables with org_id, found ${tables.length}`);
    assertEqual(orgTables.length, tables.length, "catalog table list length");

    for (const table of tables) {
      const label = `${table.schema_name}.${table.table_name}`;
      assertEqual(table.relrowsecurity, true, `${label} relrowsecurity`);
      assertEqual(table.relforcerowsecurity, true, `${label} relforcerowsecurity`);
      const policies = (
        await owner.query(
          `SELECT
             polname,
             polcmd,
             polpermissive,
             pg_get_expr(polqual, polrelid) AS qual,
             pg_get_expr(polwithcheck, polrelid) AS with_check
           FROM pg_policy
           WHERE polrelid = $1::regclass`,
          [`${table.schema_name}.${table.table_name}`],
        )
      ).rows;
      assertEqual(policies.length, 1, `${label} policy count`);
      const policy = policies[0];
      assertEqual(policy.polname, "tenant_isolation", `${label} policy name`);
      assertEqual(policy.polcmd, "*", `${label} policy command (ALL)`);
      assertEqual(policy.polpermissive, true, `${label} policy permissive`);
      for (const [clause, expression] of [
        ["USING", policy.qual],
        ["WITH CHECK", policy.with_check],
      ]) {
        assert(typeof expression === "string" && expression.length > 0, `${label} has no ${clause}`);
        assert(expression.includes("app.tenant_id"), `${label} ${clause} does not use app.tenant_id`);
        assert(expression.includes("org_id"), `${label} ${clause} does not use org_id`);
        assert(expression.trim() !== "true", `${label} ${clause} is true`);
      }
    }
  });

  await test("no SECURITY DEFINER function or view/materialized view is reachable in the app schemas", async () => {
    const dangerousFunctions = (
      await owner.query(
        `SELECT n.nspname AS schema_name, p.proname
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`,
      )
    ).rows;
    assertEqual(
      dangerousFunctions.length,
      0,
      `connector can execute SECURITY DEFINER functions: ${dangerousFunctions
        .map((row) => `${row.schema_name}.${row.proname}`)
        .join(", ")}`,
    );

    const views = (
      await owner.query(
        `SELECT n.nspname AS schema_name, c.relname, c.relkind
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('sales', 'staging') AND c.relkind IN ('v', 'm')`,
      )
    ).rows;
    assertEqual(
      views.length,
      0,
      `views or materialized views exist in sales/staging: ${views
        .map((row) => `${row.schema_name}.${row.relname}`)
        .join(", ")}`,
    );
  });

  await test("with no tenant set, every accessible table returns zero rows (fails closed)", async () => {
    for (const table of orgTables) {
      const [schema, name] = table.split(".");
      const canSelect = (
        await connector.query("SELECT has_table_privilege(current_user, $1, 'SELECT') AS ok", [
          table,
        ])
      ).rows[0].ok;
      await connector.query("BEGIN");
      try {
        await connector.query("SELECT set_config('app.tenant_id', '', true)");
        if (canSelect) {
          const count = (await connector.query(`SELECT count(*)::int AS n FROM ${schema}.${name}`)).rows[0].n;
          assertEqual(count, 0, `${table} rows with no tenant set`);
        } else {
          let caught = null;
          try {
            await connector.query(`SELECT count(*) FROM ${schema}.${name}`);
          } catch (error) {
            caught = error;
          }
          assert(caught && String(caught.code) === "42501", `${table} is not readable but was not refused with 42501`);
        }
      } finally {
        await connector.query("ROLLBACK").catch(() => {});
      }
    }
  });

  await test("data matrix: company A sees only its rows in every accessible table", async () => {
    for (const table of orgTables) {
      const canSelect = (
        await connector.query("SELECT has_table_privilege(current_user, $1, 'SELECT') AS ok", [
          table,
        ])
      ).rows[0].ok;
      if (!canSelect) {
        let caught = null;
        try {
          await connector.query(`SELECT count(*) FROM ${table}`);
        } catch (error) {
          caught = error;
        }
        assert(caught && String(caught.code) === "42501", `${table}: connector can read a table it has no grant on`);
        continue;
      }
      const counts = await runInTenant(connector, orgA, (client) =>
        countForeignRows(client, table, orgA, orgB),
      );
      assert(counts.total > 0, `${table}: company A has no rows to test`);
      assertEqual(counts.foreign_rows, 0, `${table}: company A saw foreign rows`);
      assertEqual(counts.target_rows, 0, `${table}: company A saw company B's rows`);
    }
  });

  await test("healthy policy refuses a foreign write", async () => {
    await assertHealthyForeignWrite();
  });

  await test("data matrix: every tool returns company A's data only and create_order writes for A only", async () => {
    const problems = await runToolMatrix(connector, orgA, orgB);
    assert(problems.length === 0, problems.join("; "));
  });

  await test("planted bug 1: policy WITH CHECK (true) is caught by the matrix's foreign write", async () => {
    await owner.query(
      "ALTER POLICY tenant_isolation ON sales.orders WITH CHECK (true)",
    );
    try {
      const problems = await matrixForeignWrite(connector, orgA, orgB);
      assert(
        problems.some((problem) => problem.includes("foreign write")),
        "the matrix did not catch WITH CHECK (true)",
      );
    } finally {
      await owner.query(
        "ALTER POLICY tenant_isolation ON sales.orders WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))",
      );
    }
    await assertHealthyForeignWrite();
  });

  await test("planted bug 2: a tool query outside forTenant is caught by the matrix", async () => {
    // Clear the connection's tenant setting, then call the tool directly with
    // no transaction and no set_config: exactly the query-outside-forTenant bug.
    await connector.query("SELECT set_config('app.tenant_id', '', false)");
    try {
      const problems = await runToolMatrix(connector, orgA, orgB, {
        execute: (fn) => fn(connector),
      });
      assert(problems.length > 0, "the matrix did not catch a query outside forTenant");
      assert(
        problems.some((problem) => problem.startsWith("list_orders")),
        `the matrix failures did not include list_orders: ${problems.join("; ")}`,
      );
    } finally {
      await connector.query("SELECT set_config('app.tenant_id', '', false)");
    }
  });

  await test("planted bug 3: the matrix passes under RLS, while the query check catches the missing org_id filter", async () => {
    // The matrix, with RLS still active, cannot see company B even when the tool
    // query has no org_id condition.
    const matrixProblems = await runToolMatrix(connector, orgA, orgB, {
      listOrdersImpl: buggyListOrders,
    });
    assert(
      matrixProblems.length === 0,
      `the matrix unexpectedly caught the RLS-protected bug 3: ${matrixProblems.join("; ")}`,
    );

    // The static check sees the missing org_id condition in the tool SQL.
    const staticResult = staticQueryCheck([
      { name: "bug3:list_orders_without_org_id", sql: BUGGY_LIST_ORDERS_SQL },
    ]);
    assert(
      staticResult.failures.some((failure) => failure.startsWith("bug3:list_orders_without_org_id")),
      "the static query check did not catch the missing org_id filter",
    );

    // The dynamic check runs the query as the owner (which bypasses RLS on
    // Neon) and compares it with the connector's tenant-scoped result.
    const dynamicResult = await dynamicQueryCheck({
      owner,
      connector,
      orgA,
      orgB,
      listOrdersImpl: buggyListOrders,
      onlyListOrders: true,
    });
    if (dynamicResult.skipped) {
      console.log(`    ${dynamicResult.skipped}`);
    } else {
      assert(
        dynamicResult.failures.some((failure) => failure.startsWith("list_orders")),
        `the dynamic query check did not catch bug 3: ${dynamicResult.failures.join("; ")}`,
      );
    }
  });

  await test("query checks pass on the real tool queries", async () => {
    const staticResult = staticQueryCheck();
    assert(
      staticResult.failures.length === 0,
      `static query check failures: ${staticResult.failures.join("; ")}`,
    );
    const ownerRole = (
      await owner.query(
        "SELECT current_user AS name, rolbypassrls FROM pg_roles WHERE rolname = current_user",
      )
    ).rows[0];
    console.log(`    owner role: ${ownerRole.name}, rolbypassrls=${ownerRole.rolbypassrls}`);
    const dynamicResult = await dynamicQueryCheck({ owner, connector, orgA, orgB });
    if (dynamicResult.skipped) {
      console.log(`    ${dynamicResult.skipped}`);
    } else {
      assert(
        dynamicResult.failures.length === 0,
        `dynamic query check failures: ${dynamicResult.failures.join("; ")}`,
      );
    }
  });
} finally {
  // Restore the policy in case a failure left it altered, then remove the two
  // test companies. Both steps are best-effort so the original error survives.
  await owner
    .query(
      "ALTER POLICY tenant_isolation ON sales.orders WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))",
    )
    .catch(() => {});
  await cleanupOrg(orgA).catch(() => {});
  await cleanupOrg(orgB).catch(() => {});
  await connector.end().catch(() => {});
  await owner.end().catch(() => {});
}

console.log(`\n${passed} passed, ${failures.length} failed.`);
if (failures.length > 0) process.exitCode = 1;
