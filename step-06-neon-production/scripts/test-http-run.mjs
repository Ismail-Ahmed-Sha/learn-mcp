// End-to-end HTTP test runner: npm run test:http
//
// 1. Checks TEST_DATABASE_URL and TEST_CONNECTOR_DATABASE_URL are set, point at
//    the same test branch, and are separate from DATABASE_URL and
//    CONNECTOR_DATABASE_URL.
// 2. Applies pending migrations to the test branch (no reset) and the local D1
//    auth migrations.
// 3. Starts `wrangler dev` on port 8788 with the HYPERDRIVE binding's local
//    connection string set to TEST_CONNECTOR_DATABASE_URL and BETTER_AUTH_URL
//    overridden to http://127.0.0.1:8788. .dev.vars is never edited.
// 4. Waits for the OAuth metadata and checks its issuer starts with the local
//    origin, so a BETTER_AUTH_URL mismatch fails with a clear message.
// 5. Runs scripts/test-http-tools.mjs against http://127.0.0.1:8788.
// 6. Always kills the whole Wrangler process tree (taskkill /T /F).
//
// Child output is masked for connection strings before it can be shown.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { databaseUrl, sameDatabase } from "./lib/db.mjs";

const PORT = 8788;
const baseUrl = `http://127.0.0.1:${PORT}`;
const root = process.cwd();
const wranglerBin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");

function mask(text) {
  return String(text)
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[redacted connection string]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

// Validate the four URLs through the shared guard. databaseUrl() refuses a test
// URL that targets the same database as any step-06 URL, and refuses a
// connector URL from another branch or role.
let testOwnerUrl;
let testConnectorUrl;
let prodOwnerUrl;
let prodConnectorUrl;
try {
  testOwnerUrl = databaseUrl({ test: true });
  testConnectorUrl = databaseUrl({ test: true, connector: true });
  prodOwnerUrl = (process.env.DATABASE_URL ?? "").trim();
  prodConnectorUrl = (process.env.CONNECTOR_DATABASE_URL ?? "").trim();

  for (const [testName, testValue] of [
    ["TEST_DATABASE_URL", testOwnerUrl],
    ["TEST_CONNECTOR_DATABASE_URL", testConnectorUrl],
  ]) {
    for (const [prodName, prodValue] of [
      ["DATABASE_URL", prodOwnerUrl],
      ["CONNECTOR_DATABASE_URL", prodConnectorUrl],
    ]) {
      if (prodValue && sameDatabase(testValue, prodValue)) {
        throw new Error(`${testName} and ${prodName} point at the same database; refusing to run.`);
      }
    }
  }
  if (!sameDatabase(testOwnerUrl, testConnectorUrl)) {
    throw new Error("TEST_DATABASE_URL and TEST_CONNECTOR_DATABASE_URL point at different databases; refusing to run.");
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

if (!existsSync(wranglerBin)) {
  fail("Wrangler not found in node_modules. Run npm install first.");
  process.exit(1);
}

function runSync(command, args, label) {
  const result = spawnSync(command, args, { cwd: root, env: process.env, stdio: "inherit" });
  if (result.status !== 0) {
    fail(`${label} failed with exit code ${result.status ?? "unknown"}.`);
    process.exit(result.status ?? 1);
  }
}

// Apply pending owner migrations to the test branch; no --reset here, so a
// leftover test branch is never dropped unexpectedly.
runSync(process.execPath, ["scripts/migrate.mjs", "--test"], "test-branch migrations");

// Apply the Better Auth D1 migrations locally so the test client can insert its
// signing key and sign users up.
runSync(
  process.execPath,
  [wranglerBin, "d1", "migrations", "apply", "learn-mcp-step-06-auth", "--local"],
  "local D1 migrations",
);

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error) => {
      reject(new Error(`Port ${port} is already in use (${error.code ?? "error"}). Stop the other local server and retry.`));
    });
    server.once("listening", () => {
      server.close(() => resolve());
    });
    server.listen(port, "127.0.0.1");
  });
}

async function fetchOAuthMetadata() {
  // Better Auth serves the authorization-server metadata under the issuer path;
  // try the usual locations and require an issuer field.
  const candidates = [
    "/.well-known/oauth-authorization-server/api/auth",
    "/api/auth/.well-known/openid-configuration",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ];
  for (const path of candidates) {
    try {
      const response = await fetch(`${baseUrl}${path}`, { headers: { accept: "application/json" } });
      if (!response.ok) continue;
      const body = await response.json();
      if (body && typeof body.issuer === "string") return body;
    } catch {
      // The server may not be listening yet.
    }
  }
  return null;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killTree(child) {
  if (!child?.pid) return;
  spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
}

let serverChild = null;
let serverLog = "";
let stopping = false;

function stopServer() {
  if (stopping) return;
  stopping = true;
  killTree(serverChild);
}

process.on("SIGINT", () => {
  stopServer();
  process.exit(130);
});
process.on("SIGTERM", () => {
  stopServer();
  process.exit(143);
});
process.on("exit", () => {
  killTree(serverChild);
});

function appendLog(chunk) {
  serverLog += mask(chunk);
  // Keep only the tail so a long dev session does not grow without bound.
  if (serverLog.length > 24_000) serverLog = serverLog.slice(-16_000);
}

try {
  await assertPortFree(PORT);

  const childEnv = {
    ...process.env,
    // Local Hyperdrive uses this connection string; it is never written into
    // wrangler.jsonc or printed.
    WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: testConnectorUrl,
    // Keep the test process's own view of the owner URL unchanged.
    TEST_DATABASE_URL: testOwnerUrl,
    TEST_CONNECTOR_DATABASE_URL: testConnectorUrl,
  };

  serverChild = spawn(
    process.execPath,
    [
      wranglerBin,
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(PORT),
      "--var",
      `BETTER_AUTH_URL:${baseUrl}`,
    ],
    {
      cwd: root,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  serverChild.stdout.setEncoding("utf8");
  serverChild.stderr.setEncoding("utf8");
  serverChild.stdout.on("data", appendLog);
  serverChild.stderr.on("data", appendLog);

  let exited = null;
  serverChild.once("exit", (code, signal) => {
    exited = { code, signal };
  });

  // Wait up to 90 seconds for the server and for the metadata to show the local
  // origin. Poll metadata rather than only the port, so a wrong
  // BETTER_AUTH_URL is reported with its own message.
  const deadline = Date.now() + 90_000;
  let metadata = null;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `Wrangler dev exited before becoming ready (code ${exited.code ?? "unknown"}${exited.signal ? `, signal ${exited.signal}` : ""}).\n${serverLog.slice(-4000)}`,
      );
    }
    metadata = await fetchOAuthMetadata();
    if (metadata) break;
    await wait(500);
  }
  if (!metadata) {
    throw new Error(`Timed out waiting for http://127.0.0.1:${PORT} OAuth metadata after 90 seconds.\n${serverLog.slice(-4000)}`);
  }
  if (!metadata.issuer.startsWith(baseUrl)) {
    throw new Error(
      `BETTER_AUTH_URL port se match nahi karta, Invalid origin aayega: OAuth issuer ${metadata.issuer} does not start with ${baseUrl}.\n` +
        serverLog.slice(-2000),
    );
  }
  console.log(`PASS local server ready: OAuth issuer ${metadata.issuer}`);

  const testEnv = { ...process.env, MCP_TEST_BASE_URL: baseUrl };
  const exitCode = await new Promise((resolve, reject) => {
    const testChild = spawn(process.execPath, ["scripts/test-http-tools.mjs"], {
      cwd: root,
      env: testEnv,
      stdio: "inherit",
    });
    testChild.once("error", reject);
    testChild.once("exit", (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) {
    if (serverLog) console.error(`Wrangler dev log (tail):\n${serverLog.slice(-4000)}`);
    process.exitCode = exitCode;
  } else {
    console.log("PASS: HTTP end-to-end test");
  }
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  killTree(serverChild);
  // Give taskkill a moment to finish before the process exits.
  await wait(300);
}
