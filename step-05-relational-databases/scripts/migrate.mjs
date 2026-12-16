// Apply db/migrations/*.sql in numeric order, once each.
//
// Postgres has no D1-style migration table, so this runner creates its own:
// public.schema_migrations records the version, file name and a SHA-256 of the
// SQL that ran. A file that changes after it was applied is refused, because
// editing history is how two databases end up different.
//
// Usage:
//   npm run db:migrate            apply to DATABASE_URL (the development branch)
//   npm run db:migrate:test       apply to TEST_DATABASE_URL
//   npm run db:reset:test         drop the schemas, then rebuild TEST_DATABASE_URL
//
// A migration runs inside a transaction, together with its record, so a failure
// leaves the database exactly where it was.

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "./lib/db.mjs";

const test = process.argv.includes("--test");
const reset = process.argv.includes("--reset");

// --reset drops the sales and staging schemas. It is allowed only on the test
// database, so a typo can never wipe the development branch.
if (reset && !test) {
  console.error("--reset is only allowed together with --test. Refusing to drop schemas on DATABASE_URL.");
  process.exit(1);
}
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

const client = await connect({ test, applicationName: "learn-mcp-step-05-migrate" });

try {
  if (reset) {
    await client.query(`
      DROP SCHEMA IF EXISTS sales CASCADE;
      DROP SCHEMA IF EXISTS staging CASCADE;
      DROP TABLE IF EXISTS public.schema_migrations;
    `);
    console.log("Dropped the sales and staging schemas and the migration history.");
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version text PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  const applied = new Map(
    (await client.query("SELECT version, checksum FROM public.schema_migrations")).rows.map((row) => [
      row.version,
      row.checksum,
    ]),
  );

  let count = 0;
  for (const file of files) {
    const version = file.slice(0, 3);
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");

    if (applied.has(version)) {
      if (applied.get(version) !== checksum) {
        throw new Error(
          `${file} changed after it was applied (version ${version}). Add a new migration instead of editing an old one.`,
        );
      }
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query(
        "INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
        [version, file, checksum],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    console.log(`Applied ${file}`);
    count += 1;
  }

  console.log(count === 0 ? "Database is up to date." : `Applied ${count} migration(s).`);
} catch (error) {
  console.error("Migration failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end();
}
