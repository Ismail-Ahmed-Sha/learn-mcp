import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { auth, baseURL } from "./auth";
import {
  ANOMALY_SQL,
  BUNDLED_ROWS_SQL,
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_NAMES,
  COMPARE_QUESTIONS,
  COMPARE_QUESTION_NAMES,
  SCHEMA_COLUMNS_SQL,
  SCHEMA_CONSTRAINTS_SQL,
} from "./business";
import { DATABASE_NOT_CONFIGURED, forTenant, hasDatabase } from "./db";
import {
  createOrder,
  createOrderInput,
  createOrderOutput,
  getSalesSummary,
  getSalesSummaryInput,
  getSalesSummaryOutput,
  listOrders,
  listOrdersInput,
  listOrdersOutput,
  OrderToolError,
} from "./orders";
import { handleConsentPage, handleLoginPage, handleSignUpPage } from "./pages";

type Identity = {
  userId: string;
  orgId: string;
  role: "admin" | "member";
};

type Row = Record<string, string | number | null>;

const RowSchema = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

function textResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

function recoverableError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true as const };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// pg returns numbers, strings and nulls, plus a Date for an unformatted date
// column. This turns anything unexpected into plain JSON, so structuredContent
// always matches its schema.
function normalizeValue(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

function normalizeRows(rows: Record<string, unknown>[]): Row[] {
  return rows.map((row) => {
    const normalized: Row = {};
    for (const [key, value] of Object.entries(row)) normalized[key] = normalizeValue(value);
    return normalized;
  });
}

function markdownTable(rows: Row[]): string {
  if (rows.length === 0) return "No rows.";
  const headers = Object.keys(rows[0]);
  const cell = (value: string | number | null | undefined) =>
    value === null || value === undefined ? "—" : String(value);
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${headers.map((header) => cell(row[header])).join(" | ")} |`),
  ];
  return lines.join("\n");
}

function databaseMissing(): string | null {
  return hasDatabase(env.HYPERDRIVE?.connectionString) ? null : DATABASE_NOT_CONFIGURED;
}

function createServer(identity: Identity) {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe sales schema",
      description:
        "Show the sales database design: every table, its columns and types, primary keys, unique keys and foreign keys. Use when the user asks how the database is organized or why the design is normalized. Read-only; returns no sample rows.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
              }),
            ),
            primaryKey: z.array(z.string()),
            uniqueKeys: z.array(z.array(z.string())),
            foreignKeys: z.array(
              z.object({
                columns: z.array(z.string()),
                referencesTable: z.string(),
                referencesColumns: z.array(z.string()),
              }),
            ),
          }),
        ),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      const missing = databaseMissing();
      if (missing) return recoverableError(missing);

      try {
        const tables = await forTenant(identity, async (client) => {
          // The constraint query returns JSON arrays, so these rows stay raw:
          // normalizing every value to a string would flatten the key columns.
          const columns = (await client.query(SCHEMA_COLUMNS_SQL)).rows as unknown as Array<{
            table_name: string;
            column_name: string;
            data_type: string;
            nullable: boolean;
          }>;
          const constraints = (await client.query(SCHEMA_CONSTRAINTS_SQL)).rows as unknown as Array<{
            table_name: string;
            constraint_type: string;
            columns: unknown;
            referenced_table: string | null;
            referenced_columns: unknown;
          }>;

          const byTable = new Map<
            string,
            {
              name: string;
              columns: Array<{ name: string; type: string; nullable: boolean }>;
              primaryKey: string[];
              uniqueKeys: string[][];
              foreignKeys: Array<{
                columns: string[];
                referencesTable: string;
                referencesColumns: string[];
              }>;
            }
          >();

          for (const column of columns) {
            let table = byTable.get(column.table_name);
            if (!table) {
              table = {
                name: column.table_name,
                columns: [],
                primaryKey: [],
                uniqueKeys: [],
                foreignKeys: [],
              };
              byTable.set(column.table_name, table);
            }
            table.columns.push({
              name: column.column_name,
              type: column.data_type,
              nullable: Boolean(column.nullable),
            });
          }

          const asStringArray = (value: unknown): string[] =>
            Array.isArray(value) ? value.map((item) => String(item)) : [];

          for (const constraint of constraints) {
            const table = byTable.get(constraint.table_name);
            if (!table) continue;
            const columnsInKey = asStringArray(constraint.columns);
            if (constraint.constraint_type === "p") {
              table.primaryKey = columnsInKey;
            } else if (constraint.constraint_type === "u") {
              table.uniqueKeys.push(columnsInKey);
            } else if (constraint.constraint_type === "f" && constraint.referenced_table) {
              table.foreignKeys.push({
                columns: columnsInKey,
                referencesTable: constraint.referenced_table,
                referencesColumns: asStringArray(constraint.referenced_columns),
              });
            }
          }

          return [...byTable.values()].sort((a, b) => a.name.localeCompare(b.name));
        });

        const text = tables
          .map(
            (table) =>
              `${table.name}: ${table.columns.map((column) => `${column.name} ${column.type}`).join(", ")}. ` +
              `Primary key (${table.primaryKey.join(", ")}).` +
              (table.foreignKeys.length > 0
                ? ` Foreign keys: ${table.foreignKeys
                    .map(
                      (key) =>
                        `(${key.columns.join(", ")}) references ${key.referencesTable}(${key.referencesColumns.join(", ")})`,
                    )
                    .join("; ")}.`
                : ""),
          )
          .join("\n");

        return textResult(text, { tables });
      } catch (error) {
        console.error("describe_schema failed:", messageOf(error));
        return recoverableError("Could not read the schema. Check the database connection and try again.");
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten named sales questions with a fixed, reviewed SQL query scoped to the signed-in user's company: monthly revenue, top products, top customers, revenue by category, average order value, units by product, revenue by city, repeat customers, best month, or each customer's last order. Use when the user asks about sales, customers or products. You choose a question name; you never write SQL.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTION_NAMES as [string, ...string[]])
          .describe(
            `One of: ${BUSINESS_QUESTION_NAMES.map(
              (name) => `${name} (${BUSINESS_QUESTIONS[name].description})`,
            ).join("; ")}`,
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        answer: z.string(),
        rows: z.array(RowSchema),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ question }) => {
      const missing = databaseMissing();
      if (missing) return recoverableError(missing);

      const definition = BUSINESS_QUESTIONS[question as keyof typeof BUSINESS_QUESTIONS];
      if (!definition) return recoverableError(`Unknown question: ${question}.`);

      try {
        const rows = await forTenant(identity, async (client) =>
          normalizeRows((await client.query(definition.sql, [identity.orgId])).rows),
        );

        const text = `${definition.description}.\n\n${markdownTable(rows)}`;
        return textResult(text, { question, answer: definition.description, rows });
      } catch (error) {
        console.error(`answer_business_question(${question}) failed:`, messageOf(error));
        return recoverableError(`Could not answer ${question}. Check the database connection and try again.`);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized designs",
      description:
        "Run one business question against both the old flat spreadsheet table and the normalized sales tables, and report the differences and anomalies. Use when the user asks why normalization matters or what was wrong with the old spreadsheet.",
      inputSchema: z.object({
        question: z
          .enum(COMPARE_QUESTION_NAMES as [string, ...string[]])
          .describe(
            `One of: ${COMPARE_QUESTION_NAMES.map(
              (name) => `${name} (${COMPARE_QUESTIONS[name].description})`,
            ).join("; ")}`,
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        flat: z.array(RowSchema),
        normalized: z.array(RowSchema),
        anomalies: z.array(RowSchema),
        bundledRows: z.number().int().nonnegative(),
        note: z.string(),
      }),
      annotations: readOnlyAnnotations,
    },
    async ({ question }) => {
      const missing = databaseMissing();
      if (missing) return recoverableError(missing);

      const definition = COMPARE_QUESTIONS[question as keyof typeof COMPARE_QUESTIONS];
      if (!definition) return recoverableError(`Unknown comparison: ${question}.`);

      try {
        const result = await forTenant(identity, async (client) => {
          const flat = normalizeRows((await client.query(definition.flatSql, [identity.orgId])).rows);
          const normalized = normalizeRows((await client.query(definition.normalizedSql, [identity.orgId])).rows);
          const anomalies = normalizeRows((await client.query(ANOMALY_SQL, [identity.orgId])).rows);
          const bundled = normalizeRows((await client.query(BUNDLED_ROWS_SQL, [identity.orgId])).rows);
          const bundledRows = Number(bundled[0]?.bundled_rows ?? 0);
          return { flat, normalized, anomalies, bundledRows };
        });

        const note =
          "The flat table repeats customer and product facts on every line, so one fact can disagree with itself. " +
          "Bundle cells put several products in one cell, so the flat revenue for those lines cannot be split per product. " +
          "The normalized tables store each fact once and use each product's own price, which is why the totals can differ.";

        const text = [
          definition.description,
          `Flat rows: ${result.flat.length}; normalized rows: ${result.normalized.length}.`,
          `Bundled rows still in the flat table: ${result.bundledRows}.`,
          result.anomalies.length > 0
            ? `Customers with disagreeing cities in the flat table:\n${markdownTable(result.anomalies)}`
            : "No disagreeing customer cities were found in the flat table.",
          `Flat result:\n${markdownTable(result.flat)}`,
          `Normalized result:\n${markdownTable(result.normalized)}`,
        ].join("\n\n");

        return textResult(text, {
          question,
          flat: result.flat,
          normalized: result.normalized,
          anomalies: result.anomalies,
          bundledRows: result.bundledRows,
          note,
        });
      } catch (error) {
        console.error(`compare_designs(${question}) failed:`, messageOf(error));
        return recoverableError(`Could not compare the designs. Check the database connection and try again.`);
      }
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in company's orders, newest first, with optional filters for date range, customer (name or email part) and product name part. Returns each order's id, date, customer, item count and total, plus an opaque nextCursor for the next page (null when there are no more). Read-only.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      const missing = databaseMissing();
      if (missing) return recoverableError(missing);

      try {
        const result = await forTenant(identity, (client) =>
          listOrders(client, identity.orgId, input),
        );
        const table = markdownTable(
          result.orders.map((order) => ({
            orderId: order.orderId,
            orderDate: order.orderDate,
            customer: order.customer,
            items: order.items,
            total: order.total,
          })),
        );
        const footer = result.nextCursor
          ? `More orders are available. Call list_orders again with the same filters and cursor "${result.nextCursor}".`
          : "No more orders.";
        return textResult(`${table}\n\n${footer}`, { ...result });
      } catch (error) {
        if (error instanceof OrderToolError) return recoverableError(error.message);
        console.error("list_orders failed:", messageOf(error));
        return recoverableError("Could not list orders. Check the database connection and try again.");
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Summarize the signed-in company's sales by month (newest first), by product or by customer (highest revenue first): orders, units and revenue per group, plus overall totals for the date range. Read-only; returns a bounded number of rows.",
      inputSchema: getSalesSummaryInput,
      outputSchema: getSalesSummaryOutput,
      annotations: readOnlyAnnotations,
    },
    async (input) => {
      const missing = databaseMissing();
      if (missing) return recoverableError(missing);

      try {
        const result = await forTenant(identity, (client) =>
          getSalesSummary(client, identity.orgId, input),
        );
        const table = markdownTable(
          result.rows.map((row) => ({
            label: row.label,
            orders: row.orders,
            units: row.units,
            revenue: row.revenue,
          })),
        );
        const text =
          `Sales by ${result.groupBy}.\n\n${table}\n\n` +
          `Totals: ${result.totals.orders} orders, ${result.totals.units} units, revenue ${result.totals.revenue}.`;
        return textResult(text, { ...result });
      } catch (error) {
        if (error instanceof OrderToolError) return recoverableError(error.message);
        console.error("get_sales_summary failed:", messageOf(error));
        return recoverableError("Could not summarize sales. Check the database connection and try again.");
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new order for an existing customer of the signed-in company, using exact product names from the catalog and a quantity per product. Each product may appear once per order. The server assigns the order id and copies each product's current price onto its line, all in one transaction. Use only when the user asks to place or record an order.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      annotations: writeAnnotations,
    },
    async (input) => {
      const missing = databaseMissing();
      if (missing) return recoverableError(missing);

      try {
        const result = await forTenant(identity, (client) =>
          createOrder(client, identity.orgId, input),
        );
        const lines = result.items
          .map((item) => `- ${item.productName} x ${item.quantity} @ ${item.unitPrice}`)
          .join("\n");
        const text = `Order ${result.orderId} created. Total: ${result.total}.\n${lines}`;
        return textResult(text, { ...result });
      } catch (error) {
        if (error instanceof OrderToolError) return recoverableError(error.message);
        console.error("create_order failed:", messageOf(error));
        return recoverableError(
          "Could not create the order. Check the customer email, product names and quantities, then try again.",
        );
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company and their roles. Admin only; members are refused by the server, not just hidden.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string().optional(),
            email: z.string().optional(),
            role: z.string(),
          }),
        ),
      }),
      annotations: readOnlyAnnotations,
    },
    async () => {
      // Hiding a tool from a list is not authorization. The role check runs on
      // every call, so a member who knows the name still gets a refusal.
      if (identity.role !== "admin") {
        return recoverableError("Forbidden (403): only company admins can list company members.");
      }
      try {
        const context = await auth.$context;
        const rows = (await context.adapter.findMany({
          model: "member",
          where: [{ field: "organizationId", value: identity.orgId }],
          limit: 100,
        })) as Array<{ userId: string; role: string }>;

        const members = await Promise.all(
          rows.map(async (row) => {
            const user = (await context.adapter.findOne({
              model: "user",
              where: [{ field: "id", value: row.userId }],
            })) as { name?: string; email?: string } | null;
            return { userId: row.userId, name: user?.name, email: user?.email, role: row.role };
          }),
        );

        const text = members.map((member) => `${member.email ?? member.userId}: ${member.role}`).join("\n");
        return textResult(text || "No members found.", { members });
      } catch (error) {
        console.error("list_company_members failed:", messageOf(error));
        return recoverableError("Could not list company members. Try again later.");
      }
    },
  );

  return server;
}

async function memberRole(orgId: string, userId: string): Promise<Identity["role"] | null> {
  const context = await auth.$context;
  const member = (await context.adapter.findOne({
    model: "member",
    where: [
      { field: "organizationId", value: orgId },
      { field: "userId", value: userId },
    ],
  })) as { role?: string } | null;

  if (!member) return null;
  return member.role === "admin" ? "admin" : "member";
}

function claimsOf(authInfo: AuthInfo | undefined): Identity | null {
  const extra = authInfo?.extra as { userId?: string; orgId?: string; role?: string } | undefined;
  if (!extra?.userId || !extra.orgId) return null;
  return {
    userId: extra.userId,
    orgId: extra.orgId,
    role: extra.role === "admin" ? "admin" : "member",
  };
}

const handler: ReturnType<typeof createMcpHandler> = createMcpHandler(
  (ctx) => {
    const identity = claimsOf(ctx.authInfo);
    if (!identity) {
      // Fail closed: a request without a tenant context never reaches a tool.
      throw new Error("Missing tenant context on an authenticated MCP request");
    }
    return createServer(identity);
  },
  { route: "/mcp", legacy: "reject" },
);

const mcpResource = `${baseURL}/mcp`;

// requireMcpAuth verifies the bearer token (signature, issuer, audience and
// expiry) and answers with an RFC 9728 challenge when it is missing. The
// company comes from the verified token; the role is re-read from D1 here, on
// every request, so a removal or demotion takes effect on the next call.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const userId = typeof claims.sub === "string" ? claims.sub : "";
    const orgId = typeof claims.org_id === "string" ? claims.org_id : "";
    if (!userId || !orgId) {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "This token is not bound to a company. Reconnect the connector." },
          id: null,
        },
        { status: 403 },
      );
    }

    const role = await memberRole(orgId, userId);
    if (!role) {
      return Response.json(
        {
          jsonrpc: "2.0",
          error: { code: -32003, message: "Your company membership was not found. Reconnect the connector." },
          id: null,
        },
        { status: 403 },
      );
    }

    const authorization = request.headers.get("authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");
    return handler.fetch(request, {
      authInfo: {
        token,
        clientId: String(claims.azp ?? claims.client_id ?? "unknown"),
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        extra: { userId, orgId, role },
      },
    });
  },
  { resource: mcpResource },
);

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // The OAuth provider owns /api/auth (authorize, token, consent) and the
    // well-known discovery documents MCP clients look for.
    if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    if (url.pathname === "/mcp") return protectedMcp(request);
    if (url.pathname === "/login") return handleLoginPage(request);
    if (url.pathname === "/signup") return handleSignUpPage(request);
    if (url.pathname === "/consent") return handleConsentPage(request);

    return new Response("Not found", { status: 404 });
  },
};
