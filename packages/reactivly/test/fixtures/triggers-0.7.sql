-- What notifyTriggerSql() of @reactivly/core 0.7.0 returned, for test/pg-by.test.ts.
CREATE OR REPLACE FUNCTION "legacy_changes_notify"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('legacy_changes', TG_OP);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "legacy_changes_trigger" ON "legacy";
CREATE TRIGGER "legacy_changes_trigger"
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "legacy"
FOR EACH STATEMENT EXECUTE FUNCTION "legacy_changes_notify"();
CREATE OR REPLACE FUNCTION "legacy_changes:owner_id:notify"() RETURNS trigger AS $reactivly$
DECLARE prefix text := 'legacy_changes:owner_id=';
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= 63 THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (SELECT r."owner_id"::text AS value FROM reactivly_new AS r GROUP BY 1) AS changed WHERE value IS NOT NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= 63 THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (SELECT r."owner_id"::text AS value FROM reactivly_old AS r UNION SELECT r."owner_id"::text AS value FROM reactivly_new AS r) AS changed WHERE value IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= 63 THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (SELECT r."owner_id"::text AS value FROM reactivly_old AS r GROUP BY 1) AS changed WHERE value IS NOT NULL;
  ELSE
    PERFORM pg_catalog.pg_notify('legacy_changes:owner_id', '');
  END IF;
  RETURN NULL;
END;
$reactivly$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "legacy_changes:owner_id:insert" ON "legacy";
CREATE TRIGGER "legacy_changes:owner_id:insert" AFTER INSERT ON "legacy"
REFERENCING NEW TABLE AS reactivly_new FOR EACH STATEMENT EXECUTE FUNCTION "legacy_changes:owner_id:notify"();
DROP TRIGGER IF EXISTS "legacy_changes:owner_id:update" ON "legacy";
CREATE TRIGGER "legacy_changes:owner_id:update" AFTER UPDATE ON "legacy"
REFERENCING OLD TABLE AS reactivly_old NEW TABLE AS reactivly_new FOR EACH STATEMENT EXECUTE FUNCTION "legacy_changes:owner_id:notify"();
DROP TRIGGER IF EXISTS "legacy_changes:owner_id:delete" ON "legacy";
CREATE TRIGGER "legacy_changes:owner_id:delete" AFTER DELETE ON "legacy"
REFERENCING OLD TABLE AS reactivly_old FOR EACH STATEMENT EXECUTE FUNCTION "legacy_changes:owner_id:notify"();
DROP TRIGGER IF EXISTS "legacy_changes:owner_id:truncate" ON "legacy";
CREATE TRIGGER "legacy_changes:owner_id:truncate" AFTER TRUNCATE ON "legacy"
FOR EACH STATEMENT EXECUTE FUNCTION "legacy_changes:owner_id:notify"();
CREATE OR REPLACE FUNCTION "reactivly:507cfb0e72731ce0fd2efde219727e4c"() RETURNS trigger AS $reactivly$
DECLARE prefix text := 'legacy_changes:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc=';
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= 63 THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (SELECT r."cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"::text AS value FROM reactivly_new AS r GROUP BY 1) AS changed WHERE value IS NOT NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= 63 THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (SELECT r."cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"::text AS value FROM reactivly_old AS r UNION SELECT r."cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"::text AS value FROM reactivly_new AS r) AS changed WHERE value IS NOT NULL;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM pg_catalog.pg_notify(
      CASE WHEN octet_length(convert_to(prefix || value, 'UTF8')) <= 63 THEN prefix || value
        ELSE 'reactivly:' || md5(convert_to(prefix || value, 'UTF8')) END, '')
      FROM (SELECT r."cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"::text AS value FROM reactivly_old AS r GROUP BY 1) AS changed WHERE value IS NOT NULL;
  ELSE
    PERFORM pg_catalog.pg_notify('reactivly:197fa579809440c109d165566c509d3a', '');
  END IF;
  RETURN NULL;
END;
$reactivly$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "reactivly:1378548b9f5ca702be905235aa8e7a9b" ON "legacy";
CREATE TRIGGER "reactivly:1378548b9f5ca702be905235aa8e7a9b" AFTER INSERT ON "legacy"
REFERENCING NEW TABLE AS reactivly_new FOR EACH STATEMENT EXECUTE FUNCTION "reactivly:507cfb0e72731ce0fd2efde219727e4c"();
DROP TRIGGER IF EXISTS "reactivly:d4d54a2812c37b8379d38d8293ae4484" ON "legacy";
CREATE TRIGGER "reactivly:d4d54a2812c37b8379d38d8293ae4484" AFTER UPDATE ON "legacy"
REFERENCING OLD TABLE AS reactivly_old NEW TABLE AS reactivly_new FOR EACH STATEMENT EXECUTE FUNCTION "reactivly:507cfb0e72731ce0fd2efde219727e4c"();
DROP TRIGGER IF EXISTS "reactivly:fb541f54bfce411e6372bde97673e97a" ON "legacy";
CREATE TRIGGER "reactivly:fb541f54bfce411e6372bde97673e97a" AFTER DELETE ON "legacy"
REFERENCING OLD TABLE AS reactivly_old FOR EACH STATEMENT EXECUTE FUNCTION "reactivly:507cfb0e72731ce0fd2efde219727e4c"();
DROP TRIGGER IF EXISTS "reactivly:09502d29a855ba2b6bfc7c11f0612d4d" ON "legacy";
CREATE TRIGGER "reactivly:09502d29a855ba2b6bfc7c11f0612d4d" AFTER TRUNCATE ON "legacy"
FOR EACH STATEMENT EXECUTE FUNCTION "reactivly:507cfb0e72731ce0fd2efde219727e4c"();
