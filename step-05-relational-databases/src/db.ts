// One short-lived Postgres client per request.
//
// A Worker request must not share an I/O object with another request, so this
// creates a Client, uses it, and closes it. Pooling and query caching arrive
// with Hyperdrive in step 6. Every client gets an `error` listener: without
// one, a connection that drops mid-query is reported as an unhandled error and
// can take the whole request down with a stack trace.

import { Client } from "pg";

const CONNECT_TIMEOUT_MS = 8_000;
const QUERY_TIMEOUT_MS = 8_000;

export function hasDatabase(connectionString: string | undefined): connectionString is string {
  return typeof connectionString === "string" && connectionString.trim().length > 0;
}

export async function withDatabase<T>(
  connectionString: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
    application_name: "learn-mcp-step-05",
  });

  // Log the message only. The connection string, which contains the password,
  // must never reach a log, a tool result or a stack trace we return.
  // `end()` can close an idle socket, and pg reports that as an error; it is
  // expected during shutdown, so ignore errors once we are closing.
  let closing = false;
  client.on("error", (error: Error) => {
    if (!closing) console.error("Postgres connection error:", error.message);
  });

  await client.connect();
  try {
    return await run(client);
  } finally {
    closing = true;
    await client.end().catch((error: Error) => {
      console.error("Postgres close error:", error.message);
    });
  }
}
