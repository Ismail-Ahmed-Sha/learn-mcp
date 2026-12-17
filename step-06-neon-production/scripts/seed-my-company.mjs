// Copy the demo sales data into the signed-in learner's own company.
//
// Usage: npm run db:seed -- <your-org-id>
//
// The org id is the company from your Better Auth account (the org_id claim in
// the access token, or the id in the organization table). The script uses
// DATABASE_URL (the owner role on the step-06 branch) and is safe to run
// twice: existing rows are skipped. Row-level security is forced on every
// business table, so the seed sets the tenant context as it reads and writes.

import { connect } from "./lib/db.mjs";
import { DEMO_ORG, seedCompany, setTenant } from "./lib/sales-seed.mjs";

const orgId = process.argv[2]?.trim();

if (!orgId) {
  console.error("Usage: npm run db:seed -- <your-org-id>");
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
  console.error("The org id may contain only letters, digits, hyphens and underscores (maximum 64 characters).");
  process.exit(1);
}
if (orgId === DEMO_ORG) {
  console.error(`"${DEMO_ORG}" already holds the demo data. Pass your own company's org id.`);
  process.exit(1);
}

const client = await connect({ applicationName: "learn-mcp-step-06-seed" });

try {
  await client.query("BEGIN");
  try {
    await setTenant(client, DEMO_ORG);
    const demo = await client.query(
      "SELECT count(*)::int AS customers FROM sales.customers WHERE org_id = $1",
      [DEMO_ORG],
    );
    if (demo.rows[0].customers === 0) {
      throw new Error("No demo data found. Run the migrations first (npm run db:migrate).");
    }

    const counts = await seedCompany(client, orgId);
    await client.query("COMMIT");

    console.log(`Copied the demo company into ${orgId}:`);
    for (const [table, count] of Object.entries(counts)) console.log(`  ${table}: ${count}`);
    console.log("Sign in with this company and ask one of the business questions.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
} catch (error) {
  console.error("Seed failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end();
}
