// End-to-end check of the production tools over the real authenticated /mcp
// route. It needs:
//   * a dev server pointed at the TEST branch through the Hyperdrive local
//     connection string (npm run test:http starts it for you);
//   * TEST_DATABASE_URL in the environment (.dev.vars is loaded by the npm
//     script), so this script can copy the demo rows into the new company and
//     clean up after itself. Row-level security is forced on every business
//     table, so every company-scoped read/write here sets the tenant context.
//
// It signs users up through Better Auth and mints a short-lived test token with
// the same local test key as step 4, so the check covers the real token
// verification, the tenant claim, the D1 membership lookup and the pg queries
// through Hyperdrive. Nothing prints a token or a connection string.

import { connect } from "./lib/db.mjs";
import { seedCompany, setTenant } from "./lib/sales-seed.mjs";
import { check, createSingleUser, createTenant, rpc, textOf } from "./lib/test-client.mjs";

const database = await connect({ test: true, applicationName: "learn-mcp-step-06-http-test" });

async function call(who, name, args = {}) {
  return rpc(who.token, "tools/call", { name, arguments: args }, name);
}

async function deleteCompanyRows(orgId) {
  await database.query("BEGIN");
  try {
    await setTenant(database, orgId);
    await database.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
    await database.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
    await database.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
    await database.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
    await database.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
    await database.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
    await database.query("COMMIT");
  } catch (error) {
    await database.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

let tenant;
let other;

try {
  tenant = await createTenant(["http-admin", "http-member"]);
  other = await createSingleUser("http-other");

  await deleteCompanyRows(tenant.admin.orgId);
  await database.query("BEGIN");
  try {
    const counts = await seedCompany(database, tenant.admin.orgId);
    check(counts.customers === 6, `seed copied ${counts.customers} customers, expected 6`);
    await database.query("COMMIT");
  } catch (error) {
    await database.query("ROLLBACK");
    throw error;
  }
  console.log(`PASS seed: copied the demo company into the test user's company (${tenant.admin.orgId})`);

  const schema = await call(tenant.admin, "describe_schema");
  check(!schema.isError, `describe_schema failed: ${textOf(schema)}`);
  const tables = schema.structuredContent?.tables ?? [];
  check(tables.length === 5, `describe_schema returned ${tables.length} tables, expected 5`);
  check(
    tables.every((table) => table.primaryKey[0] === "org_id"),
    "a table's primary key did not start with org_id",
  );
  check(
    !tables.some((table) => table.name === "flat_sales"),
    "describe_schema exposed the staging table",
  );
  console.log("PASS describe_schema: five normalized tables, each keyed by org_id");

  const revenue = await call(tenant.admin, "answer_business_question", { question: "monthly_revenue" });
  check(!revenue.isError, `answer_business_question failed: ${textOf(revenue)}`);
  const months = revenue.structuredContent?.rows ?? [];
  check(months.length === 12, `monthly_revenue returned ${months.length} months, expected 12`);
  check(
    months.every((row) => typeof row.revenue === "number" && row.revenue >= 0),
    "a revenue value was not a number",
  );
  console.log("PASS answer_business_question: twelve months of revenue for the signed-in company");

  const comparison = await call(tenant.admin, "compare_designs", { question: "monthly_revenue" });
  check(!comparison.isError, `compare_designs failed: ${textOf(comparison)}`);
  const result = comparison.structuredContent;
  check(result?.flat?.length === 12 && result?.normalized?.length === 12, "comparison did not return 12 months");
  check(result?.bundledRows === 3, `bundledRows was ${result?.bundledRows}, expected 3`);
  check(
    (result?.anomalies ?? []).some((row) => row.email === "bilal.ahmed@example.com"),
    "the update anomaly was not reported",
  );
  console.log("PASS compare_designs: flat and normalized results with the city anomaly");

  const firstPage = await call(tenant.admin, "list_orders", { limit: 20 });
  check(!firstPage.isError, `list_orders page 1 failed: ${textOf(firstPage)}`);
  const page1 = firstPage.structuredContent?.orders ?? [];
  const cursor = firstPage.structuredContent?.nextCursor;
  check(page1.length === 20, `list_orders page 1 returned ${page1.length} orders, expected 20`);
  check(typeof cursor === "string" && cursor.length > 0, "list_orders page 1 returned no nextCursor");
  check(
    page1.every((order) => order.orderId && order.orderDate && order.customer && typeof order.total === "number"),
    "list_orders page 1 returned an incomplete order row",
  );

  const secondPage = await call(tenant.admin, "list_orders", { limit: 20, cursor });
  check(!secondPage.isError, `list_orders page 2 failed: ${textOf(secondPage)}`);
  const page2 = secondPage.structuredContent?.orders ?? [];
  check(page2.length === 20, `list_orders page 2 returned ${page2.length} orders, expected 20`);
  const page1Ids = new Set(page1.map((order) => order.orderId));
  check(
    page2.every((order) => !page1Ids.has(order.orderId)),
    "list_orders page 2 repeated an order from page 1",
  );
  const allPageIds = [...page1, ...page2].map((order) => order.orderId);
  check(new Set(allPageIds).size === 40, "list_orders pages 1 and 2 did not contain 40 distinct orders");

  const badCursor = await call(tenant.admin, "list_orders", { cursor: "not-a-real-cursor" });
  check(badCursor.isError === true, "list_orders accepted a bad cursor");
  check(textOf(badCursor).toLowerCase().includes("cursor"), "the bad-cursor error was not recoverable");
  console.log("PASS list_orders: two pages of 20 distinct orders, a cursor, and a recoverable bad-cursor error");

  const summary = await call(tenant.admin, "get_sales_summary", { groupBy: "month", limit: 12 });
  check(!summary.isError, `get_sales_summary failed: ${textOf(summary)}`);
  const summaryRows = summary.structuredContent?.rows ?? [];
  const totals = summary.structuredContent?.totals;
  check(summaryRows.length === 12, `get_sales_summary returned ${summaryRows.length} months, expected 12`);
  check(totals?.orders === 51, `get_sales_summary totals.orders was ${totals?.orders}, expected 51`);
  check(totals?.units > 0 && typeof totals?.revenue === "number", "get_sales_summary totals were incomplete");
  const rowRevenue = summaryRows.reduce((sum, row) => sum + row.revenue, 0);
  check(Math.abs(rowRevenue - totals.revenue) < 0.01, "summary month rows did not add up to totals.revenue");
  console.log("PASS get_sales_summary: twelve months with totals that match the rows");

  const created = await call(tenant.admin, "create_order", {
    customerEmail: "amina.khan@example.com",
    orderDate: "2026-12-01",
    items: [
      { productName: "Stapler", quantity: 2 },
      { productName: "Tape", quantity: 1 },
    ],
  });
  check(!created.isError, `create_order failed: ${textOf(created)}`);
  const order = created.structuredContent;
  check(/^ORD-202612-\d+$/.test(order?.orderId ?? ""), `create_order returned unexpected id ${order?.orderId}`);
  check(Math.abs((order?.total ?? 0) - 11.25) < 0.01, `create_order total was ${order?.total}, expected 11.25`);
  check(order?.items?.length === 2, `create_order returned ${order?.items?.length} lines, expected 2`);

  const afterCreate = await call(tenant.admin, "list_orders", {
    customer: "amina.khan@example.com",
    limit: 50,
  });
  check(!afterCreate.isError, `list_orders after create_order failed: ${textOf(afterCreate)}`);
  check(
    (afterCreate.structuredContent?.orders ?? []).some((row) => row.orderId === order.orderId),
    "the created order did not appear in the company's list_orders",
  );
  console.log(`PASS create_order: created ${order.orderId} and listed it with filters`);

  const otherRevenue = await call(other, "answer_business_question", { question: "monthly_revenue" });
  check(!otherRevenue.isError, `a new company's question failed: ${textOf(otherRevenue)}`);
  check(
    (otherRevenue.structuredContent?.rows ?? []).length === 0,
    "a new company saw another company's revenue",
  );

  const otherOrders = await call(other, "list_orders", { limit: 50 });
  check(!otherOrders.isError, `a new company's list_orders failed: ${textOf(otherOrders)}`);
  check((otherOrders.structuredContent?.orders ?? []).length === 0, "a new company saw another company's orders");
  const otherSummary = await call(other, "get_sales_summary", { groupBy: "month" });
  check(!otherSummary.isError, `a new company's get_sales_summary failed: ${textOf(otherSummary)}`);
  check(
    (otherSummary.structuredContent?.totals?.orders ?? -1) === 0,
    "a new company saw another company's summary totals",
  );

  const foreignCreate = await call(other, "create_order", {
    customerEmail: "amina.khan@example.com",
    orderDate: "2026-12-01",
    items: [{ productName: "Stapler", quantity: 1 }],
  });
  check(foreignCreate.isError === true, "a new company created an order for another company's customer");
  check(
    textOf(foreignCreate).includes("customer email or one of the product names was not found"),
    "the foreign create_order error was not the identical not-found message",
  );
  console.log("PASS isolation: another company sees no orders, summaries or customers from the first");

  const memberRefused = await call(tenant.member, "list_company_members");
  check(memberRefused.isError === true, "a member called the admin-only tool");
  check(textOf(memberRefused).includes("Forbidden (403)"), "the member refusal was not a 403-style error");
  console.log("PASS role: a member is refused by list_company_members");

  const adminMembers = await call(tenant.admin, "list_company_members");
  check(!adminMembers.isError, `admin list_company_members failed: ${textOf(adminMembers)}`);
  check((adminMembers.structuredContent?.members ?? []).length === 2, "admin saw the wrong number of members");
  console.log("PASS role: the admin sees both members");

  console.log("PASS: authenticated production tools and tenant isolation");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (tenant) await deleteCompanyRows(tenant.admin.orgId).catch(() => {});
  if (other) await deleteCompanyRows(other.orgId).catch(() => {});
  await database.end();
}
