// The query check: catches a tool query that forgot its org_id filter.
//
// Row-level security hides another company's rows from the connector role, so
// the data matrix cannot see this bug (a query with no org_id still returns
// only the current company's rows). Two checks catch it:
//
//   * static: every exported tenant SQL statement references every sales. or
//     staging. table with an org_id condition tied to a parameter;
//   * dynamic: run each tool query as the owner role (which bypasses RLS on
//     Neon) against two companies' data and compare its result with the same
//     query run as the connector role inside a tenant transaction. If the
//     query has no org_id filter, the owner run mixes both companies and the
//     results differ. This part is skipped if the owner role does not have
//     BYPASSRLS.
//
// The checks return a list of failures; the caller decides whether to fail.

import { isDeepStrictEqual } from "node:util";
import {
  ANOMALY_SQL,
  BUNDLED_ROWS_SQL,
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  COMPARE_QUESTIONS,
  COMPARE_QUESTION_NAMES,
} from "../../src/business.ts";
import { ORDER_SQL, getSalesSummary, listOrders } from "../../src/orders.ts";
import { runInTenant } from "../../src/db.ts";

const RESERVED_WORDS = new Set([
  "FROM",
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "ON",
  "GROUP",
  "ORDER",
  "BY",
  "LIMIT",
  "OFFSET",
  "UNION",
  "AS",
  "SET",
  "VALUES",
  "RETURNING",
  "HAVING",
  "LATERAL",
  "AND",
  "OR",
  "EXISTS",
  "SELECT",
  "WITH",
  "USING",
  "FOR",
  "NULLS",
  "ASC",
  "DESC",
  "NOT",
  "IS",
  "IN",
  "STRICT",
  "ESCAPE",
]);

const TABLE_REF_PATTERN = /\b(sales|staging)\.([a-z_][a-z0-9_]*)\b(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/gi;

export function tenantSqlStatements() {
  const statements = [];
  for (const name of BUSINESS_QUESTION_NAMES) {
    statements.push({ name: `business:${name}`, sql: BUSINESS_QUESTIONS[name].sql });
  }
  for (const name of COMPARE_QUESTION_NAMES) {
    statements.push({ name: `compare:${name}:flat`, sql: COMPARE_QUESTIONS[name].flatSql });
    statements.push({ name: `compare:${name}:normalized`, sql: COMPARE_QUESTIONS[name].normalizedSql });
  }
  statements.push({ name: "business:anomaly", sql: ANOMALY_SQL });
  statements.push({ name: "business:bundled", sql: BUNDLED_ROWS_SQL });
  for (const [name, sql] of Object.entries(ORDER_SQL)) {
    statements.push({ name: `orders:${name}`, sql });
  }
  return statements;
}

function stripComments(sql) {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function checkTenantSql(name, rawSql) {
  const violations = [];
  let sql = stripComments(rawSql).replace(/\s+/g, " ").trim();

  // INSERT statements must name org_id in the column list; strip the header
  // before scanning the SELECT part for table aliases.
  if (/^INSERT\s+INTO\s+/i.test(sql)) {
    const header = sql.match(/^INSERT\s+INTO\s+(sales|staging)\.([a-z_][a-z0-9_]*)\s*\(([^)]*)\)/i);
    if (!header) {
      violations.push(`${name}: INSERT target not recognised`);
    } else {
      if (!/\borg_id\b/i.test(header[3])) {
        violations.push(`${name}: INSERT into ${header[1]}.${header[2]} does not set org_id`);
      }
      sql = sql.slice(header[0].length);
      if (!/\$\d+/.test(sql)) {
        violations.push(`${name}: INSERT into ${header[1]}.${header[2]} has no parameter for org_id`);
      }
      return violations;
    }
  }

  const aliases = [];
  for (const match of sql.matchAll(TABLE_REF_PATTERN)) {
    const [, schema, table, maybeAlias] = match;
    const alias =
      maybeAlias && !RESERVED_WORDS.has(maybeAlias.toUpperCase()) ? maybeAlias : null;
    const ref = alias ?? `${schema}.${table}`;
    aliases.push(ref);
  }

  const qualifiedOrgFilter = /\b[a-z_][a-z0-9_]*\.org_id\s*=\s*\$\d+/i;
  const unqualifiedOrgFilter = /(?:^|[^.\w])org_id\s*=\s*\$\d+/i;
  if (!qualifiedOrgFilter.test(sql) && !unqualifiedOrgFilter.test(sql)) {
    violations.push(`${name}: no org_id condition bound to a query parameter`);
  }

  for (const ref of aliases) {
    const direct = new RegExp(`\\b${escapeRegExp(ref)}\\.org_id\\s*=\\s*\\$\\d+`, "i");
    const joined = new RegExp(
      `\\b${escapeRegExp(ref)}\\.org_id\\s*=\\s*[a-z_][a-z0-9_]*\\.org_id`,
      "i",
    );
    if (!direct.test(sql) && !joined.test(sql) && !unqualifiedOrgFilter.test(sql)) {
      violations.push(`${name}: table alias ${ref} has no org_id condition`);
    }
  }

  return violations;
}

export function staticQueryCheck(extraStatements = []) {
  const statements = [...tenantSqlStatements(), ...extraStatements];
  const failures = [];
  for (const statement of statements) {
    failures.push(...checkTenantSql(statement.name, statement.sql));
  }
  return { checked: statements.length, failures };
}

export async function dynamicQueryCheck({
  owner,
  connector,
  orgA,
  orgB,
  listOrdersImpl = listOrders,
  onlyListOrders = false,
}) {
  const bypassRow = (
    await owner.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")
  ).rows[0];
  if (!bypassRow?.rolbypassrls) {
    return {
      skipped:
        "SKIPPED dynamic query check: the owner role does not have BYPASSRLS, so a query without org_id cannot be told apart from one with it.",
      failures: [],
    };
  }

  const failures = [];

  async function compareRead(label, orgId, runConnector, runOwner) {
    let connectorResult;
    try {
      connectorResult = await runInTenant(connector, orgId, (c) => runConnector(c, orgId));
    } catch (error) {
      failures.push(`${label} (${orgId === orgA ? "A" : "B"}): connector run failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    let ownerResult;
    try {
      ownerResult = await runOwner(owner, orgId);
    } catch (error) {
      failures.push(`${label} (${orgId === orgA ? "A" : "B"}): owner run failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (!isDeepStrictEqual(connectorResult, ownerResult)) {
      const connectorLength = Array.isArray(connectorResult)
        ? connectorResult.length
        : Array.isArray(connectorResult?.rows)
          ? connectorResult.rows.length
          : connectorResult?.orders?.length ?? "n/a";
      const ownerLength = Array.isArray(ownerResult)
        ? ownerResult.length
        : Array.isArray(ownerResult?.rows)
          ? ownerResult.rows.length
          : ownerResult?.orders?.length ?? "n/a";
      failures.push(
        `${label} (${orgId === orgA ? "A" : "B"}): owner (BYPASSRLS) result differs from connector result (owner rows ${ownerLength}, connector rows ${connectorLength}) - the query is missing an org_id filter`,
      );
    }
  }

  for (const orgId of [orgA, orgB]) {
    if (!onlyListOrders) {
      for (const question of BUSINESS_QUESTION_NAMES) {
        const sql = BUSINESS_QUESTIONS[question].sql;
        await compareRead(
          `answer_business_question:${question}`,
          orgId,
          (c, org) => c.query(sql, [org]).then((r) => r.rows),
          (o, org) => o.query(sql, [org]).then((r) => r.rows),
        );
      }

      for (const question of COMPARE_QUESTION_NAMES) {
        const definition = COMPARE_QUESTIONS[question];
        for (const [side, sql] of [
          ["flat", definition.flatSql],
          ["normalized", definition.normalizedSql],
        ]) {
          await compareRead(
            `compare_designs:${question}:${side}`,
            orgId,
            (c, org) => c.query(sql, [org]).then((r) => r.rows),
            (o, org) => o.query(sql, [org]).then((r) => r.rows),
          );
        }
      }
      await compareRead(
        "compare_designs:anomalies",
        orgId,
        (c, org) => c.query(ANOMALY_SQL, [org]).then((r) => r.rows),
        (o, org) => o.query(ANOMALY_SQL, [org]).then((r) => r.rows),
      );
      await compareRead(
        "compare_designs:bundled",
        orgId,
        (c, org) => c.query(BUNDLED_ROWS_SQL, [org]).then((r) => r.rows),
        (o, org) => o.query(BUNDLED_ROWS_SQL, [org]).then((r) => r.rows),
      );
    }

    await compareRead(
      "list_orders",
      orgId,
      (c, org) => listOrdersImpl(c, org, { limit: 20 }),
      (o, org) => listOrdersImpl(o, org, { limit: 20 }),
    );

    if (!onlyListOrders) {
      for (const groupBy of ["month", "product", "customer"]) {
        await compareRead(
          `get_sales_summary:${groupBy}`,
          orgId,
          (c, org) => getSalesSummary(c, org, { groupBy, limit: 12 }),
          (o, org) => getSalesSummary(o, org, { groupBy, limit: 12 }),
        );
      }
      await compareRead(
        "get_sales_summary:month:date-range",
        orgId,
        (c, org) =>
          getSalesSummary(c, org, {
            groupBy: "month",
            dateFrom: "2026-01-01",
            dateTo: "2026-06-30",
            limit: 50,
          }),
        (o, org) =>
          getSalesSummary(o, org, {
            groupBy: "month",
            dateFrom: "2026-01-01",
            dateTo: "2026-06-30",
            limit: 50,
          }),
      );
    }
  }

  return { skipped: null, failures };
}
