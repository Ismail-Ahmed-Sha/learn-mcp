// End-to-end check of the read-only tools over the real authenticated /mcp
// route. It needs two things:
//   * a dev server pointed at TEST_DATABASE_URL (never the development branch),
//     for example: npm run dev -- --port 8789
//     (start Wrangler with DATABASE_URL set to the test connection string);
//   * TEST_DATABASE_URL in the environment (.dev.vars is loaded by the npm
//     script), so this script can copy the demo rows into the new company.
//
// It signs users up through Better Auth and mints a short-lived test token with
// the same local test key as step 4, so the check covers the real token
// verification, the tenant claim, the D1 membership lookup and the pg queries.
// Nothing prints a token or a connection string.

import { connect } from "./lib/db.mjs";
import { seedCompany } from "./lib/sales-seed.mjs";
import { check, createSingleUser, createTenant, rpc, textOf } from "./lib/test-client.mjs";

const database = await connect({ test: true, applicationName: "learn-mcp-step-05-http-test" });

async function call(who, name, args = {}) {
  return rpc(who.token, "tools/call", { name, arguments: args }, name);
}

async function deleteCompanyRows(orgId) {
  await database.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [orgId]);
  await database.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
  await database.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
  await database.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
  await database.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
  await database.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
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

  const otherRevenue = await call(other, "answer_business_question", { question: "monthly_revenue" });
  check(!otherRevenue.isError, `a new company's question failed: ${textOf(otherRevenue)}`);
  check(
    (otherRevenue.structuredContent?.rows ?? []).length === 0,
    "a new company saw another company's revenue",
  );
  console.log("PASS isolation: a new company sees no sales rows");

  const memberRefused = await call(tenant.member, "list_company_members");
  check(memberRefused.isError === true, "a member called the admin-only tool");
  check(textOf(memberRefused).includes("Forbidden (403)"), "the member refusal was not a 403-style error");
  console.log("PASS role: a member is refused by list_company_members");

  const adminMembers = await call(tenant.admin, "list_company_members");
  check(!adminMembers.isError, `admin list_company_members failed: ${textOf(adminMembers)}`);
  check((adminMembers.structuredContent?.members ?? []).length === 2, "admin saw the wrong number of members");
  console.log("PASS role: the admin sees both members");

  console.log("PASS: authenticated tools and tenant isolation");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  if (tenant) await deleteCompanyRows(tenant.admin.orgId).catch(() => {});
  if (other) await deleteCompanyRows(other.orgId).catch(() => {});
  await database.end();
}
