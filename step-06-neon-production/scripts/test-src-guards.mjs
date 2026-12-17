// Static guards on the Worker source and its configuration.
//
// These checks fail the test run if:
//   * Worker code (src/) mentions DATABASE_URL, CONNECTOR_DATABASE_URL or any
//     TEST_ name: the Worker must get its connection only from the HYPERDRIVE
//     binding's connectionString;
//   * any src/ file other than src/db.ts imports the pg driver;
//   * src/orders.ts or src/business.ts imports the Workers runtime (they must
//     run in plain Node for the tests);
//   * wrangler.jsonc requires anything other than BETTER_AUTH_SECRET as a
//     secret, or lacks the HYPERDRIVE binding.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const srcDir = join(root, "src");

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

const failures = [];
function check(condition, message) {
  if (condition) {
    console.log(`PASS ${message}`);
  } else {
    failures.push(message);
    console.error(`FAIL ${message}`);
  }
}

const files = walk(srcDir);

for (const file of files) {
  const rel = relative(root, file).replaceAll("\\", "/");
  const raw = readFileSync(file, "utf8");
  // Ignore comments: the guard is about names the Worker reads, not prose.
  const text = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const forbidden = text.match(/\b(?:DATABASE_URL|CONNECTOR_DATABASE_URL|TEST_[A-Z0-9_]+)\b/g);
  check(
    !forbidden,
    `${rel} has no DATABASE_URL / CONNECTOR_DATABASE_URL / TEST_ name${
      forbidden ? ` (found ${[...new Set(forbidden)].join(", ")})` : ""
    }`,
  );

  const importsPg = /from\s+["']pg["']|import\(\s*["']pg["']\s*\)|require\(\s*["']pg["']\s*\)/.test(text);
  if (importsPg) {
    check(rel === "src/db.ts", `${rel} imports pg (only src/db.ts may)`);
  }
}

check(
  files.some((file) => relative(root, file).replaceAll("\\", "/") === "src/db.ts"),
  "src/db.ts exists and is the pg module",
);

for (const pure of ["src/orders.ts", "src/business.ts"]) {
  const full = join(root, pure);
  let text = "";
  try {
    text = readFileSync(full, "utf8");
  } catch {
    // reported below
  }
  check(
    text.length > 0 && !text.includes("cloudflare:workers"),
    `${pure} does not import cloudflare:workers`,
  );
}

const wrangler = readFileSync(join(root, "wrangler.jsonc"), "utf8")
  .replace(/^\s*\/\/.*$/gm, "")
  .replace(/\/\*[\s\S]*?\*\//g, "");
let config = null;
try {
  config = JSON.parse(wrangler);
} catch {
  check(false, "wrangler.jsonc parses as JSON after removing comments");
}
if (config) {
  check(
    Array.isArray(config.secrets?.required) &&
      config.secrets.required.length === 1 &&
      config.secrets.required[0] === "BETTER_AUTH_SECRET",
    "wrangler.jsonc requires only BETTER_AUTH_SECRET as a secret",
  );
  check(
    Array.isArray(config.hyperdrive) &&
      config.hyperdrive.length === 1 &&
      config.hyperdrive[0].binding === "HYPERDRIVE",
    "wrangler.jsonc binds HYPERDRIVE",
  );
}

console.log(failures.length === 0 ? "PASS: source and config guards" : `FAIL: ${failures.length} guard(s)`);
if (failures.length > 0) process.exitCode = 1;
