https://learn-mcp-step-06.msmile.workers.dev/mcp

# Step 06 — Production data tools on Neon

## What I built

This step turns the read-only sales server from step 5 into a production data layer:

- `src/db.ts` is the only module that imports `pg`. It exposes `forTenant(ctx, fn)`, which validates the company id, opens a short-lived `pg` `Client` using the `HYPERDRIVE` binding's `connectionString`, starts a transaction, sets the company with `set_config('app.tenant_id', $1, true)`, runs the tool's queries, commits (or rolls back on an error) and closes the client. The pure `runInTenant(client, orgId, fn)` helper lets Node tests run the exact same transaction code on a plain `pg` `Client`.
- `src/orders.ts` holds the three new tools' schemas, SQL and logic. It imports neither `pg` nor `cloudflare:workers`, so it can be tested directly in Node.
- `src/index.ts` registers `list_orders`, `get_sales_summary` and `create_order`, and moves every existing tool (`describe_schema`, `answer_business_question`, `compare_designs`) onto `forTenant`. `list_company_members` still checks the D1 membership and admin role from step 4.
- `db/migrations/005_connector_role.sql` creates the least-privilege `stockroom_app` connector role and its grants. `db/migrations/006_row_level_security.sql` turns on forced row-level security and a tenant-isolation policy on every `sales`/`staging` table with an `org_id` column.
- `scripts/` contains migration, connector-credential, seed, dev-server, unit/integration and RLS proof scripts.
- Tests:
  - `scripts/test-all.mjs` runs source/config guards, the CIMD tests, a reset+rebuild of the **test** branch, `scripts/test-db.mjs` (16 tests) and `scripts/test-rls.mjs` (12 tests).
  - `scripts/test-http-run.mjs` starts local `wrangler dev` against the test branch's connector URL through the Hyperdrive local connection string and runs `scripts/test-http-tools.mjs` over real authenticated `/mcp`.
- The step-06 Neon branch, the remote Hyperdrive config, `DATABASE_URL`, `CONNECTOR_DATABASE_URL`, deployment, and Claude/ChatGPT screenshots were **not** created in this run: Neon tooling/credentials were unavailable. See "Choices and what is still manual".

## The tools

All three tools take the company only from the verified token (`identity.orgId`); none accepts a company or user id as input. Every query also filters on `org_id = $1` as a second guard behind RLS.

| Tool | Input (Zod `z.object`) | Output | Notes |
| --- | --- | --- | --- |
| `list_orders` | optional `dateFrom`, `dateTo` (real `YYYY-MM-DD`, `dateFrom <= dateTo`), `customer` (name or email part), `product` (name part), `limit` 1–50 default 20, opaque `cursor` | `{ orders: [{ orderId, orderDate, customer, items, total }], nextCursor }` | Newest first by `(order_date, order_id)`. Keyset cursor encodes the last row's date and id, so pages do not repeat or skip rows. Customer/product searches use parameterized `ILIKE` with `ESCAPE '\'` so `%` and `_` match literally. Read-only annotations. |
| `get_sales_summary` | `groupBy`: `month` \| `product` \| `customer`; optional `dateFrom`, `dateTo`; `limit` 1–50 default 12 | `{ groupBy, rows: [{ label, orders, units, revenue }], totals: { orders, units, revenue } }` | Months are newest first; products/customers are highest revenue first. `totals` always covers the requested date range and equals the sum of the rows. Read-only annotations. |
| `create_order` | `customerEmail` (trimmed email), optional `orderDate` (defaults to today UTC; cannot be in the future), `items`: 1–20 lines of `{ productName, quantity 1–1000 }`, each product at most once | `{ orderId, total, items: [{ productName, quantity, unitPrice }] }` | Writes `sales.orders` + `sales.order_items` in one transaction. Prices are copied from `sales.products` at insert time. Order ids are `ORD-YYYYMM-NN`; a transaction-scoped advisory lock on `(orgId, month)` makes concurrent calls pick different numbers. Non-destructive write annotations (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`). |

`create_order` returns clear recoverable errors for validation failures (duplicate product line, future date, not a real calendar date). A missing customer, a missing product, and another company's customer or product all return the **same** `ORDER_NOT_FOUND_MESSAGE`, so "not found" cannot be used to probe for another company's records.

The existing `describe_schema`, `answer_business_question` and `compare_designs` read the same sales data through `forTenant`, so they are also tenant-scoped.

## Roles and grants

| Role | Used by | Key properties |
| --- | --- | --- |
| Owner (e.g. `neondb_owner`) | Migrations, seed, tests setup | Runs schema migrations. On the test branch it has `rolbypassrls = true` (Neon's owner role), which is why the dynamic query check needs it and why `FORCE ROW LEVEL SECURITY` plus explicit tenant context in owner scripts matters. |
| `stockroom_app` | Worker through Hyperdrive, local dev, test connector | Created only in `005_connector_role.sql`: `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`, no password until `scripts/connector-credentials.mjs` sets one. |

Grants to `stockroom_app` (least privilege):

- `USAGE` on `sales` and `staging`, but no `CREATE` on either schema.
- `SELECT` on every table in `sales` and on `staging.flat_sales` (the flat table is used by `compare_designs`), and nothing on other staging tables or `public.schema_migrations`.
- `INSERT` only on `sales.orders` and `sales.order_items`.
- No `UPDATE`, `DELETE` or `TRUNCATE` anywhere.
- `TRUNCATE` is also revoked from the current owner role on every business table, because RLS does not protect `TRUNCATE`.

`scripts/connector-credentials.mjs` builds the connector URL from the owner URL on the same branch, replaces the user and a random hex password, removes `-pooler` from the host (Hyperdrive pools connections itself), updates `.dev.vars` in place, and prints only `updated` or `unchanged`. It never prints a connection string or password. `scripts/test-rls.mjs` checks the role's catalog flags and its effective schema/table privileges, and tries real refused statements (DDL, `TRUNCATE`, `UPDATE`, `DELETE`, unauthorized `INSERT`, reading `schema_migrations`) to confirm PostgreSQL answers `42501`.

## Row-level security and forTenant

- Migration `006` finds every base table in `sales`/`staging` that has an `org_id` column, then runs `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, drops any old `tenant_isolation` policy, and creates one policy `FOR ALL` (no `TO` clause, so it applies to all roles including the owner) with both `USING` and `WITH CHECK`:
  `org_id = NULLIF(current_setting('app.tenant_id', true), '')`
- `current_setting('app.tenant_id', true)` returns `NULL` when unset; `NULLIF(..., '')` also turns the empty string (which can remain after a transaction-local setting resets) into `NULL`. `org_id = NULL` is never true, so a transaction with no company set sees and writes zero rows (fails closed).
- `forTenant` sets the company with `set_config('app.tenant_id', $1, true)` as a parameter inside the transaction. The `true` makes it transaction-local, so a pooled connection never carries one company's setting to the next request. Any error rolls back.
- `runInTenant` is used by owner-side scripts (seed and test setup) through `setTenant` in `scripts/lib/sales-seed.mjs` and by the test RLS matrix; owner scripts therefore work with `FORCE` RLS even though the owner normally bypasses RLS.
- `validateOrgId` accepts only 1–64 characters of `[A-Za-z0-9_-]` before any query runs.
- Hyperdrive query caching must be **off** for this database (`wrangler hyperdrive create ... --caching-disabled`; the reminder is in `wrangler.jsonc`). A cache keyed only by SQL text does not know about `app.tenant_id`, so a cached result from one company's transaction could be returned inside another company's transaction. For that reason the Worker's Hyperdrive config in the learner's account must be created with caching disabled; `scripts/test-http-run.mjs` also does not use remote Hyperdrive.

## Gaps from lesson 19.10 and how they are closed

| Gap | How this step closes it | Check |
| --- | --- | --- |
| "Not found" reveals another company's row | `create_order` uses one identical `ORDER_NOT_FOUND_MESSAGE` for missing or foreign customer/product | `test-db.mjs` compares the two messages; `test-rls.mjs` tries company B's customer/product from company A |
| Connector can reach a `SECURITY DEFINER` function | No such function is created in `sales`/`staging`; the RLS test refuses if any executable `SECURITY DEFINER` function is reachable | `test-rls.mjs` catalog check as `stockroom_app` privileges |
| View or materialized view bypasses RLS | No views/materialized views exist in `sales`/`staging`; any future view must use `security_invoker` | `test-rls.mjs` catalog check for `relkind IN ('v','m')` |
| `TRUNCATE` ignores RLS | `005` revokes `TRUNCATE` from `stockroom_app` and the owner on every business table | `test-rls.mjs` privilege checks + a real refused `TRUNCATE` |
| Rows or secrets in logs/errors | Tools return fixed recoverable messages; logs contain only the tool name and `error.message`; no connection strings, parameters or row data are logged or returned in errors | Source guards forbid `DATABASE_URL`/`CONNECTOR_DATABASE_URL`/`TEST_` in `src/`; code review of `src/index.ts`/`src/db.ts` |
| Hyperdrive cache ignores tenant | Config must be created with caching disabled; documented in `wrangler.jsonc` | Manual config check when the Hyperdrive is created |
| A query with no `org_id` filter | Every SQL statement has an explicit `org_id` filter; RLS hides other tenants anyway, so the static and dynamic query checks catch a missing filter | `staticQueryCheck` + `dynamicQueryCheck` in `scripts/test-rls.mjs` |

## Which check catches which planted bug

`scripts/test-rls.mjs` runs the data matrix as company A while company B's rows are in the same database (B has distinctive customer/product names and all B orders and flat rows moved forward one year, so any leak changes labels, dates and totals). It then plants each bug, proves the right check catches it, and restores the healthy state in `finally`:

| Planted bug | Data matrix (tables + tools) | Query check | Result in this run |
| --- | --- | --- | --- |
| **Bug 1:** policy `WITH CHECK (true)` on `sales.orders` (allows a foreign-company write from inside A's transaction) | **Caught** by the matrix's foreign-write probe: the INSERT succeeds instead of being refused with `42501`, so the matrix reports `foreign write: wrote an order for another company`. The test asserts the matrix reports it. | Not needed | Passed: matrix caught it; policy restored and a healthy foreign write is refused again. |
| **Bug 2:** a tool query run outside `forTenant` (no transaction, no `app.tenant_id`) | **Caught** by the tool matrix: with no tenant set, RLS returns zero rows (fails closed), so `list_orders`/summaries return no A data and the matrix reports failures, including `list_orders`. The test asserts failures include `list_orders`. | Not needed | Passed. |
| **Bug 3:** `list_orders` SQL has no `org_id` filter (`WHERE ($1::text IS NOT NULL)`), while RLS is still active | **Not caught.** Under the connector role RLS still hides company B, so the matrix passes on the buggy query (the test asserts zero matrix failures). This is the point of the lesson: the matrix alone cannot prove the application query is scoped. | **Caught** by two checks: the **static** check sees the missing `org_id` condition in the buggy SQL; the **dynamic** check runs the buggy query as the owner (which bypasses RLS on the test branch: `neondb_owner`, `rolbypassrls=true`) and compares its unscoped result with the connector's tenant-scoped result, which differs. | Passed. If the owner did not have `BYPASSRLS`, the dynamic check would be skipped and reported, while the static check would still fail. |

On the real (unbugged) queries, `staticQueryCheck()` reports 29 statements checked with 0 failures, and the dynamic check passes as well.

## Choices and what is still manual

- **Step-06 branch and Hyperdrive were not created.** This environment had no `neonctl`/Neon credentials, so the step-06 Neon branch, the owner/connector secrets for it, the Hyperdrive config and deployment were left for the learner to do in the Neon and Cloudflare dashboards/CLI. `wrangler.jsonc` contains `REPLACE_WITH_D1_ID` and `REPLACE_WITH_HYPERDRIVE_ID`, and `.dev.vars` leaves `DATABASE_URL`/`CONNECTOR_DATABASE_URL` empty until those exist. Nothing in this run claims that the production branch, migrations there, deployment or client screenshots happened.
- **Test branch used for verification.** All database tests and the HTTP end-to-end test ran against the test branch (reset+rebuilt with migrations, then its connector credentials). `npm test` resets only `TEST_DATABASE_URL`; the shared guard in `scripts/lib/db.mjs` refuses if test and step-06 URLs point at the same database, or if the test connector URL is not from the same branch/role.
- **No temporary `DATABASE_URL` secret on the Worker.** The Worker gets its connection only from the Hyperdrive binding and never reads `DATABASE_URL`.
- **`forTenant` uses a short-lived `Client` per tool call** with connection/query/statement timeouts (8 seconds) and closes it in `finally`; Hyperdrive does the real pooling in production. Local dev and HTTP tests use `WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` set to the test connector URL by `scripts/dev.mjs`/`scripts/test-http-run.mjs`, never written into `wrangler.jsonc` or printed.
- **`wrangler types` generated `worker-configuration.d.ts`** from `wrangler.jsonc`. It reflects placeholder bindings until the learner fills in real D1/Hyperdrive ids and reruns `npm run typecheck`.
- **`stockroom_app` role is cluster-level.** `--reset` drops the `sales`/`staging` schemas and migration history but leaves the role and its password, so after a reset the existing test connector URL keeps working. Creating the role on a new Neon project/branch requires running migration `005` there (as owner), then `npm run db:connector` once.
- **`wrangler.jsonc` placeholder ids:** `wrangler dev`/`--dry-run` accepted the local placeholders, but a real deploy needs the real D1 database id (from `wrangler d1 create learn-mcp-step-06-auth`) and the real Hyperdrive id (from `wrangler hyperdrive create ... --caching-disabled`).

## Security review

- Secrets: no connection string, password or token is hard-coded, logged or printed. The tests and scripts only print labels, counts and pass/fail lines; connection helpers and child-process output mask `postgres://` values. `.dev.vars` is git-ignored and `.dev.vars.example` contains only empty variables and comments.
- SQL injection: every tool value and the tenant id are passed as `$n` parameters; `ILIKE` patterns escape `\`, `%` and `_`; identifiers are fixed constants (and migration 006 uses `format('%I.%I', ...)` with catalog names).
- Access control: all queries run through `forTenant` and authenticated identity from the verified token; no tool accepts `orgId`/`userId`; connector role has no `BYPASSRLS`, no schema `CREATE`, no `UPDATE`/`DELETE`/`TRUNCATE`, and only the two insert tables it needs; `FORCE RLS` applies to the owner too.
- Data exposure: tool responses are bounded (`limit` max 50 orders/summary rows, small shaped fields), `get_sales_summary` returns aggregate totals, and error messages returned to clients are fixed text. Logs omit row data and parameter values.
- Writes: `create_order` validates all inputs before opening writes, runs inside one transaction, copies current prices server-side (never trusts client prices), detects duplicate product lines, refuses future/invalid dates, and rolls back the header if line insertion fails (tested with a simulated failure).
- Query scoping: every exported SQL statement is covered by the static query check for an `org_id` filter, and the dynamic check compares owner vs tenant-scoped connector results on the test branch.

## How to run and test

From `step-06-neon-production/`:

```powershell
npm install
npm run typecheck
# Once per test branch, after its schema exists:
npm run db:reset:test      # drop/rebuild test branch from migrations 001-006
npm run db:connector:test  # set stockroom_app password and TEST_CONNECTOR_DATABASE_URL (.dev.vars)
npm test                   # guards + CIMD + test-db (16) + test-rls (12)
npm run test:http          # local wrangler dev through Hyperdrive local connection string + authenticated /mcp tests
npm run dev                # local Worker on port 8788 (uses local Hyperdrive connection string)
```

`npm test` requires `TEST_DATABASE_URL` and `TEST_CONNECTOR_DATABASE_URL` in `.dev.vars` (or the environment), both from the test branch and separate from the step-06 branch URLs. `npm run db:migrate:test` (no reset) should print `Database is up to date.` once migrations 001–006 are applied. For the production branch, create the Neon branch "step-06", run migrations there as owner (`npm run db:migrate`), set its connector credential (`npm run db:connector`), create the Hyperdrive config with `--caching-disabled`, replace the placeholders in `wrangler.jsonc`, create/apply the remote D1 migrations, then deploy (`npm run deploy`) and set `BETTER_AUTH_SECRET` as the Worker secret.

### Prompts to try after deploying

- "List the newest 20 orders for my company." then "Show the next page." (tests `list_orders` and cursor paging)
- "Summarize my sales by month for 2026." / "Which products earned the most revenue?" (tests `get_sales_summary`)
- "Create an order for amina.khan@example.com today with 2 Staplers and 1 Tape." then "List that customer's orders." (tests `create_order` and the write tool in Claude/ChatGPT)
- To confirm requests go through Hyperdrive after deploy, watch `wrangler tail learn-mcp-step-06 --format pretty` and open the Hyperdrive config in the Cloudflare dashboard (metrics show queries routed through the config); the local tests confirm the binding works locally.


## Reflection

### 1. What I learned

Row-level security is a second lock, not the first one. Even if a query missed the `org_id` filter, the database still blocked other companies' data. But because RLS hid the mistake, the normal test matrix also passed. So I learned why we need static and dynamic checks to catch missing filters. I also learned why the Worker uses a limited `stockroom_app` role and why Hyperdrive caching must be off.

### 2. What was hard and how I fixed it

After deployment, ChatGPT showed that my company had no orders. The server was working fine; my new company simply had no data, and RLS correctly showed nothing. I fixed this by finding my company's ID in the D1 `organization` table and running the seed script for that ID. I also added the Neon connection strings and Hyperdrive ID manually because the coding agent had no Neon access.

### 3. What I want to learn next

In Step 7, I want to learn how the system finds the tenant from the token for each request, and how the tenant router sends most companies to the shared database while sending one enterprise company to its own Neon database. I also want to understand why the model should never receive `org_id` as a tool input.
