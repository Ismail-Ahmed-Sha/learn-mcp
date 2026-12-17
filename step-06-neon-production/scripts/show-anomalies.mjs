// Show the three anomalies in the flat spreadsheet, using the development
// database (DATABASE_URL).
//
// Row-level security is forced on every business table, so the whole script
// runs inside a transaction with app.tenant_id set to the company being shown,
// and rolls back at the end. The delete anomaly uses a savepoint. Nothing here
// prints a connection string.

import { connect } from "./lib/db.mjs";
import { setTenant } from "./lib/sales-seed.mjs";
import { ANOMALY_SQL } from "../src/business.ts";

const orgId = process.argv[2]?.trim() || "demo-company";
const client = await connect({ applicationName: "learn-mcp-step-06-anomalies" });

function table(headers, rows) {
  const widths = headers.map((header, index) =>
    Math.max(String(header).length, ...rows.map((row) => String(row[index] ?? "").length)),
  );
  const line = (cells) => cells.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  ");
  console.log(line(headers));
  console.log(widths.map((width) => "-".repeat(width)).join("  "));
  for (const row of rows) console.log(line(row));
}

try {
  await client.query("BEGIN");
  try {
    await setTenant(client, orgId);

    const counts = (
      await client.query(
        `SELECT
           count(*)::int AS order_lines,
           count(DISTINCT customer_email)::int AS customers,
           count(DISTINCT product_name)::int AS products
         FROM staging.flat_sales WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0];

    console.log(`Flat spreadsheet for ${orgId}: ${counts.order_lines} order lines, ${counts.customers} customers, ${counts.products} distinct product cells.\n`);

    console.log("UPDATE ANOMALY: one customer, two cities");
    const anomalies = (await client.query(ANOMALY_SQL, [orgId])).rows;
    if (anomalies.length === 0) {
      console.log("None found.");
    } else {
      table(
        ["customer", "email", "cities", "city_names"],
        anomalies.map((row) => [row.customer, row.email, row.cities, row.city_names]),
      );
      console.log("The same person is stored on every order line, so an address change must update every row.\n");
    }

    console.log("INSERT ANOMALY: a customer or product exists only inside an order");
    console.log(
      `The flat table has no customers or products table. Its ${counts.customers} customers and ${counts.products} product cells exist only by appearing in an order line, so a new customer who has not ordered yet, or a product not yet sold, cannot be recorded at all.\n`,
    );

    console.log("DELETE ANOMALY: deleting a customer's orders deletes the customer");
    await client.query("SAVEPOINT delete_anomaly");
    try {
      const victim = (
        await client.query(
          `SELECT customer_email, customer_name, count(DISTINCT order_id)::int AS orders
           FROM staging.flat_sales
           WHERE org_id = $1
           GROUP BY customer_email, customer_name
           ORDER BY orders ASC, customer_email
           LIMIT 1`,
          [orgId],
        )
      ).rows[0];

      if (!victim) {
        console.log("No customer rows found; run the migrations first.");
      } else {
        const before = (
          await client.query(
            "SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1 AND customer_email = $2",
            [orgId, victim.customer_email],
          )
        ).rows[0].rows;
        await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1 AND customer_email = $2", [
          orgId,
          victim.customer_email,
        ]);
        const after = (
          await client.query(
            "SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1 AND customer_email = $2",
            [orgId, victim.customer_email],
          )
        ).rows[0].rows;
        console.log(
          `${victim.customer_name} had ${before} order line(s). Deleting them leaves ${after}, so the customer's name, email and city are gone too. (Rolled back.)`,
        );
      }
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT delete_anomaly");
    }
  } finally {
    await client.query("ROLLBACK");
  }
} catch (error) {
  console.error("Could not show the anomalies:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end();
}
