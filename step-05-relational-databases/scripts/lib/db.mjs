// Shared connection helper for the scripts that talk to Neon directly.
//
// The connection strings are read from the environment (Node's
// --env-file-if-exists=.dev.vars loads the local file, and Wrangler or CI can
// set them instead). They are never printed and never written to a file.

import pg from "pg";

const { Client } = pg;

function readUrl(primaryName, otherName) {
  const value = (process.env[primaryName] ?? "").trim();
  const other = (process.env[otherName] ?? "").trim();

  // The test database is dropped and rebuilt on every run. Refusing to run when
  // both names point at the same database is the guard that keeps a test run
  // from wiping the development branch. The values are never shown.
  if (value && other && value === other) {
    console.error(
      `${primaryName} and ${otherName} point at the same database. Use a separate test branch; refusing to run.`,
    );
    process.exit(1);
  }
  if (!value) {
    console.error(`${primaryName} is not set. Add it to .dev.vars (local) or the environment, never to git.`);
    process.exit(1);
  }
  return value;
}

export function databaseUrl({ test = false } = {}) {
  return test
    ? readUrl("TEST_DATABASE_URL", "DATABASE_URL")
    : readUrl("DATABASE_URL", "TEST_DATABASE_URL");
}

export async function connect({ test = false, applicationName = "learn-mcp-step-05-script" } = {}) {
  const client = new Client({
    connectionString: databaseUrl({ test }),
    connectionTimeoutMillis: 10_000,
    application_name: applicationName,
  });
  // A dropped connection must be logged, not raised as an unhandled error.
  client.on("error", (error) => {
    console.error("Postgres connection error:", error.message);
  });
  await client.connect();
  return client;
}
