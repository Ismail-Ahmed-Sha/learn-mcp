// One command for this step's tests.
//
// It refuses to run unless TEST_DATABASE_URL is set and points somewhere other
// than DATABASE_URL, then drops and rebuilds the test database from the
// migrations and checks it. Nothing here touches the development branch.

import { spawnSync } from "node:child_process";

const testUrl = (process.env.TEST_DATABASE_URL ?? "").trim();
const devUrl = (process.env.DATABASE_URL ?? "").trim();

if (!testUrl) {
  console.error("TEST_DATABASE_URL is not set. Add it to .dev.vars (git-ignored) and run npm test again.");
  process.exit(1);
}
if (devUrl && devUrl === testUrl) {
  console.error("DATABASE_URL and TEST_DATABASE_URL are the same. Tests need their own database; refusing to run.");
  process.exit(1);
}

function run(args) {
  const result = spawnSync(process.execPath, args, { stdio: "inherit", env: process.env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(["scripts/test-cimd-network.mjs"]);
run(["scripts/migrate.mjs", "--test", "--reset"]);
run(["scripts/test-db.mjs"]);
console.log("\nAll tests passed.");
