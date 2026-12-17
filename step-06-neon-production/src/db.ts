// The only module that imports the Postgres driver.
//
// Every tool call runs through forTenant(ctx, fn), which:
//   * validates the company id from the verified token;
//   * opens a short-lived Client using the Hyperdrive binding's connection
//     string (never a plain DATABASE_URL secret);
//   * starts a transaction, sets the company with
//     set_config('app.tenant_id', $1, true) as a parameter;
//   * runs the tool's queries, then commits (or rolls back on any error);
//   * closes the client in finally.
//
// The transaction-local setting ends with the transaction, so a pooled
// connection never carries one company's setting into the next request.
//
// runInTenant(client, orgId, fn) is the pure part: it imports nothing from the
// Workers runtime, so Node tests run the exact same code on a plain pg Client.

import { Client } from "pg";

const CONNECT_TIMEOUT_MS = 8_000;
const QUERY_TIMEOUT_MS = 8_000;
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export const DATABASE_NOT_CONFIGURED =
  "The sales database is not configured. Check the Hyperdrive binding and try again.";

export type TenantContext = {
  orgId: string;
};

export function hasDatabase(connectionString: string | undefined): connectionString is string {
  return typeof connectionString === "string" && connectionString.trim().length > 0;
}

export function validateOrgId(orgId: unknown): string {
  if (
    typeof orgId !== "string" ||
    orgId.length === 0 ||
    orgId.length > 64 ||
    !ORG_ID_PATTERN.test(orgId)
  ) {
    throw new Error("Invalid tenant context");
  }
  return orgId;
}

export async function runInTenant<T>(
  client: Client,
  orgId: string,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const tenant = validateOrgId(orgId);

  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      // The original error is the one worth reporting.
    });
    throw error;
  }
}

export async function forTenant<T>(
  ctx: TenantContext,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const orgId = validateOrgId(ctx?.orgId);

  // Loaded lazily so Node tests can import runInTenant without the Workers
  // runtime module being resolved.
  const { env } = await import("cloudflare:workers");
  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!hasDatabase(connectionString)) {
    throw new Error(DATABASE_NOT_CONFIGURED);
  }

  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
    application_name: "learn-mcp-step-06",
  });

  // Log the message only. The connection string, which contains the password,
  // must never reach a log, a tool result or a stack trace we return.
  let closing = false;
  client.on("error", (error: Error) => {
    if (!closing) console.error("Postgres connection error:", error.message);
  });

  await client.connect();
  try {
    return await runInTenant(client, orgId, fn);
  } finally {
    closing = true;
    await client.end().catch((error: Error) => {
      console.error("Postgres close error:", error.message);
    });
  }
}
