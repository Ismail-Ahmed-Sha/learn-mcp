// Local dev with Hyperdrive: npm run dev
//
// Wrangler's local Hyperdrive binding needs a local connection string in the
// WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE environment variable.
// This script takes CONNECTOR_DATABASE_URL from .dev.vars (loaded by the npm
// script) and passes it to wrangler dev on port 8788. The connection string is
// never written into wrangler.jsonc and never printed: child output is masked
// before it reaches the console.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const connectionString = (process.env.CONNECTOR_DATABASE_URL ?? "").trim();
if (!connectionString) {
  console.error(
    "CONNECTOR_DATABASE_URL is not set. Run npm run db:connector first, or copy the connector URL into .dev.vars.",
  );
  process.exit(1);
}

const wranglerBin = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");
if (!existsSync(wranglerBin)) {
  console.error("Wrangler not found in node_modules. Run npm install first.");
  process.exit(1);
}

const mask = (text) =>
  text
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[redacted connection string]");

function pipeMasked(stream, target) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) target.write(`${mask(line)}\n`);
  });
  stream.on("end", () => {
    if (buffer.length > 0) target.write(mask(buffer));
  });
}

const args = [
  wranglerBin,
  "dev",
  "--port",
  "8788",
  ...process.argv.slice(2),
];

const child = spawn(process.execPath, args, {
  env: {
    ...process.env,
    WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: connectionString,
  },
  stdio: ["inherit", "pipe", "pipe"],
});

pipeMasked(child.stdout, process.stdout);
pipeMasked(child.stderr, process.stderr);

function stopTree() {
  if (child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
}

process.on("SIGINT", () => {
  stopTree();
  process.exit(130);
});
process.on("SIGTERM", () => {
  stopTree();
  process.exit(143);
});
process.on("exit", () => {
  stopTree();
});

child.on("exit", (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code ?? 0);
});
