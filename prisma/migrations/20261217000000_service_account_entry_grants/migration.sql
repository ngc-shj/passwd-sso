BEGIN;

-- service-account-entry-grants (docs/archive/review/service-account-entry-grants-plan.md C1).
-- A service account (SA) holds one ECDH P-256 public key; a team admin wraps a
-- team entry's ItemKey to it, and the grant row stores the wrap. A grant is
-- serviceable only while the entry's ItemKey and the SA's key are the ones the
-- wrap was made for. That is enforced here, not by the writers:
--
--  * sa_entry_grant_guard (BEFORE INSERT OR UPDATE) judges every INSERT and
--    every UPDATE that is not a pure invalidation. Arms, in order: entry_team,
--    team_tenant, item_key_version, item_key_id, sa_team, sa_active,
--    sa_fingerprint. Its reads take the entry FOR UPDATE and the SA FOR SHARE
--    (lock order entry, SA, grant): a plain UPDATE of either takes FOR NO KEY
--    UPDATE, so a rekey or a key re-registration either commits first (the
--    write is judged against it) or waits for the grant write and then
--    invalidates the committed row.
--  * An AFTER UPDATE trigger on team_password_entries.item_key_id and one on
--    service_accounts.ecdh_public_key_fingerprint mark the affected grants
--    invalidated. Only a refresh (an UPDATE the guard judges in full, because
--    it moves invalidated_at back to NULL) revives one, so a later write that
--    restores the old ItemKey or key does not.
--
-- All three routines are SECURITY INVOKER with a pinned search_path and
-- schema-qualified names, and follow team_key_recipient_guard's bypass
-- pattern (20261119000000): the caller's app.bypass_* settings are saved, set
-- to exactly the tables touched, and restored. The guard only reads; the two
-- invalidation triggers are the first routines that write under bypass, and
-- they match only by NEW.id, so no caller-supplied tenant value is involved and
-- a writer whose tenant context hides the grants still invalidates them.
-- Messages carry the written row's own ids and a fixed arm token only.

-- ---------------------------------------------------------------------------
-- Enum values and columns
-- ---------------------------------------------------------------------------

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SERVICE_ACCOUNT_KEY_REGISTER';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SERVICE_ACCOUNT_KEY_CLEAR';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SA_ENTRY_GRANT_CREATE';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SA_ENTRY_GRANT_REFRESH';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SA_ENTRY_GRANT_REVOKE';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SA_ENTRY_GRANT_ACCESS';
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'SA_ENTRY_GRANT_ACCESS_REFUSED';

CREATE TYPE "SaGrantInvalidReason" AS ENUM ('ITEM_KEY_CHANGED', 'SA_KEY_CHANGED');

ALTER TABLE "service_accounts" ADD COLUMN "ecdh_public_key" TEXT;
ALTER TABLE "service_accounts" ADD COLUMN "ecdh_public_key_fingerprint" VARCHAR(64);
ALTER TABLE "service_accounts" ADD COLUMN "ecdh_public_key_registered_at" TIMESTAMPTZ(3);
ALTER TABLE "service_accounts" ADD CONSTRAINT "service_accounts_ecdh_key_columns_together"
  CHECK (("ecdh_public_key" IS NULL) = ("ecdh_public_key_fingerprint" IS NULL));
ALTER TABLE "service_accounts" ADD CONSTRAINT "service_accounts_ecdh_public_key_fingerprint_check"
  CHECK ("ecdh_public_key_fingerprint" IS NULL OR "ecdh_public_key_fingerprint" ~ '^[0-9a-f]{64}$');

-- ---------------------------------------------------------------------------
-- The grant table
-- ---------------------------------------------------------------------------

CREATE TABLE "service_account_entry_grants" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "team_id" UUID NOT NULL,
    "service_account_id" UUID NOT NULL,
    "entry_id" UUID NOT NULL,
    "item_key_id" UUID NOT NULL,
    "recipient_key_fingerprint" VARCHAR(64) NOT NULL,
    "ephemeral_public_key" TEXT NOT NULL,
    "hkdf_salt" VARCHAR(64) NOT NULL,
    "encrypted_item_key" TEXT NOT NULL,
    "item_key_iv" VARCHAR(24) NOT NULL,
    "item_key_auth_tag" VARCHAR(32) NOT NULL,
    "wrap_version" INTEGER NOT NULL,
    "invalidated_at" TIMESTAMPTZ(3),
    "invalidated_reason" "SaGrantInvalidReason",
    "created_by_id" UUID NOT NULL,
    "refreshed_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "refreshed_at" TIMESTAMPTZ(3),

    CONSTRAINT "service_account_entry_grants_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "service_account_entry_grants_invalidation_together"
      CHECK (("invalidated_at" IS NULL) = ("invalidated_reason" IS NULL)),
    CONSTRAINT "service_account_entry_grants_recipient_key_fingerprint_check"
      CHECK ("recipient_key_fingerprint" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "service_account_entry_grants_service_account_id_entry_id_key" ON "service_account_entry_grants"("service_account_id", "entry_id");
CREATE INDEX "service_account_entry_grants_entry_id_idx" ON "service_account_entry_grants"("entry_id");
CREATE INDEX "service_account_entry_grants_team_id_idx" ON "service_account_entry_grants"("team_id");

ALTER TABLE "service_account_entry_grants" ADD CONSTRAINT "service_account_entry_grants_service_account_id_tenant_id_fkey" FOREIGN KEY ("service_account_id", "tenant_id") REFERENCES "service_accounts"("id", "tenant_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_account_entry_grants" ADD CONSTRAINT "service_account_entry_grants_entry_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "team_password_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_account_entry_grants" ADD CONSTRAINT "service_account_entry_grants_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_account_entry_grants" ADD CONSTRAINT "service_account_entry_grants_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "service_account_entry_grants" ADD CONSTRAINT "service_account_entry_grants_refreshed_by_id_fkey" FOREIGN KEY ("refreshed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Tenant-RLS isolation in the form 20261019000000 requires of every policy:
-- the bypass branch names its own table, the tenant cast sits in a sub-SELECT.
ALTER TABLE "service_account_entry_grants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "service_account_entry_grants" FORCE ROW LEVEL SECURITY;
CREATE POLICY service_account_entry_grants_tenant_isolation ON "service_account_entry_grants"
  USING ((SELECT public.rls_bypass_admits('service_account_entry_grants')) OR "tenant_id" = (SELECT (current_setting('app.tenant_id', true))::uuid))
  WITH CHECK ((SELECT public.rls_bypass_admits('service_account_entry_grants')) OR "tenant_id" = (SELECT (current_setting('app.tenant_id', true))::uuid));

-- Only the application role reads or writes grants; no worker role gets access.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'passwd_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE service_account_entry_grants TO passwd_app;
    REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE service_account_entry_grants FROM passwd_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- I3: the grant guard
-- ---------------------------------------------------------------------------

-- Judged: every INSERT, and every UPDATE except a pure invalidation (no column
-- other than invalidated_at, invalidated_reason and updated_at changed, and
-- invalidated_at does not move from non-NULL to NULL). The comparison is over
-- the whole row, so a column added later is judged until this function says
-- otherwise. Not judged: DELETE.
CREATE OR REPLACE FUNCTION public.sa_entry_grant_guard() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_rls text := current_setting('app.bypass_rls', true);
  v_prev_tables text := current_setting('app.bypass_tables', true);
  v_prev_purpose text := current_setting('app.bypass_purpose', true);
  v_entry_team uuid;
  v_entry_key_version integer;
  v_entry_key_id uuid;
  v_entry_found boolean;
  v_team_tenant uuid;
  v_team_found boolean;
  v_sa_team uuid;
  v_sa_active boolean;
  v_sa_fingerprint text;
  v_sa_found boolean;
  v_refusal text;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - 'invalidated_at' - 'invalidated_reason' - 'updated_at')
         IS NOT DISTINCT FROM (to_jsonb(OLD) - 'invalidated_at' - 'invalidated_reason' - 'updated_at')
     AND NOT (OLD.invalidated_at IS NOT NULL AND NEW.invalidated_at IS NULL) THEN
    RETURN NEW;
  END IF;

  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'team_password_entries,service_accounts,teams', true);
  PERFORM set_config('app.bypass_purpose', 'sa_entry_grant_guard', true);

  SELECT e.team_id, e.item_key_version, e.item_key_id, true
    INTO v_entry_team, v_entry_key_version, v_entry_key_id, v_entry_found
    FROM public.team_password_entries e WHERE e.id = NEW.entry_id
    FOR UPDATE;
  SELECT t.tenant_id, true INTO v_team_tenant, v_team_found
    FROM public.teams t WHERE t.id = NEW.team_id;
  SELECT s.team_id, s.is_active, s.ecdh_public_key_fingerprint, true
    INTO v_sa_team, v_sa_active, v_sa_fingerprint, v_sa_found
    FROM public.service_accounts s WHERE s.id = NEW.service_account_id AND s.tenant_id = NEW.tenant_id
    FOR SHARE;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);

  IF v_entry_found IS NOT TRUE OR v_entry_team IS DISTINCT FROM NEW.team_id THEN
    v_refusal := 'entry_team';
  ELSIF v_team_found IS NOT TRUE OR v_team_tenant IS DISTINCT FROM NEW.tenant_id THEN
    v_refusal := 'team_tenant';
  ELSIF v_entry_key_version IS NULL OR v_entry_key_version < 1 THEN
    v_refusal := 'item_key_version';
  ELSIF v_entry_key_id IS NULL OR v_entry_key_id <> NEW.item_key_id THEN
    v_refusal := 'item_key_id';
  ELSIF v_sa_found IS NOT TRUE OR v_sa_team IS DISTINCT FROM NEW.team_id THEN
    v_refusal := 'sa_team';
  ELSIF v_sa_active IS NOT TRUE THEN
    v_refusal := 'sa_active';
  ELSIF v_sa_fingerprint IS NULL OR v_sa_fingerprint <> NEW.recipient_key_fingerprint THEN
    v_refusal := 'sa_fingerprint';
  END IF;

  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION 'SA_ENTRY_GRANT_GUARD:%: % (entry %, service account %)', v_refusal, TG_TABLE_NAME, NEW.entry_id, NEW.service_account_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_entry_grant_guard() FROM PUBLIC;

CREATE TRIGGER trg_service_account_entry_grants_guard
  BEFORE INSERT OR UPDATE ON "service_account_entry_grants"
  FOR EACH ROW EXECUTE FUNCTION public.sa_entry_grant_guard();

-- ---------------------------------------------------------------------------
-- I4: invalidation
-- ---------------------------------------------------------------------------

-- The entry's ItemKey identity changed (create, legacy upgrade, rekey, history
-- restore, import). A same-value write does not fire (WHEN). Grants already
-- invalidated keep their reason: SA_KEY_CHANGED dominates ITEM_KEY_CHANGED.
CREATE OR REPLACE FUNCTION public.sa_grants_invalidate_item_key() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_rls text := current_setting('app.bypass_rls', true);
  v_prev_tables text := current_setting('app.bypass_tables', true);
  v_prev_purpose text := current_setting('app.bypass_purpose', true);
BEGIN
  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_account_entry_grants', true);
  PERFORM set_config('app.bypass_purpose', 'sa_grants_invalidate_item_key', true);

  UPDATE public.service_account_entry_grants g
     SET invalidated_at = now(), invalidated_reason = 'ITEM_KEY_CHANGED', updated_at = now()
   WHERE g.entry_id = NEW.id
     AND g.item_key_id IS DISTINCT FROM NEW.item_key_id
     AND g.invalidated_at IS NULL;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_grants_invalidate_item_key() FROM PUBLIC;

CREATE TRIGGER trg_team_password_entries_sa_grants_invalidate
  AFTER UPDATE OF item_key_id ON "team_password_entries"
  FOR EACH ROW WHEN (OLD.item_key_id IS DISTINCT FROM NEW.item_key_id)
  EXECUTE FUNCTION public.sa_grants_invalidate_item_key();

-- The SA's key changed or was cleared. Every grant of the SA becomes
-- SA_KEY_CHANGED, overwriting an earlier ITEM_KEY_CHANGED (a grant that needs a
-- new recipient key must never be picked up by a bulk refresh), and invalidated_at
-- is kept when already set.
CREATE OR REPLACE FUNCTION public.sa_grants_invalidate_sa_key() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_rls text := current_setting('app.bypass_rls', true);
  v_prev_tables text := current_setting('app.bypass_tables', true);
  v_prev_purpose text := current_setting('app.bypass_purpose', true);
BEGIN
  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_account_entry_grants', true);
  PERFORM set_config('app.bypass_purpose', 'sa_grants_invalidate_sa_key', true);

  UPDATE public.service_account_entry_grants g
     SET invalidated_at = COALESCE(g.invalidated_at, now()), invalidated_reason = 'SA_KEY_CHANGED', updated_at = now()
   WHERE g.service_account_id = NEW.id
     AND (g.invalidated_at IS NULL OR g.invalidated_reason IS DISTINCT FROM 'SA_KEY_CHANGED');

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_grants_invalidate_sa_key() FROM PUBLIC;

CREATE TRIGGER trg_service_accounts_sa_grants_invalidate
  AFTER UPDATE OF ecdh_public_key_fingerprint ON "service_accounts"
  FOR EACH ROW WHEN (OLD.ecdh_public_key_fingerprint IS DISTINCT FROM NEW.ecdh_public_key_fingerprint)
  EXECUTE FUNCTION public.sa_grants_invalidate_sa_key();

-- ---------------------------------------------------------------------------
-- N5: data repair
-- ---------------------------------------------------------------------------

-- service_accounts.team_id was written without checking the team's tenant, so a
-- row may name a team of another tenant. Such an SA is not eligible for any
-- grant (sa_team judges the team, team_tenant the tenant) and the team's admins
-- would list it as theirs; the binding is cleared. Same-tenant and unbound rows
-- are untouched.
--
-- Both tables are under FORCE RLS and the RDS migrate role is NOSUPERUSER
-- NOBYPASSRLS, so the block grants itself exactly these tables,
-- transaction-locally, and restores the previous settings. The repaired ids are
-- named in the NOTICE (`prisma migrate deploy` does not print it; it reaches
-- the server log at log_min_messages = notice or lower, or a psql run).
-- BEGIN BACKFILL sa-team-tenant-repair
DO $$
DECLARE
  v_prev_rls text := current_setting('app.bypass_rls', true);
  v_prev_tables text := current_setting('app.bypass_tables', true);
  v_prev_purpose text := current_setting('app.bypass_purpose', true);
  v_prev_tenant text := current_setting('app.tenant_id', true);
  v_ids uuid[];
BEGIN
  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_accounts,teams', true);
  PERFORM set_config('app.bypass_purpose', 'system_maintenance', true);
  PERFORM set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true);

  WITH repaired AS (
    UPDATE service_accounts sa
       SET team_id = NULL, updated_at = now()
      FROM teams t
     WHERE t.id = sa.team_id AND t.tenant_id <> sa.tenant_id
    RETURNING sa.id
  )
  SELECT COALESCE(array_agg(id ORDER BY id), ARRAY[]::uuid[]) INTO v_ids FROM repaired;

  RAISE NOTICE 'sa-team-tenant-repair: service_accounts=% ids=%', cardinality(v_ids), v_ids;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  PERFORM set_config('app.tenant_id', COALESCE(v_prev_tenant, ''), true);
END $$;
-- END BACKFILL sa-team-tenant-repair

COMMIT;
