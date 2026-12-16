https://learn-mcp-step-05.msmile.workers.dev/mcp

Deployed on 2026-12-17 and tested in ChatGPT and Claude.

## What I built

The step 4 server, with the KV notes tools removed and a real sales database added behind the same sign-in. Better Auth still keeps users, companies, sessions and OAuth data in D1; the business data now lives in Neon Postgres.

The Neon database holds the client's messy spreadsheet in `staging.flat_sales` and the normalized design in five tables: `sales.customers`, `sales.categories`, `sales.products`, `sales.orders` and `sales.order_items`. Four numbered migrations take the flat sheet through 1NF, 2NF and 3NF. Every row carries `org_id`, every primary key starts with `org_id`, and every foreign key includes it, so one company's row can never point at another company's row.

Three read-only tools sit on top:

- `describe_schema` reads the live Postgres catalog and returns the tables, columns and keys (no sample rows).
- `answer_business_question` takes one of ten named questions and runs a fixed, parameterized query scoped to the signed-in company.
- `compare_designs` runs one question against the flat sheet and the normalized tables, and reports the anomalies the flat design causes.

The admin-only `list_company_members` tool from step 4 is still there. No tool takes SQL, a company ID or a user ID as input.

## The walkthrough: from the flat sheet to 3NF

### Step 0: the flat sheet (`001_staging_flat_sales.sql`)

`staging.flat_sales` is one row per order line, exactly as the client sends it. The customer's name, email and city are repeated on every line, and so are the product's name, category and price. A year of sales is loaded (December 2025 to November 2026), plus three rows that put two products in one cell ("Stapler, Tape" and two more), and one row where a customer's city disagrees with their other rows.

Its anomalies:

- **Update anomaly:** Bilal Ahmed's rows say both `Lahore` and `Lahore Cantt`. Changing his address means finding and updating every row, and missing one leaves two answers.
- **Insert anomaly:** there is no customers or products table. A customer who has not ordered yet, or a product that has not sold yet, cannot be recorded at all: both exist only as part of an order line.
- **Delete anomaly:** deleting a customer's orders deletes the only copy of their name, email and city.

`npm run db:anomalies` shows all three with queries. The insert and delete examples run inside a transaction that is always rolled back.

### 1NF (`002_first_normal_form.sql`)

**Rule:** every cell holds one value, and there are no repeating groups.

**Offending columns:** three `product_name` cells hold several products: `Stapler, Tape`, `Notebook, Pen` and `Keyboard, Mouse`.

**Fix:** `staging.sales_1nf` splits each bundle cell into one row per product, using `unnest(string_to_array(product_name, ','))`. A bundle recorded quantity 2, so each split line gets quantity 1. A bundle also recorded one price for the whole cell, so each split line looks up that product's price from the product's own rows; anything else would put the bundle's price on every product in it.

The key is now `(org_id, order_id, product_name)`, because a product appears once in an order.

### 2NF (`003_second_normal_form.sql`)

**Rule:** with a composite key, every non-key column must depend on the whole key, not part of it.

**Offending facts:** with the key `(org_id, order_id, product_name)`:

- the order date and the customer's name, email and city depend on `order_id` alone;
- the category and price depend on `product_name` alone;
- only quantity depends on both parts.

**Fix:** three tables.

- `staging.orders_2nf` is keyed by `(org_id, order_id)` and holds the order date and the customer's details.
- `staging.products_2nf` is keyed by `(org_id, product_name)` and holds the category and price.
- `staging.order_items_2nf` is keyed by `(org_id, order_id, product_name)` and holds only quantity, with foreign keys that include `org_id`.

### 3NF (`004_third_normal_form.sql`)

**Rule:** no non-key column depends on another non-key column; each fact lives once, where it belongs.

**Offending facts:** in `orders_2nf`, the customer's name, email and city describe the customer, not the order. In `products_2nf`, the category name describes the category, not the product.

**Fix:** the final five tables.

- `sales.customers`: one row per customer, unique `(org_id, email)`.
- `sales.categories`: one row per category, unique `(org_id, name)`.
- `sales.products`: keyed by `(org_id, product_id)`, with `(org_id, category_id)` pointing at a category and unique `(org_id, name)`.
- `sales.orders`: keyed by `(org_id, order_id)`, with `(org_id, customer_id)` pointing at a customer.
- `sales.order_items`: keyed by `(org_id, order_id, product_id)`, pointing at its order and product, with `quantity` and `unit_price`.

Where the flat sheet disagreed about Bilal's city, the customer row takes the city from his most recent order. The flat sheet keeps the contradiction, so `compare_designs` can still show it.

Constraints enforce the design: `NOT NULL` on every fact, `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`, an email shape check, `UNIQUE (org_id, email)` and `UNIQUE (org_id, name)`, composite primary keys, composite foreign keys, and indexes on the customer and product foreign keys.

### The copy on purpose

`sales.order_items.unit_price` deliberately breaks 3NF. A product has a current price on `sales.products`, but a sale must keep the price the customer actually paid. If an order line read the catalog price, changing a product's price today would rewrite last year's revenue. So the price at the time of sale is copied onto the line, once, on purpose.

### Migrations

`scripts/migrate.mjs` applies `db/migrations/*.sql` in numeric order, once each, and records the version, file name, SHA-256 checksum and time in `public.schema_migrations`. A migration and its record commit in the same transaction. Editing a file after it has run is refused: add a new migration instead. `npm run db:reset:test` drops the `sales` and `staging` schemas and rebuilds them, which is how every test run starts.

## ER diagram

```mermaid
erDiagram
  CUSTOMERS ||--o{ ORDERS : places
  ORDERS ||--|{ ORDER_ITEMS : contains
  PRODUCTS ||--o{ ORDER_ITEMS : "is sold in"
  CATEGORIES ||--o{ PRODUCTS : groups

  CUSTOMERS {
    text org_id PK
    bigint customer_id PK
    text name
    text email UK
    text city
  }
  CATEGORIES {
    text org_id PK
    bigint category_id PK
    text name UK
  }
  PRODUCTS {
    text org_id PK
    bigint product_id PK
    text name UK
    bigint category_id FK
    numeric unit_price
  }
  ORDERS {
    text org_id PK
    text order_id PK
    bigint customer_id FK
    date order_date
  }
  ORDER_ITEMS {
    text org_id PK
    text order_id PK
    bigint product_id PK
    integer quantity
    numeric unit_price
  }
```

Every `PK` and `FK` shown above is really a composite key that starts with `org_id`; the diagram is shortened so it stays readable.

## The tools

- **`describe_schema`** reads `pg_catalog` for the `sales` schema and returns each table's columns and types, primary key, unique keys and foreign keys. It returns no sample rows and no indexes, so the answer stays small as the schema grows.
- **`answer_business_question`** takes one enum value: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `average_order_value`, `units_by_product`, `revenue_by_city`, `repeat_customers`, `best_month` or `customer_last_order`. Each is a fixed query in `src/business.ts`, and the only parameter is the company from the verified token (`$1`).
- **`compare_designs`** takes one of three fixed comparisons (`monthly_revenue`, `top_products`, `customer_cities`), runs it against `staging.flat_sales` and the normalized tables, and returns both result sets plus the customer-city anomaly and the number of bundled rows still in the flat sheet.

## Choices

- **D1 for auth, Neon for business data.** The two stores never share a table, and the business database can grow without touching sign-in data.
- **One Postgres `Client` per tool call.** A Worker request must not share an I/O object with another request. The client is created, used and closed inside the call, and every client has an `error` listener so a dropped connection is logged instead of becoming an unhandled error. Pooling and query caching arrive with Hyperdrive in step 6.
- **The company comes from the token.** The `org_id` claim is added to the access token from the session's active company, with a membership-row fallback for the first sign-in. The role is re-read from D1 on every request. No tool accepts a company or user ID.
- **No SQL from the model.** The model picks a question name; the SQL is written, reviewed and parameterized in `src/business.ts`. That keeps it from reading another company's rows or running something expensive.
- **The demo company is fixed, and the seed copies it.** The migrations load `demo-company`. `npm run db:seed -- <org_id>` copies those rows, with the same IDs so the relationships still hold, into the signed-in learner's company. It also copies the flat rows, so `compare_designs` works for that company, and it is safe to run twice.
- **The staging tables stay.** They are the teaching record of the walkthrough, and `compare_designs` needs the flat sheet. They are never used by `answer_business_question`.

## Security review

Checked:

- The connection string is a Wrangler secret and a git-ignored `.dev.vars` value, never a `wrangler.jsonc` var. `.dev.vars.example` has names only.
- No tool takes SQL, a table name, a company ID or a user ID. Every query is fixed and every value is a parameter.
- Every query is scoped by `org_id`, and `org_id` comes only from the verified token. `describe_schema` exposes the design, not any company's rows.
- The role check for `list_company_members` runs inside the handler on every call.
- All three business tools are annotated `readOnlyHint: true`.
- Error text returned to the model is generic; connection strings and row data are not logged. Postgres errors log their message only.
- Tests run only against `TEST_DATABASE_URL`, and the runner refuses to run when it equals `DATABASE_URL`.

## How to run, test and deploy

Create this step's own resources (replace the IDs in `wrangler.jsonc` with yours):

```bash
npx wrangler d1 create learn-mcp-step-05-auth
```

In Neon, use the project's existing branches: `step-05` holds the data the deployed Worker reads (this step's own branch), and `test` is the database the tests own. Create no new branch or other Neon resource. Copy `.dev.vars.example` to `.dev.vars` and set:

- `BETTER_AUTH_SECRET` to a long random value;
- `DATABASE_URL` to the `step-05` branch's connection string;
- `TEST_DATABASE_URL` to the `test` branch's connection string.

Never commit `.dev.vars`, and never point `TEST_DATABASE_URL` at the same database as `DATABASE_URL`: the tests drop and rebuild the `sales` and `staging` schemas.

```bash
npm install
npm run db:local       # auth tables in the local D1
npm run db:migrate     # sales migrations on DATABASE_URL
npm run db:anomalies   # the update, insert and delete anomalies
npm run typecheck
npm test               # drops and rebuilds TEST_DATABASE_URL, then checks it
npm run dev            # http://127.0.0.1:8788
```

`npm test` runs the CIMD transport unit tests and ten Postgres checks: migrations recorded once, the five tables, composite keys, the row counts, the constraints, all ten questions, tenant isolation, `compare_designs`, and a seeded second company.

`npm run test:http` is an optional end-to-end check over the authenticated `/mcp` route. Start a dev server pointed at `TEST_DATABASE_URL` first, on a different port (for example 8789), and set `MCP_TEST_BASE_URL` to that origin.

Deployed with these commands:

```bash
npx wrangler login
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put DATABASE_URL
npm run db:remote      # auth migrations to the remote D1
npm run deploy
```

Before deploying I applied the sales migrations to the `step-05` Neon branch with that branch's connection string. After deploying I signed up through the connector, read my company's `org_id` from the remote D1 (`npx wrangler d1 execute learn-mcp-step-05-auth --remote --json --command "SELECT id, name FROM organization"`), and ran `npm run db:seed -- <my-org-id>` against the `step-05` branch. `BETTER_AUTH_URL` in `wrangler.jsonc` was already set to the Worker's URL.

If a tool says it cannot reach the database after a deploy, run `npx wrangler tail learn-mcp-step-05 --format pretty` and call the tool again: the error line shows whether the Worker can reach Neon. A wrong `DATABASE_URL` secret is the first thing to check; set it again from `.dev.vars` without printing it.

## Try it in Claude and ChatGPT

1. "Use describe_schema to explain my sales database: the tables, the keys, and why the keys include org_id."
2. "What was my monthly revenue? Which products and customers earned the most, and what is my average order value?"
3. "Use compare_designs for monthly_revenue and explain why the flat spreadsheet's totals differ from the normalized tables."
4. "Why did the old spreadsheet give one customer two different cities?"

Screenshots from both clients are saved as `claude.png` and `chatgpt.png` in this folder.


## Reflection

### 1. What I learned

I learned why using one big spreadsheet as a database can cause problems. For example, the same customer can have different cities in different rows, a customer cannot be added without placing an order, and deleting an order can also delete customer information.

I understood how splitting the data into 1NF, 2NF, and 3NF helps fix these problems step by step. I also learned why we use numbered migrations to make database changes in an organized way.

Another important thing I learned was using `org_id` in primary keys and foreign keys. This helps make sure one company cannot access or connect its data with another company's records. I also learned that the AI model should choose from predefined questions instead of writing SQL queries itself.

### 2. What was hard and how I fixed it

I faced a few issues while testing and deploying my project.

After deployment, ChatGPT showed that the database schema was unavailable, even though everything was working locally. To find the problem, I ran `npx wrangler tail` and found a "cannot connect to the specified address" error. After checking it, I realized that my deployed `DATABASE_URL` secret was incorrect. I set it again using the value from `.dev.vars` without showing or printing the secret, and after that the tool started working.

I also faced an "Invalid origin" error during HTTP testing. The problem was that my dev server port did not match the port configured in `BETTER_AUTH_URL`. I fixed it by running the server on port `8788`.

Another issue was that my test database and development database were using the same connection string. The test runner did not allow this, so I had to understand why separate database connections were important.

These issues helped me understand that sometimes the code is correct, but deployment settings and environment variables can still cause problems.

### 3. What I want to learn next

Next, I want to learn more about Hyperdrive and connection pooling so that my Worker can manage PostgreSQL connections more efficiently instead of opening a new connection for every request.

I also want to learn about Row-Level Security (RLS) so that database security does not depend only on the queries written in my application.

Apart from that, I want to practise using `EXPLAIN` to understand how database queries work and how to check their performance. I will also learn when an index is actually needed instead of adding indexes without a reason.
