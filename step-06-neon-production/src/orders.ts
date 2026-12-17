// The production order tools: list_orders, get_sales_summary and create_order.
//
// Every function takes the pg Client that forTenant already opened inside a
// transaction with app.tenant_id set, plus the org id from the verified token.
// Each SQL statement also filters on org_id (a second guard behind row-level
// security), passes every value as a parameter, and returns small shaped rows.
// This module imports neither the Workers runtime nor the pg driver, so Node
// tests can run the same functions on a plain pg Client.

import { z } from "zod";

export interface QueryResultLike {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

export interface Queryable {
  query(text: string, params?: unknown[]): Promise<QueryResultLike>;
}

// A safe message a tool may return to the model as a recoverable error.
export class OrderToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderToolError";
  }
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const dateString = z
  .string()
  .regex(DATE_PATTERN, "Use YYYY-MM-DD")
  .refine(isRealDate, "Use a real calendar date in YYYY-MM-DD format");

const LIKE_ESCAPE = "ESCAPE '\\'";

// Escape the wildcard characters so a customer or product name like "50% off"
// searches for those characters literally. The value is still a parameter.
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export const LIST_ORDERS_SQL = `
  SELECT
    o.order_id,
    to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
    cu.name AS customer,
    count(i.product_id)::int AS items,
    round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS total
  FROM sales.orders o
  JOIN sales.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE $4 ${LIKE_ESCAPE} OR cu.email ILIKE $4 ${LIKE_ESCAPE})
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1
      FROM sales.order_items i2
      JOIN sales.products p ON p.org_id = i2.org_id AND p.product_id = i2.product_id
      WHERE i2.org_id = o.org_id
        AND i2.order_id = o.order_id
        AND p.name ILIKE $5 ${LIKE_ESCAPE}
    ))
    AND ($6::date IS NULL OR $7::text IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::text))
  GROUP BY o.order_id, o.order_date, cu.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

export const SUMMARY_MONTH_SQL = `
  SELECT
    to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS label,
    count(DISTINCT o.order_id)::int AS orders,
    sum(i.quantity)::int AS units,
    round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
  FROM sales.orders o
  JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
  GROUP BY 1
  ORDER BY 1 DESC
  LIMIT $4`;

export const SUMMARY_PRODUCT_SQL = `
  SELECT
    p.name AS label,
    count(DISTINCT o.order_id)::int AS orders,
    sum(i.quantity)::int AS units,
    round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
  FROM sales.orders o
  JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN sales.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE o.org_id = $1
    AND i.org_id = $1
    AND p.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
  GROUP BY p.name
  ORDER BY revenue DESC, p.name
  LIMIT $4`;

export const SUMMARY_CUSTOMER_SQL = `
  SELECT
    cu.name AS label,
    count(DISTINCT o.order_id)::int AS orders,
    sum(i.quantity)::int AS units,
    round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS revenue
  FROM sales.orders o
  JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  JOIN sales.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  WHERE o.org_id = $1
    AND i.org_id = $1
    AND cu.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
  GROUP BY cu.name
  ORDER BY revenue DESC, cu.name
  LIMIT $4`;

export const SUMMARY_TOTALS_SQL = `
  SELECT
    count(DISTINCT o.order_id)::int AS orders,
    coalesce(sum(i.quantity), 0)::int AS units,
    round(coalesce(sum(i.quantity * i.unit_price), 0)::numeric, 2)::float8 AS revenue
  FROM sales.orders o
  JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)`;

const FIND_CUSTOMER_SQL = `
  SELECT cu.customer_id
  FROM sales.customers cu
  WHERE cu.org_id = $1 AND lower(cu.email) = lower($2)
  LIMIT 1`;

const FIND_PRODUCTS_SQL = `
  SELECT p.product_id, p.name, p.unit_price::float8 AS unit_price
  FROM sales.products p
  WHERE p.org_id = $1 AND lower(p.name) = ANY($2::text[])`;

const LOCK_ORDER_PREFIX_SQL = `SELECT pg_advisory_xact_lock(hashtext($1)) AS locked`;

const NEXT_ORDER_ID_SQL = `
  SELECT coalesce(max(substring(o.order_id from '^ORD-[0-9]{6}-([0-9]+)$')::int), 0) + 1 AS next_number
  FROM sales.orders o
  WHERE o.org_id = $1 AND o.order_id LIKE $2`;

const INSERT_ORDER_SQL = `
  INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
  VALUES ($1, $2, $3, $4)`;

const INSERT_ORDER_ITEMS_SQL = `
  INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, v.quantity, p.unit_price
  FROM unnest($3::bigint[], $4::int[]) AS v(product_id, quantity)
  JOIN sales.products p ON p.org_id = $1 AND p.product_id = v.product_id`;

const ORDER_TOTAL_SQL = `
  SELECT round(sum(i.quantity * i.unit_price)::numeric, 2)::float8 AS total
  FROM sales.orders o
  JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_id = $2
  GROUP BY o.order_id`;

// Every tenant SQL statement in this file, exported so the query check can
// inspect each one (scripts/test-rls.mjs).
export const ORDER_SQL = {
  listOrders: LIST_ORDERS_SQL,
  summaryMonth: SUMMARY_MONTH_SQL,
  summaryProduct: SUMMARY_PRODUCT_SQL,
  summaryCustomer: SUMMARY_CUSTOMER_SQL,
  summaryTotals: SUMMARY_TOTALS_SQL,
  findCustomer: FIND_CUSTOMER_SQL,
  findProducts: FIND_PRODUCTS_SQL,
  nextOrderId: NEXT_ORDER_ID_SQL,
  insertOrder: INSERT_ORDER_SQL,
  insertOrderItems: INSERT_ORDER_ITEMS_SQL,
  orderTotal: ORDER_TOTAL_SQL,
} as const;

// ---------------------------------------------------------------------------
// list_orders

export const listOrdersInput = z
  .object({
    dateFrom: dateString.optional().describe("Earliest order date, YYYY-MM-DD (inclusive)."),
    dateTo: dateString.optional().describe("Latest order date, YYYY-MM-DD (inclusive)."),
    customer: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Part of the customer's name or email (case-insensitive)."),
    product: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Part of a product name in the order (case-insensitive)."),
    limit: z.number().int().min(1).max(50).default(20).describe("Page size, 1 to 50 (default 20)."),
    cursor: z
      .string()
      .min(1)
      .max(299)
      .optional()
      .describe("Opaque nextCursor from a previous list_orders result; omit for the first page."),
  })
  .refine(
    (value) => !value.dateFrom || !value.dateTo || value.dateFrom <= value.dateTo,
    { message: "dateFrom must be on or before dateTo.", path: ["dateTo"] },
  );

export type ListOrdersInput = z.infer<typeof listOrdersInput>;

export const listOrdersOutput = z.object({
  orders: z.array(
    z.object({
      orderId: z.string(),
      orderDate: z.string(),
      customer: z.string(),
      items: z.number().int().nonnegative(),
      total: z.number(),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export type ListOrdersOutput = z.infer<typeof listOrdersOutput>;

const cursorSchema = z
  .object({
    d: z.string().regex(DATE_PATTERN),
    id: z.string().min(1).max(100),
  })
  .strict();

function encodeCursor(orderDate: string, orderId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ d: orderDate, id: orderId }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { d: string; id: string } {
  try {
    const normalized = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const result = cursorSchema.safeParse(parsed);
    if (!result.success || !isRealDate(result.data.d)) throw new Error("bad cursor");
    return result.data;
  } catch {
    throw new OrderToolError(
      "That cursor is not valid. Start again without a cursor to get a fresh first page.",
    );
  }
}

export async function listOrders(
  client: Queryable,
  orgId: string,
  input: ListOrdersInput,
): Promise<ListOrdersOutput> {
  const limit = input.limit ?? 20;
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  const customerPattern = input.customer ? `%${escapeLike(input.customer)}%` : null;
  const productPattern = input.product ? `%${escapeLike(input.product)}%` : null;

  const params: unknown[] = [
    orgId,
    input.dateFrom ?? null,
    input.dateTo ?? null,
    customerPattern,
    productPattern,
    cursor ? cursor.d : null,
    cursor ? cursor.id : null,
    limit + 1,
  ];

  const result = await client.query(LIST_ORDERS_SQL, params);
  const rows = result.rows.map((row) => ({
    orderId: String(row.order_id),
    orderDate: String(row.order_date),
    customer: String(row.customer),
    items: Number(row.items ?? 0),
    total: Number(row.total ?? 0),
  }));
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  const nextCursor = hasMore && last ? encodeCursor(last.orderDate, last.orderId) : null;

  return { orders: page, nextCursor };
}

// ---------------------------------------------------------------------------
// get_sales_summary

export const getSalesSummaryInput = z
  .object({
    groupBy: z
      .enum(["month", "product", "customer"])
      .describe("Group sales by month (YYYY-MM, newest first), product or customer."),
    dateFrom: dateString.optional().describe("Earliest order date, YYYY-MM-DD (inclusive)."),
    dateTo: dateString.optional().describe("Latest order date, YYYY-MM-DD (inclusive)."),
    limit: z.number().int().min(1).max(50).default(12).describe("Maximum rows, 1 to 50 (default 12)."),
  })
  .refine(
    (value) => !value.dateFrom || !value.dateTo || value.dateFrom <= value.dateTo,
    { message: "dateFrom must be on or before dateTo.", path: ["dateTo"] },
  );

export type GetSalesSummaryInput = z.infer<typeof getSalesSummaryInput>;

export const getSalesSummaryOutput = z.object({
  groupBy: z.enum(["month", "product", "customer"]),
  rows: z.array(
    z.object({
      label: z.string(),
      orders: z.number().int().nonnegative(),
      units: z.number().int().nonnegative(),
      revenue: z.number(),
    }),
  ),
  totals: z.object({
    orders: z.number().int().nonnegative(),
    units: z.number().int().nonnegative(),
    revenue: z.number(),
  }),
});

export type GetSalesSummaryOutput = z.infer<typeof getSalesSummaryOutput>;

const SUMMARY_SQL_BY_GROUP = {
  month: SUMMARY_MONTH_SQL,
  product: SUMMARY_PRODUCT_SQL,
  customer: SUMMARY_CUSTOMER_SQL,
} as const;

export async function getSalesSummary(
  client: Queryable,
  orgId: string,
  input: GetSalesSummaryInput,
): Promise<GetSalesSummaryOutput> {
  const limit = input.limit ?? 12;
  const dateParams = [orgId, input.dateFrom ?? null, input.dateTo ?? null];
  const rowsResult = await client.query(SUMMARY_SQL_BY_GROUP[input.groupBy], [
    ...dateParams,
    limit,
  ]);
  const totalsResult = await client.query(SUMMARY_TOTALS_SQL, dateParams);

  const rows = rowsResult.rows.map((row) => ({
    label: String(row.label),
    orders: Number(row.orders ?? 0),
    units: Number(row.units ?? 0),
    revenue: Number(row.revenue ?? 0),
  }));
  const totalsRow = totalsResult.rows[0] ?? {};
  const totals = {
    orders: Number(totalsRow.orders ?? 0),
    units: Number(totalsRow.units ?? 0),
    revenue: Number(totalsRow.revenue ?? 0),
  };

  return { groupBy: input.groupBy, rows, totals };
}

// ---------------------------------------------------------------------------
// create_order

export const createOrderInput = z.object({
  customerEmail: z.string().trim().min(3).max(200).email().describe("Email of an existing customer."),
  orderDate: dateString
    .optional()
    .describe("Order date, YYYY-MM-DD. Defaults to today (UTC); cannot be in the future."),
  items: z
    .array(
      z.object({
        productName: z.string().trim().min(1).max(100).describe("Exact product name (case-insensitive)."),
        quantity: z.number().int().min(1).max(1000).describe("Units ordered, 1 to 1000."),
      }),
    )
    .min(1)
    .max(20)
    .describe("One to twenty lines; each product may appear only once."),
});

export type CreateOrderInput = z.infer<typeof createOrderInput>;

export const createOrderOutput = z.object({
  orderId: z.string(),
  total: z.number(),
  items: z.array(
    z.object({
      productName: z.string(),
      quantity: z.number().int().positive(),
      unitPrice: z.number(),
    }),
  ),
});

export type CreateOrderOutput = z.infer<typeof createOrderOutput>;

// One identical message for a missing customer, a missing product, and another
// company's customer or product, so "not found" never reveals that another
// company's record exists (book lesson 19.10).
export const ORDER_NOT_FOUND_MESSAGE =
  "Order not created: the customer email or one of the product names was not found for your company. " +
  "Check the email and use exact product names from the catalog, then try again.";

export async function createOrder(
  client: Queryable,
  orgId: string,
  input: CreateOrderInput,
): Promise<CreateOrderOutput> {
  const today = new Date().toISOString().slice(0, 10);
  if (input.orderDate !== undefined) {
    if (!isRealDate(input.orderDate)) {
      throw new OrderToolError("Order date must be a real date in YYYY-MM-DD format.");
    }
    if (input.orderDate > today) {
      throw new OrderToolError("Order date cannot be in the future. Use today or an earlier date.");
    }
  }
  const orderDate = input.orderDate ?? today;

  const lines = input.items.map((item) => ({
    productName: item.productName.trim(),
    key: item.productName.trim().toLowerCase(),
    quantity: item.quantity,
  }));
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line.productName) {
      throw new OrderToolError("Every item needs a product name.");
    }
    if (seen.has(line.key)) {
      throw new OrderToolError(
        "Each product may appear only once in an order. Combine the quantities into one line and try again.",
      );
    }
    seen.add(line.key);
  }

  const customerResult = await client.query(FIND_CUSTOMER_SQL, [orgId, input.customerEmail.trim()]);
  const customer = customerResult.rows[0];
  if (!customer) throw new OrderToolError(ORDER_NOT_FOUND_MESSAGE);

  const productsResult = await client.query(FIND_PRODUCTS_SQL, [
    orgId,
    lines.map((line) => line.key),
  ]);
  const productsByKey = new Map<
    string,
    { productId: number; name: string; unitPrice: number }
  >();
  for (const row of productsResult.rows) {
    productsByKey.set(String(row.name).toLowerCase(), {
      productId: Number(row.product_id),
      name: String(row.name),
      unitPrice: Number(row.unit_price),
    });
  }
  const matched = lines.map((line) => {
    const product = productsByKey.get(line.key);
    if (!product) throw new OrderToolError(ORDER_NOT_FOUND_MESSAGE);
    return { product, quantity: line.quantity };
  });

  // Order ids follow the existing format ORD-YYYYMM-NN. An advisory lock on
  // the company and month serializes id assignment inside this transaction, so
  // two concurrent create_order calls cannot pick the same id.
  const yyyymm = orderDate.slice(0, 7).replace("-", "");
  await client.query(LOCK_ORDER_PREFIX_SQL, [`${orgId}:ORD-${yyyymm}`]);
  const nextResult = await client.query(NEXT_ORDER_ID_SQL, [orgId, `ORD-${yyyymm}-%`]);
  const nextNumber = Number(nextResult.rows[0]?.next_number ?? 1);
  const orderId = `ORD-${yyyymm}-${String(nextNumber).padStart(2, "0")}`;

  const insertOrder = await client.query(INSERT_ORDER_SQL, [
    orgId,
    orderId,
    customer.customer_id,
    orderDate,
  ]);
  if (!insertOrder.rowCount || insertOrder.rowCount < 1) {
    throw new Error("Order insert did not write a row");
  }

  const insertItems = await client.query(INSERT_ORDER_ITEMS_SQL, [
    orgId,
    orderId,
    matched.map((line) => line.product.productId),
    matched.map((line) => line.quantity),
  ]);
  if (insertItems.rowCount !== matched.length) {
    throw new Error("Order items insert did not write every line");
  }

  const totalResult = await client.query(ORDER_TOTAL_SQL, [orgId, orderId]);
  const total = Number(totalResult.rows[0]?.total ?? 0);

  return {
    orderId,
    total,
    items: matched.map((line) => ({
      productName: line.product.name,
      quantity: line.quantity,
      unitPrice: line.product.unitPrice,
    })),
  };
}
