-- 005: the least-privilege connector role the Worker connects as.
--
-- The role is created here, in SQL, on purpose: a role created in the Neon
-- console or API joins neon_superuser and gets BYPASSRLS, which would skip
-- every row-level security policy. This role has LOGIN, cannot bypass RLS,
-- cannot create databases or roles, and has no password yet; the
-- connector-credentials script sets one later, so the role cannot sign in
-- until that runs.
--
-- Grants are least privilege:
--   * USAGE on sales and staging;
--   * SELECT on every sales table and on staging.flat_sales;
--   * INSERT only on sales.orders and sales.order_items (create_order writes
--     only those two tables);
--   * no UPDATE, DELETE or TRUNCATE anywhere;
--   * nothing on public.schema_migrations or the other staging tables;
--   * no CREATE on any schema.
--
-- Row-level security does not apply to TRUNCATE, so TRUNCATE is revoked from
-- the connector role and from the current owner role on every business table.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      LOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA sales, staging FROM stockroom_app;
REVOKE ALL ON ALL TABLES IN SCHEMA sales, staging FROM stockroom_app;

GRANT USAGE ON SCHEMA sales, staging TO stockroom_app;
GRANT SELECT ON ALL TABLES IN SCHEMA sales TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
GRANT INSERT ON sales.orders, sales.order_items TO stockroom_app;

REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales FROM stockroom_app;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM stockroom_app;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales FROM CURRENT_USER;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM CURRENT_USER;
