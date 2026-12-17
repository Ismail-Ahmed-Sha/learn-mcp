-- 006: forced row-level security on every business table with an org_id.
--
-- The tables are found in the catalog, not hard-coded, so a table added later
-- with an org_id column is covered by the same migration. Each table gets:
--   * ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY, so the policies
--     apply to the table owner too;
--   * one policy for ALL roles (TO is not set, so it applies to PUBLIC) with
--     both USING and WITH CHECK:
--       org_id = NULLIF(current_setting('app.tenant_id', true), '')
--
-- current_setting(..., true) returns NULL when app.tenant_id was never set,
-- and after a transaction-local set_config the value is reset (sometimes back
-- to an empty string). NULLIF turns '' into NULL too, and org_id = NULL is
-- never true, so a query with no company set sees and writes no rows.
--
-- Lesson 19.10 gaps closed by this step:
--   * no SECURITY DEFINER function exists in these schemas;
--   * no view or materialized view is created for the connector to read (if
--     one is added later, it must be security_invoker);
--   * TRUNCATE is revoked from both the connector and the owner in 005;
--   * query caching stays off on the Hyperdrive config (wrangler.jsonc).

DO $$
DECLARE
  tbl record;
  policy_expression text := 'org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')';
BEGIN
  FOR tbl IN
    SELECT n.nspname AS schema_name, c.relname AS table_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a
      ON a.attrelid = c.oid
     AND a.attname = 'org_id'
     AND a.attnum > 0
     AND NOT a.attisdropped
    WHERE n.nspname IN ('sales', 'staging')
      AND c.relkind = 'r'
    ORDER BY n.nspname, c.relname
  LOOP
    EXECUTE format(
      'ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY',
      tbl.schema_name, tbl.table_name
    );
    EXECUTE format(
      'ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY',
      tbl.schema_name, tbl.table_name
    );
    EXECUTE format(
      'DROP POLICY IF EXISTS tenant_isolation ON %I.%I',
      tbl.schema_name, tbl.table_name
    );
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I FOR ALL USING (%s) WITH CHECK (%s)',
      tbl.schema_name, tbl.table_name, policy_expression, policy_expression
    );
  END LOOP;
END
$$;
