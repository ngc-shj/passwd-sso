BEGIN;

-- Retention purge watermark (TODO(route-policy-sql-security) A1).
--
-- A retention purge deletes the oldest chained audit_logs rows. Nothing
-- recorded where it stopped, so chain verification re-seeded from genesis and
-- reported a tamper at the first retained row: a legitimate purge and a
-- deletion of the chain's head looked the same.
--
-- audit_log_purge now deletes only a PREFIX of the chain (every chained row up
-- to the last one before the first row it must keep) and, in the same
-- statement sequence, records on the tenant's anchor the highest chain_seq it
-- removed and that row's event_hash. Verification resumes from that row's hash,
-- so a purge leaves the chain verifiable, while a deletion that did not go
-- through audit_log_purge still shows up as a broken link, gap or coverage
-- shortfall.
--
-- Chained rows older than the cutoff that sit after a newer row (created_at is
-- not strictly ordered with chain_seq) are kept until the whole prefix before
-- them is purgeable: retention may keep a row a little longer, never delete one
-- early, and never leave a hole inside the retained chain.
--
-- The function also enforces the tenant's retention floor itself, because a
-- purge that moves the watermark verifies clean: a caller holding EXECUTE must
-- not be able to pass a cutoff inside the retention window.
--
-- No backfill: a tenant whose chain head an earlier purge removed gets its
-- watermark from its next purge (the first kept row's back-pointer); until
-- then verification reports the old false tamper, as before this migration.

ALTER TABLE "audit_chain_anchors"
  ADD COLUMN "purged_up_to_seq" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "purged_up_to_hash" BYTEA;

ALTER TABLE "audit_chain_anchors"
  ADD CONSTRAINT "audit_chain_anchors_purge_watermark_ck"
  CHECK (("purged_up_to_seq" = 0) = ("purged_up_to_hash" IS NULL));

-- The retention worker names the watermark its purge reached in the
-- AUDIT_LOG_PURGE row it writes with the purge.
GRANT SELECT ("tenant_id", "purged_up_to_seq") ON "audit_chain_anchors" TO passwd_retention_gc_worker;

-- The periodic verifier reads the watermark. This is the verifier role's full
-- convergence block (first written in 20261114000400_audit_chain_verifier_role),
-- now with the two watermark columns; the newest copy states the role's grants.
-- BEGIN CONVERGE audit-chain-verifier-role
-- CONNECTION LIMIT: the worker's pool holds at most 2 connections and a rolling
-- deploy overlaps two tasks per desired task, so 10 covers two desired tasks.
-- The server enforces it; a role-level timeout would be a session default the
-- holder of the credential can override.
ALTER ROLE passwd_audit_chain_verifier CONNECTION LIMIT 10;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM passwd_audit_chain_verifier;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM passwd_audit_chain_verifier;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM passwd_audit_chain_verifier;
REVOKE ALL ON SCHEMA public FROM passwd_audit_chain_verifier;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM passwd_audit_chain_verifier;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM passwd_audit_chain_verifier;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM passwd_audit_chain_verifier;

DO $$ BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM passwd_audit_chain_verifier', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO passwd_audit_chain_verifier', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO passwd_audit_chain_verifier;

GRANT SELECT ("id") ON "tenants" TO passwd_audit_chain_verifier;
GRANT SELECT ("tenant_id", "chain_seq", "prev_hash", "purged_up_to_seq", "purged_up_to_hash")
  ON "audit_chain_anchors" TO passwd_audit_chain_verifier;
GRANT SELECT ("id", "tenant_id", "created_at", "chain_seq", "event_hash", "chain_prev_hash", "metadata")
  ON "audit_logs" TO passwd_audit_chain_verifier;

GRANT EXECUTE ON FUNCTION public.rls_bypass_enforced() TO passwd_audit_chain_verifier;
GRANT EXECUTE ON FUNCTION public.rls_bypass_admits(text) TO passwd_audit_chain_verifier;

-- Raise rather than repair: a role holding an elevated attribute or a
-- membership was changed by something this migration does not own.
DO $$
DECLARE
  r pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO r FROM pg_roles WHERE rolname = 'passwd_audit_chain_verifier';
  IF r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication THEN
    RAISE EXCEPTION 'passwd_audit_chain_verifier holds an elevated attribute (super=%, bypassrls=%, createdb=%, createrole=%, replication=%)',
      r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole, r.rolreplication;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = r.oid) THEN
    RAISE EXCEPTION 'passwd_audit_chain_verifier is a member of another role';
  END IF;
END $$;
-- END CONVERGE audit-chain-verifier-role

CREATE OR REPLACE FUNCTION public.audit_log_purge(p_tenant_id uuid, p_cutoff timestamp with time zone)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_count INTEGER;
  v_retention INTEGER;
  v_watermark BIGINT;
  v_first_kept BIGINT;
  v_boundary BIGINT;
  v_boundary_hash BYTEA;
  v_chained_bound BIGINT;
BEGIN
  IF NOT (SELECT public.rls_bypass_admits('audit_logs')) THEN
    RAISE EXCEPTION 'AUDIT_DEFINER_REQUIRES_BYPASS: audit_log_purge must run under an RLS bypass that grants audit_logs'
      USING ERRCODE = '42501';
  END IF;
  -- The watermark lives on the anchor and the retention floor on the tenant. A
  -- bypass that does not admit them would make the reads below find no row and
  -- the purge take the wrong path rather than fail.
  IF NOT (SELECT public.rls_bypass_admits('audit_chain_anchors')) OR NOT (SELECT public.rls_bypass_admits('tenants')) THEN
    RAISE EXCEPTION 'AUDIT_DEFINER_REQUIRES_BYPASS: audit_log_purge must run under an RLS bypass that grants audit_chain_anchors and tenants'
      USING ERRCODE = '42501';
  END IF;

  -- The tenant's retention floor, enforced here and not only by the callers:
  -- EXECUTE on this function is held by application roles, and a purge
  -- recorded as a watermark verifies clean, so a cutoff later than retention
  -- allows would otherwise erase recent evidence without a trace. 30 is
  -- AUDIT_LOG_RETENTION_MIN (src/lib/validations/common.ts); the hour absorbs
  -- clock skew between the caller, which computes the cutoff, and the database.
  SELECT audit_log_retention_days INTO v_retention FROM tenants WHERE id = p_tenant_id;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  IF v_retention IS NULL THEN
    RAISE EXCEPTION 'AUDIT_PURGE_RETENTION_INDEFINITE: tenant % keeps audit logs indefinitely', p_tenant_id
      USING ERRCODE = '22023';
  END IF;
  IF p_cutoff > now() - make_interval(days => GREATEST(v_retention, 30)) + interval '1 hour' THEN
    RAISE EXCEPTION 'AUDIT_PURGE_CUTOFF_TOO_RECENT: cutoff % is inside tenant %''s % day retention', p_cutoff, p_tenant_id, GREATEST(v_retention, 30)
      USING ERRCODE = '22023';
  END IF;

  -- Serialises concurrent purges of one tenant (the retention worker and the
  -- maintenance route) so the watermark only moves forward with its deletion.
  SELECT purged_up_to_seq INTO v_watermark
    FROM audit_chain_anchors
   WHERE tenant_id = p_tenant_id
   FOR UPDATE;

  IF NOT FOUND THEN
    -- No anchor: chained rows (if any) have nothing to record a watermark on,
    -- so they are kept and left for verification to report (ANCHOR_MISSING).
    v_chained_bound := 0;
  ELSE
    SELECT MIN(chain_seq) INTO v_first_kept
      FROM audit_logs
     WHERE tenant_id = p_tenant_id
       AND chain_seq IS NOT NULL
       AND created_at >= p_cutoff;

    IF v_first_kept IS NULL THEN
      -- Every surviving chained row has expired: purge up to the last one that
      -- exists. Rows the anchor attests to above it stay missing, and
      -- verification still reports them.
      SELECT chain_seq, event_hash INTO v_boundary, v_boundary_hash
        FROM audit_logs
       WHERE tenant_id = p_tenant_id
         AND chain_seq IS NOT NULL
       ORDER BY chain_seq DESC
       LIMIT 1;
    ELSE
      -- The first kept row's back-pointer is the hash verification will resume
      -- from. Taken from the kept row rather than the last purged one, so a
      -- row an earlier (pre-watermark) purge already removed does not stop
      -- this one; a back-pointer that was tampered with fails the next walk.
      v_boundary := v_first_kept - 1;
      SELECT chain_prev_hash INTO v_boundary_hash
        FROM audit_logs
       WHERE tenant_id = p_tenant_id
         AND chain_seq = v_first_kept;
    END IF;

    v_chained_bound := v_watermark;
    -- A missing back-pointer leaves the chain as it is for verification to
    -- report; only unchained rows are purged then.
    IF v_boundary IS NOT NULL AND v_boundary > v_watermark AND v_boundary_hash IS NOT NULL THEN
      UPDATE audit_chain_anchors
         SET purged_up_to_seq = v_boundary,
             purged_up_to_hash = v_boundary_hash
       WHERE tenant_id = p_tenant_id;
      v_chained_bound := v_boundary;
    END IF;
  END IF;

  DELETE FROM audit_logs
   WHERE tenant_id = p_tenant_id
     AND ((chain_seq IS NULL AND created_at < p_cutoff)
          OR (chain_seq IS NOT NULL AND chain_seq <= v_chained_bound));
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

COMMIT;
