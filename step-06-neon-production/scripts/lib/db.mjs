// Shared connection helper for the scripts that talk to Neon directly.
//
// The connection strings are read from the environment (Node's
// --env-file-if-exists=.dev.vars loads the local file, and Wrangler or CI can
// set them instead). They are never printed and never written to a file.
//
// Two roles and two branches:
//   DATABASE_URL              owner role, step-06 branch (migrations and seed)
//   TEST_DATABASE_URL         owner role, test branch (tests drop and rebuild)
//   CONNECTOR_DATABASE_URL    stockroom_app, step-06 branch (the Worker)
//   TEST_CONNECTOR_DATABASE_URL  stockroom_app, test branch (local dev, tests)
//
// The guard refuses to run if the test branch is the same database as the
// step-06 branch (even with a different user), or if the test connector points
// at a different branch than the test owner. Values are never shown.

import pg from "pg";

const { Client } = pg;

function normalizeHost(hostname) {
  return hostname.toLowerCase().replace(/-pooler(?=\.|$)/, "");
}

// Compares the database a URL targets (host, port and database name), ignoring
// the user and password, so the same branch with two roles is still caught.
function sameDatabase(a, b) {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return (
      normalizeHost(left.hostname) === normalizeHost(right.hostname) &&
      (left.port || "5432") === (right.port || "5432") &&
      left.pathname === right.pathname
    );
  } catch {
    return a === b;
  }
}

function readUrl(primaryName, test, connector) {
  const value = (process.env[primaryName] ?? "").trim();
  if (!value) {
    console.error(`${primaryName} is not set. Add it to .dev.vars (local) or the environment, never to git.`);
    process.exit(1);
  }

  const names = {
    prodOwner: "DATABASE_URL",
    testOwner: "TEST_DATABASE_URL",
    prodConnector: "CONNECTOR_DATABASE_URL",
    testConnector: "TEST_CONNECTOR_DATABASE_URL",
  };

  const side = test ? ["TEST_DATABASE_URL", "TEST_CONNECTOR_DATABASE_URL"] : ["DATABASE_URL", "CONNECTOR_DATABASE_URL"];
  const otherSide = test ? ["DATABASE_URL", "CONNECTOR_DATABASE_URL"] : ["TEST_DATABASE_URL", "TEST_CONNECTOR_DATABASE_URL"];

  // The test branch and the step-06 branch must never be the same database.
  for (const otherName of otherSide) {
    const other = (process.env[otherName] ?? "").trim();
    if (!other) continue;
    if (other === value || sameDatabase(value, other)) {
      console.error(
        `${primaryName} and ${otherName} point at the same database. Use separate Neon branches; refusing to run.`,
      );
      process.exit(1);
    }
  }

  // The owner and connector URLs of the same side must target the same branch.
  const siblingName = side[0] === primaryName ? side[1] : side[0];
  const sibling = (process.env[siblingName] ?? "").trim();
  if (sibling && !sameDatabase(value, sibling)) {
    console.error(
      `${primaryName} and ${siblingName} point at different databases. The connector URL must come from the same branch as the owner URL; refusing to run.`,
    );
    process.exit(1);
  }

  // The connector URL must use the connector role, not the owner role.
  if (connector) {
    try {
      const user = decodeURIComponent(new URL(value).username);
      if (user !== "stockroom_app") {
        console.error(`${primaryName} does not use the stockroom_app role; refusing to run.`);
        process.exit(1);
      }
    } catch {
      // A malformed URL will fail at connect time with a generic message.
    }
  }

  void names;
  return value;
}

export function databaseUrl({ test = false, connector = false } = {}) {
  if (connector) {
    return test
      ? readUrl("TEST_CONNECTOR_DATABASE_URL", true, true)
      : readUrl("CONNECTOR_DATABASE_URL", false, true);
  }
  return test ? readUrl("TEST_DATABASE_URL", true, false) : readUrl("DATABASE_URL", false, false);
}

export async function connect({
  test = false,
  connector = false,
  applicationName = "learn-mcp-step-06-script",
} = {}) {
  const client = new Client({
    connectionString: databaseUrl({ test, connector }),
    connectionTimeoutMillis: 10_000,
    application_name: applicationName,
  });
  // A dropped connection must be logged, not raised as an unhandled error.
  // The message never includes the connection string.
  client.on("error", (error) => {
    console.error("Postgres connection error:", error.message);
  });
  await client.connect();
  return client;
}

export { sameDatabase };
