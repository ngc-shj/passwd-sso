BEGIN;

-- team-admin-service-accounts (docs/archive/review/team-admin-service-accounts-plan.md,
-- C1, C4, C5 "Deactivation source", C9).
--
--  * tenants.allow_team_service_account_management: the tenant policy that lets
--    a team OWNER/ADMIN manage their own team's service accounts (C1).
--  * service_account_tokens.issued_via / creator_unrecorded / revoked_reason
--    (C4). creator_unrecorded is backfilled once, for NULL-creator tokens minted
--    before 20261109162613 began recording creators; the guard trigger that
--    keeps it from being set afterwards is created after the backfill. A
--    BEFORE UPDATE trigger fills revoked_reason = MANUAL on a revocation that
--    names no reason (old pods during the rollout window). A second one-time
--    backfill revokes the TENANT tokens whose creator had already lost
--    SERVICE_ACCOUNT_MANAGE in the token's tenant (D6: no revival on re-promotion).
--  * service_accounts.deactivated_via (C5, D5) and the trigger that keeps it
--    NULL while active and allows only a stricter source while inactive.
--  * C9: a creator's tokens are revoked in the same transaction as the change
--    that ends the authority they were issued under — a team role loss, a
--    tenant role loss, or the SA's unbinding from its team (which includes a
--    team delete's SET NULL). The role triggers skip the users a departure
--    helper names in the transaction-local app.member_departure_users (the
--    helper revokes those itself, with per-token audit rows), and the team
--    trigger skips when the team row is gone (a team delete is the unbind
--    trigger's event). They are plain AFTER ROW triggers, never deferred: a
--    deferred trigger would run after the departure mark is restored.
--
-- The three C9 routines follow the 20261217000000 grant-invalidation bypass
-- pattern: SECURITY INVOKER, pinned search_path, the caller's app.bypass_*
-- settings saved, set to exactly service_account_tokens,service_accounts,teams
-- with a named purpose, and restored. Each filters by the changed row's own
-- tenant_id, so a writer whose tenant context hides the tokens (or names no
-- tenant) still revokes them, and no other tenant's rows are reached.

-- ---------------------------------------------------------------------------
-- Columns and enums
-- ---------------------------------------------------------------------------

ALTER TABLE "tenants" ADD COLUMN "allow_team_service_account_management" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "SaTokenIssuer" AS ENUM ('TENANT', 'TEAM');
CREATE TYPE "SaTokenRevokedReason" AS ENUM ('MANUAL', 'CREATOR_DEPARTED', 'CONTAINED', 'CREATOR_AUTHORITY_LOST', 'SA_UNBOUND');
CREATE TYPE "SaDeactivationSource" AS ENUM ('TENANT', 'TEAM', 'CONTAINMENT');

ALTER TABLE "service_account_tokens" ADD COLUMN "issued_via" "SaTokenIssuer" NOT NULL DEFAULT 'TENANT';
ALTER TABLE "service_account_tokens" ADD COLUMN "creator_unrecorded" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "service_account_tokens" ADD COLUMN "revoked_reason" "SaTokenRevokedReason";

ALTER TABLE "service_accounts" ADD COLUMN "deactivated_via" "SaDeactivationSource";

-- ---------------------------------------------------------------------------
-- Backfill: creator_unrecorded
-- ---------------------------------------------------------------------------

-- A token with no creator is legacy only when it was created before creators
-- began to be recorded: before 20261109162613 finished. A NULL creator after
-- that boundary is a deleted creator or an old pod's mint during that
-- migration's rollout window, and stays false (refused at validation).
-- The boundary is read before the bypass is granted (_prisma_migrations is not
-- under RLS); a missing row or a NULL finished_at aborts the migration rather
-- than guessing.
--
-- service_account_tokens is under FORCE RLS and the RDS migrate role is
-- NOSUPERUSER NOBYPASSRLS, so the block grants itself exactly that table,
-- transaction-locally, and restores the previous settings, as
-- 20261109162613's backfill does.
-- BEGIN BACKFILL sa-token-creator-unrecorded
DO $$
DECLARE
  v_prev_rls text := current_setting('app.bypass_rls', true);
  v_prev_tables text := current_setting('app.bypass_tables', true);
  v_prev_purpose text := current_setting('app.bypass_purpose', true);
  v_prev_tenant text := current_setting('app.tenant_id', true);
  v_boundary timestamptz;
  v_updated integer;
BEGIN
  SELECT m.finished_at INTO v_boundary
    FROM _prisma_migrations m
   WHERE m.migration_name = '20261109162613_service_account_token_creator'
     AND m.finished_at IS NOT NULL
     AND m.rolled_back_at IS NULL
   ORDER BY m.finished_at
   LIMIT 1;
  IF v_boundary IS NULL THEN
    RAISE EXCEPTION 'sa-token-creator-unrecorded backfill: no finished 20261109162613_service_account_token_creator row in _prisma_migrations';
  END IF;

  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_account_tokens', true);
  PERFORM set_config('app.bypass_purpose', 'system_maintenance', true);
  PERFORM set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true);

  UPDATE service_account_tokens t
     SET creator_unrecorded = true
   WHERE t.created_by_id IS NULL
     AND t.created_at < v_boundary
     AND t.creator_unrecorded = false;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RAISE NOTICE 'sa-token-creator-unrecorded backfill: % token(s) marked creator_unrecorded (boundary %)', v_updated, v_boundary;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  PERFORM set_config('app.tenant_id', COALESCE(v_prev_tenant, ''), true);
END
$$;
-- END BACKFILL sa-token-creator-unrecorded

-- ---------------------------------------------------------------------------
-- Token guard (created after the backfill, which it would refuse)
-- ---------------------------------------------------------------------------

-- Refuses: an INSERT with creator_unrecorded = true (arm insert_unrecorded), an
-- UPDATE from false to true (mark_unrecorded), any change to issued_via
-- (issued_via). Allows every other UPDATE, including revocation, the
-- last_used_at write on a legacy row, and true -> false.
CREATE OR REPLACE FUNCTION public.service_account_token_creator_unrecorded_guard() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.creator_unrecorded THEN
      RAISE EXCEPTION 'SA_TOKEN_CREATOR_GUARD:insert_unrecorded: % (token %)', TG_TABLE_NAME, NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.issued_via IS DISTINCT FROM OLD.issued_via THEN
    RAISE EXCEPTION 'SA_TOKEN_CREATOR_GUARD:issued_via: % (token %)', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.creator_unrecorded AND NOT OLD.creator_unrecorded THEN
    RAISE EXCEPTION 'SA_TOKEN_CREATOR_GUARD:mark_unrecorded: % (token %)', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.service_account_token_creator_unrecorded_guard() FROM PUBLIC;

CREATE TRIGGER service_account_token_creator_unrecorded_guard
  BEFORE INSERT OR UPDATE ON "service_account_tokens"
  FOR EACH ROW EXECUTE FUNCTION public.service_account_token_creator_unrecorded_guard();

-- ---------------------------------------------------------------------------
-- Revocation reason fill
-- ---------------------------------------------------------------------------

-- migrate runs before the services roll, so old pods keep revoking without a
-- reason for a while; refusing would break their token DELETE, departure and
-- containment. A revocation that names no reason is MANUAL. New code always
-- names one (check-sa-token-revoke-reason.mjs).
CREATE OR REPLACE FUNCTION public.service_account_token_revoked_reason_fill() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.revoked_reason := 'MANUAL';
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.service_account_token_revoked_reason_fill() FROM PUBLIC;

CREATE TRIGGER service_account_token_revoked_reason_fill
  BEFORE UPDATE ON "service_account_tokens"
  FOR EACH ROW
  WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL AND NEW.revoked_reason IS NULL)
  EXECUTE FUNCTION public.service_account_token_revoked_reason_fill();

-- ---------------------------------------------------------------------------
-- Deactivation source
-- ---------------------------------------------------------------------------

-- Old code never names the column, so the trigger normalizes where an old
-- writer's UPDATE must keep working and refuses only what no writer does:
--  * now active (inactive -> active, active -> active): cleared to NULL;
--  * active -> inactive: kept as written (NULL from an old pod counts as TENANT);
--  * inactive -> inactive: unchanged, or a move to a stricter source
--    (TEAM < TENANT < CONTAINMENT, NULL ranking as TENANT). A move to TEAM
--    (arm to_team), to NULL (to_null) or to a less strict source
--    (not_stricter) is refused, so an earlier deactivation cannot be laundered
--    into one the team surface may reactivate.
CREATE OR REPLACE FUNCTION public.service_account_deactivated_via_guard() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_old_rank integer;
  v_new_rank integer;
BEGIN
  IF NEW.is_active THEN
    NEW.deactivated_via := NULL;
    RETURN NEW;
  END IF;
  IF OLD.is_active THEN
    RETURN NEW;
  END IF;
  IF NEW.deactivated_via IS NOT DISTINCT FROM OLD.deactivated_via THEN
    RETURN NEW;
  END IF;
  IF NEW.deactivated_via IS NULL THEN
    RAISE EXCEPTION 'SA_DEACTIVATION_SOURCE_GUARD:to_null: % (service account %)', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.deactivated_via = 'TEAM' THEN
    RAISE EXCEPTION 'SA_DEACTIVATION_SOURCE_GUARD:to_team: % (service account %)', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  v_old_rank := CASE COALESCE(OLD.deactivated_via::text, 'TENANT')
                  WHEN 'TEAM' THEN 0 WHEN 'TENANT' THEN 1 WHEN 'CONTAINMENT' THEN 2 END;
  v_new_rank := CASE NEW.deactivated_via::text
                  WHEN 'TEAM' THEN 0 WHEN 'TENANT' THEN 1 WHEN 'CONTAINMENT' THEN 2 END;
  IF v_new_rank IS NULL OR v_old_rank IS NULL OR v_new_rank < v_old_rank THEN
    RAISE EXCEPTION 'SA_DEACTIVATION_SOURCE_GUARD:not_stricter: % (service account %)', TG_TABLE_NAME, NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.service_account_deactivated_via_guard() FROM PUBLIC;

CREATE TRIGGER service_account_deactivated_via_guard
  BEFORE UPDATE ON "service_accounts"
  FOR EACH ROW EXECUTE FUNCTION public.service_account_deactivated_via_guard();

-- ---------------------------------------------------------------------------
-- C9: role predicates (the SQL twin of the TS role -> permission maps)
-- ---------------------------------------------------------------------------

-- src/lib/auth/access/team-permissions.ts: TEAM_UPDATE is held by OWNER and
-- ADMIN. src/lib/auth/access/tenant-permissions.ts: SERVICE_ACCOUNT_MANAGE is
-- held by OWNER and ADMIN. Integration compares both functions with the TS
-- maps for every role.
CREATE OR REPLACE FUNCTION public.team_role_grants_team_update(p_role "TeamRole") RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(p_role::text IN ('OWNER', 'ADMIN'), false)
$$;

CREATE OR REPLACE FUNCTION public.tenant_role_grants_sa_manage(p_role "TenantRole") RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(p_role::text IN ('OWNER', 'ADMIN'), false)
$$;

REVOKE EXECUTE ON FUNCTION public.team_role_grants_team_update("TeamRole") FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.tenant_role_grants_sa_manage("TenantRole") FROM PUBLIC;

-- The trigger bodies call these as the invoker: the application role is the
-- one writer of team_members / tenant_members (FK cascades run as the table
-- owner). Roles created after this migration (bootstrap-rds-roles.mjs
-- ROUTINE_EXECUTE) grant it themselves.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'passwd_app') THEN
    GRANT EXECUTE ON FUNCTION public.team_role_grants_team_update("TeamRole") TO passwd_app;
    GRANT EXECUTE ON FUNCTION public.tenant_role_grants_sa_manage("TenantRole") TO passwd_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Backfill: revoke tenant-issued tokens whose creator already lost authority
-- ---------------------------------------------------------------------------

-- The C9 triggers below revoke on future role changes only. A TENANT token
-- whose recorded creator holds no active tenant_members row in the token's
-- tenant with a role that grants SERVICE_ACCOUNT_MANAGE (demoted, or departed)
-- before this migration is refused at validation (C4), and would start working
-- again if that user were re-promoted. D6 says re-promotion does not revive a
-- token, so those tokens are revoked here, once, as CREATOR_AUTHORITY_LOST.
-- NULL creators are left to C4 (creator_unrecorded, above).
--
-- service_account_tokens and tenant_members are under FORCE RLS and the RDS
-- migrate role is NOSUPERUSER NOBYPASSRLS, so the block grants itself exactly
-- those two tables, transaction-locally, and restores the previous settings, as
-- the creator_unrecorded backfill does. The token guard allows a revocation,
-- and the reason is named, so the reason fill does not apply.
--
-- The lock closes the deploy window between the backfill's snapshot and the
-- creation of trg_tenant_members_sa_tokens_revoke below: a demotion committing
-- in that window would be missed by the backfill (not in its snapshot) and by
-- the trigger (not yet there). SHARE ROW EXCLUSIVE blocks every tenant_members
-- UPDATE until COMMIT, so such a demotion runs after the trigger exists and is
-- revoked by it; reads are not blocked. service_account_tokens needs no lock
-- here: the ADD COLUMNs above already hold it ACCESS EXCLUSIVE until COMMIT.
LOCK TABLE tenant_members IN SHARE ROW EXCLUSIVE MODE;

-- BEGIN BACKFILL sa-token-creator-authority-lost
DO $$
DECLARE
  v_prev_rls text := current_setting('app.bypass_rls', true);
  v_prev_tables text := current_setting('app.bypass_tables', true);
  v_prev_purpose text := current_setting('app.bypass_purpose', true);
  v_prev_tenant text := current_setting('app.tenant_id', true);
  v_revoked integer;
BEGIN
  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_account_tokens,tenant_members', true);
  PERFORM set_config('app.bypass_purpose', 'system_maintenance', true);
  PERFORM set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true);

  UPDATE service_account_tokens tok
     SET revoked_at = now(), revoked_reason = 'CREATOR_AUTHORITY_LOST'
   WHERE tok.issued_via = 'TENANT'
     AND tok.revoked_at IS NULL
     AND tok.created_by_id IS NOT NULL
     AND tok.creator_unrecorded = false
     AND NOT EXISTS (
       SELECT 1
         FROM tenant_members tm
        WHERE tm.tenant_id = tok.tenant_id
          AND tm.user_id = tok.created_by_id
          AND tm.deactivated_at IS NULL
          AND public.tenant_role_grants_sa_manage(tm.role)
     );
  GET DIAGNOSTICS v_revoked = ROW_COUNT;
  RAISE NOTICE 'sa-token-creator-authority-lost backfill: % token(s) revoked as CREATOR_AUTHORITY_LOST', v_revoked;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  PERFORM set_config('app.tenant_id', COALESCE(v_prev_tenant, ''), true);
END
$$;
-- END BACKFILL sa-token-creator-authority-lost

-- ---------------------------------------------------------------------------
-- C9: revocation on authority loss
-- ---------------------------------------------------------------------------

-- team_members: the old row was active and its role held TEAM_UPDATE, and the
-- row is deleted, deactivated, or its role no longer holds it. Revokes the
-- user's unrevoked TEAM tokens on SAs bound to that team in that tenant.
-- Skips a user the departure helper marked in this transaction, and a team
-- whose row is gone (the team delete's SET NULL is the unbind trigger's event).
CREATE OR REPLACE FUNCTION public.sa_tokens_revoke_on_team_authority_loss() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_rls text;
  v_prev_tables text;
  v_prev_purpose text;
  v_team_found boolean;
BEGIN
  IF OLD.deactivated_at IS NOT NULL OR NOT public.team_role_grants_team_update(OLD.role) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.deactivated_at IS NULL AND public.team_role_grants_team_update(NEW.role) THEN
    RETURN NULL;
  END IF;
  IF OLD.user_id = ANY (string_to_array(current_setting('app.member_departure_users', true), ',')::uuid[]) THEN
    RETURN NULL;
  END IF;

  v_prev_rls := current_setting('app.bypass_rls', true);
  v_prev_tables := current_setting('app.bypass_tables', true);
  v_prev_purpose := current_setting('app.bypass_purpose', true);
  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_account_tokens,service_accounts,teams', true);
  PERFORM set_config('app.bypass_purpose', 'sa_tokens_revoke_on_team_authority_loss', true);

  SELECT true INTO v_team_found
    FROM public.teams t WHERE t.id = OLD.team_id AND t.tenant_id = OLD.tenant_id;

  IF v_team_found IS TRUE THEN
    UPDATE public.service_account_tokens tok
       SET revoked_at = now(), revoked_reason = 'CREATOR_AUTHORITY_LOST'
      FROM public.service_accounts sa
     WHERE sa.id = tok.service_account_id
       AND sa.tenant_id = OLD.tenant_id
       AND sa.team_id = OLD.team_id
       AND tok.tenant_id = OLD.tenant_id
       AND tok.created_by_id = OLD.user_id
       AND tok.issued_via = 'TEAM'
       AND tok.revoked_at IS NULL;
  END IF;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_tokens_revoke_on_team_authority_loss() FROM PUBLIC;

CREATE TRIGGER trg_team_members_sa_tokens_revoke
  AFTER UPDATE OF role, deactivated_at OR DELETE ON "team_members"
  FOR EACH ROW EXECUTE FUNCTION public.sa_tokens_revoke_on_team_authority_loss();

-- tenant_members: the old row was active and its role held
-- SERVICE_ACCOUNT_MANAGE, the row stays active, and the new role does not hold
-- it. Revokes the user's unrevoked TENANT tokens in that tenant only. Skips a
-- user the departure helper marked, and a row deactivated by the same UPDATE
-- (a departure; its helper revokes).
CREATE OR REPLACE FUNCTION public.sa_tokens_revoke_on_tenant_authority_loss() RETURNS trigger
  LANGUAGE plpgsql
  VOLATILE
  SECURITY INVOKER
  SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_rls text;
  v_prev_tables text;
  v_prev_purpose text;
BEGIN
  IF OLD.deactivated_at IS NOT NULL OR NEW.deactivated_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF NOT public.tenant_role_grants_sa_manage(OLD.role) OR public.tenant_role_grants_sa_manage(NEW.role) THEN
    RETURN NULL;
  END IF;
  IF OLD.user_id = ANY (string_to_array(current_setting('app.member_departure_users', true), ',')::uuid[]) THEN
    RETURN NULL;
  END IF;

  v_prev_rls := current_setting('app.bypass_rls', true);
  v_prev_tables := current_setting('app.bypass_tables', true);
  v_prev_purpose := current_setting('app.bypass_purpose', true);
  PERFORM set_config('app.bypass_rls', 'on', true);
  PERFORM set_config('app.bypass_tables', 'service_account_tokens,service_accounts,teams', true);
  PERFORM set_config('app.bypass_purpose', 'sa_tokens_revoke_on_tenant_authority_loss', true);

  UPDATE public.service_account_tokens tok
     SET revoked_at = now(), revoked_reason = 'CREATOR_AUTHORITY_LOST'
   WHERE tok.tenant_id = OLD.tenant_id
     AND tok.created_by_id = OLD.user_id
     AND tok.issued_via = 'TENANT'
     AND tok.revoked_at IS NULL;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_tokens_revoke_on_tenant_authority_loss() FROM PUBLIC;

CREATE TRIGGER trg_tenant_members_sa_tokens_revoke
  AFTER UPDATE OF role ON "tenant_members"
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION public.sa_tokens_revoke_on_tenant_authority_loss();

-- service_accounts: team_id went from a team to NULL (a team delete's SET NULL
-- included). Revokes the SA's unrevoked TEAM tokens: the authority they were
-- issued under was that team's.
CREATE OR REPLACE FUNCTION public.sa_tokens_revoke_on_sa_unbind() RETURNS trigger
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
  PERFORM set_config('app.bypass_tables', 'service_account_tokens,service_accounts,teams', true);
  PERFORM set_config('app.bypass_purpose', 'sa_tokens_revoke_on_sa_unbind', true);

  UPDATE public.service_account_tokens tok
     SET revoked_at = now(), revoked_reason = 'SA_UNBOUND'
   WHERE tok.service_account_id = NEW.id
     AND tok.tenant_id = NEW.tenant_id
     AND tok.issued_via = 'TEAM'
     AND tok.revoked_at IS NULL;

  PERFORM set_config('app.bypass_rls', COALESCE(v_prev_rls, ''), true);
  PERFORM set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true);
  PERFORM set_config('app.bypass_purpose', COALESCE(v_prev_purpose, ''), true);
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sa_tokens_revoke_on_sa_unbind() FROM PUBLIC;

CREATE TRIGGER trg_service_accounts_sa_tokens_revoke_on_unbind
  AFTER UPDATE OF team_id ON "service_accounts"
  FOR EACH ROW WHEN (OLD.team_id IS NOT NULL AND NEW.team_id IS NULL)
  EXECUTE FUNCTION public.sa_tokens_revoke_on_sa_unbind();

COMMIT;
