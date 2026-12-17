// Set the stockroom_app password and write its connection string to .dev.vars.
//
// Usage:
//   npm run db:connector        owner DATABASE_URL -> CONNECTOR_DATABASE_URL
//   npm run db:connector:test   owner TEST_DATABASE_URL -> TEST_CONNECTOR_DATABASE_URL
//   add --rotate to replace a password that is already set
//
// The script refuses to overwrite an existing value unless --rotate is passed,
// because rotating the password would break the Hyperdrive config that holds
// the old one. It prints only "updated" (or "unchanged") and never prints a
// connection string or password.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, databaseUrl } from "./lib/db.mjs";

const args = process.argv.slice(2);
const test = args.includes("--test");
const rotate = args.includes("--rotate");
const targetKey = test ? "TEST_CONNECTOR_DATABASE_URL" : "CONNECTOR_DATABASE_URL";
const varsPath = join(process.cwd(), ".dev.vars");

function sanitize(message) {
  return String(message).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted]");
}

function readVars(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    map.set(trimmed.slice(0, eq).trim(), line);
  }
  return map;
}

function readValue(lines, key) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() !== key) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return "";
}

function setValue(text, key, value) {
  const lines = text.split(/\r?\n/);
  let replaced = false;
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eq = trimmed.indexOf("=");
    if (eq < 0) return line;
    if (trimmed.slice(0, eq).trim() !== key) return line;
    replaced = true;
    return `${key}=${value}`;
  });
  if (!replaced) {
    // Drop a trailing empty line before appending, then keep the file tidy.
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    out.push(`${key}=${value}`);
  }
  return `${out.join("\n")}\n`;
}

if (!existsSync(varsPath)) {
  console.error("No .dev.vars found. Run this from the step-06-neon-production folder.");
  process.exit(1);
}

const original = readFileSync(varsPath, "utf8");
const lines = original.split(/\r?\n/);
const existing = readValue(lines, targetKey);

if (existing && !rotate) {
  console.log("unchanged");
  process.exit(0);
}

const ownerUrl = databaseUrl({ test });
const password = randomBytes(24).toString("hex");

const client = await connect({
  test,
  applicationName: "learn-mcp-step-06-connector",
});

try {
  // Let Postgres quote the role and password safely instead of joining SQL.
  const statementResult = await client.query(
    "SELECT format('ALTER ROLE %I PASSWORD %L', $1::text, $2::text) AS statement",
    ["stockroom_app", password],
  );
  const statement = statementResult.rows[0]?.statement;
  if (typeof statement !== "string") throw new Error("Could not build the role statement");
  await client.query(statement);

  const connectorUrl = new URL(ownerUrl);
  connectorUrl.username = "stockroom_app";
  connectorUrl.password = password;
  // Use the direct host: Hyperdrive pools connections itself, and the local
  // dev connection string should reach the branch directly.
  connectorUrl.hostname = connectorUrl.hostname.replace(/-pooler(?=\.|$)/, "");

  writeFileSync(varsPath, setValue(original, targetKey, connectorUrl.toString()), {
    encoding: "utf8",
    mode: 0o600,
  });
  console.log("updated");
} catch (error) {
  console.error("Could not set the connector credentials:", sanitize(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}

void readVars;
