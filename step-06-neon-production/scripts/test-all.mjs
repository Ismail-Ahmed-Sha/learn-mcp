// One command for this step's tests.
//
// It refuses to run unless the test database and test connector are set and
// point at a branch separate from DATABASE_URL / CONNECTOR_DATABASE_URL, then
// drops and rebuilds the test branch from the migrations and checks it:
//   * source and config guards (no DATABASE_URL in src/, one pg importer, ...);
//   * the CIMD unit tests;
//   * the database tests (constraints, queries, seed, RLS-aware transactions);
//   * the row-level security proof (roles, catalog policies, data matrix and
//     the three planted bugs with the query check).
// Nothing here touches the step-06 development branch.

import { spawnSync } from "node:child_process";
import { sameDatabase } from "./lib/db.mjs";

const testUrl = (process.env.TEST_DATABASE_URL ?? "").trim();
const testConnectorUrl = (process.env.TEST_CONNECTOR_DATABASE_URL ?? "").trim();
const devUrl = (process.env.DATABASE_URL ?? "").trim();
const devConnectorUrl = (process.env.CONNECTOR_DATABASE_URL ?? "").trim();

if (!testUrl) {
  console.error("TEST_DATABASE_URL is not set. Add it to .dev.vars (git-ignored) and run npm test again.");
  process.exit(1);
}
if (!testConnectorUrl) {
  console.error(
    "TEST_CONNECTOR_DATABASE_URL is not set. Run npm run db:connector:test once, then run npm test again.",
  );
  process.exit(1);
}

// The test branch must be its own database, never the step-06 branch (even
// under another role or through the pooler host).
for (const [testName, testValue] of [
  ["TEST_DATABASE_URL", testUrl],
  ["TEST_CONNECTOR_DATABASE_URL", testConnectorUrl],
]) {
  for (const [devName, devValue] of [
    ["DATABASE_URL", devUrl],
    ["CONNECTOR_DATABASE_URL", devConnectorUrl],
  ]) {
    if (devValue && sameDatabase(testValue, devValue)) {
      console.error(`${testName} and ${devName} point at the same database. Tests need their own branch; refusing to run.`);
      process.exit(1);
    }
  }
}
if (!sameDatabase(testUrl, testConnectorUrl)) {
  console.error(
    "TEST_DATABASE_URL and TEST_CONNECTOR_DATABASE_URL point at different databases. Both must come from the test branch; refusing to run.",
  );
  process.exit(1);
}

function run(args) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit", env: process.env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(["scripts/test-src-guards.mjs"]);
run(["scripts/test-cimd-network.mjs"]);
run(["scripts/migrate.mjs", "--test", "--reset"]);
run(["scripts/test-db.mjs"]);
run(["scripts/test-rls.mjs"]);
console.log("\nAll tests passed.");
