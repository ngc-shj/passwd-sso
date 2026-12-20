-- RLS Cross-Tenant Predicate Verify
--
-- Runs as passwd_app (NOSUPERUSER, NOBYPASSRLS).
-- Asserts that every `tenant_isolation` policy actually filters by tenant_id at
-- runtime — catches "USING (true)", dropped bypass clauses, asymmetric
-- USING/WITH CHECK, NULL clauses, and manifest drift.
--
-- DO NOT WRAP THIS FILE IN BEGIN/COMMIT OR INVOKE psql WITH --single-transaction.
-- Each DO block must run as its own top-level statement so SET LOCAL is scoped
-- to that block's implicit transaction. Wrapping in a single transaction would
-- merge all DO blocks into one transaction, causing Block 4's app.bypass_rls=on
-- to leak into subsequent assertions in the same psql session and false-green
-- predicate regressions.
--
-- Stable error codes (`[E-RLS-*]`) are part of the public contract — the
-- gate self-check (rls-cross-tenant-negative-test.sh) regex-matches these
-- codes, so message prose can change but the bracketed code must not.
--
-- Required psql variable:
--   -v expected_tables=<comma-separated manifest> (no spaces)
--
-- See docs/archive/review/verify-rls-predicate-plan.md for the design.

-- Bridge the psql variable into a session GUC so the DO blocks (whose
-- dollar-quoted bodies are not re-scanned for psql variable substitution)
-- can read it via `current_setting('app.expected_tables', true)`.
SET app.expected_tables TO :'expected_tables';

-- =====================================================================
-- Block 1: Role flags + structural invariants.
-- ASSERT halts on first failure, so order is LOAD-BEARING:
--   1. [E-RLS-ROLE]               role flags
--   2. [E-RLS-DISCOVER]           discovery accessibility self-test
--   3. [E-RLS-NULL]               NULL USING/WITH CHECK clause guard
--                                 (MUST run BEFORE symmetry — a NULL polqual
--                                 vs non-NULL polwithcheck would otherwise
--                                 fire [E-RLS-SYM] first and mask the defect)
--   4. [E-RLS-SYM]                USING ↔ WITH CHECK symmetry
--   5. [E-RLS-BYPASS-TABLE]       every policy in public (not only
--                                 tenant_isolation-named ones) calls
--                                 rls_bypass_admits('<own table>') in a
--                                 sub-SELECT bypass branch and carries no
--                                 leftover app.bypass_rls admit-everything
--                                 branch (#911, migration 20261019000000)
--   5b. [E-RLS-TENANT-INITPLAN]   no policy casts app.tenant_id outside a
--                                 sub-SELECT (migration 20261019000000)
--   5c. [E-RLS-ARM-ORDER]         in every policy the bypass call is the first
--                                 operand evaluated (#921)
--   5d. [E-RLS-ENFORCED]          rls_bypass_enforced() is true and still
--                                 IMMUTABLE PARALLEL SAFE (#921)
--   6. [E-RLS-COLPARITY]          column count vs discovery count parity
--   7. [E-RLS-MANIFEST-EXTRA]     manifest \ discovery
--   8. [E-RLS-MANIFEST-MISSING]   discovery \ manifest
--   9. [E-RLS-FORCE]              FORCE ROW LEVEL SECURITY enabled on every
--                                 tenant_isolation table — table-owner roles
--                                 (e.g., passwd_user used by migrations) bypass
--                                 RLS unless the table has FORCE set
--   10. [E-RLS-SECDEF]            no SECURITY DEFINER functions in public —
--                                 a passwd_user-owned secdef function callable
--                                 by passwd_app is an RLS-bypass surface
--   10b. [E-RLS-BYPASS-ROUTINE]   no routine sets an app.bypass_* setting in
--                                 its body or its SET clause, except the
--                                 allowlisted share_creator_admitted (#990),
--                                 departed_member_guard (#1060),
--                                 team_key_recipient_guard and
--                                 users_ecdh_key_guard (#1076),
--                                 sa_entry_grant_guard and the two
--                                 sa_grants_invalidate_* triggers
--                                 (service-account-entry-grants); every
--                                 routine that grants itself the bypass pins
--                                 its search_path
-- =====================================================================
DO $$
DECLARE
  discovered_count int;
  column_count int;
BEGIN
  -- 1. Role flags. Belt-and-suspenders: defends against the verify step
  --    being accidentally invoked as passwd_user (SUPERUSER bypasses RLS,
  --    yielding a false-green run).
  ASSERT current_user = 'passwd_app',
    format('[E-RLS-ROLE] verify must run as passwd_app, got %L', current_user);
  ASSERT session_user = current_user,
    '[E-RLS-ROLE] session_user must equal current_user (no SET ROLE in this script)';
  ASSERT current_setting('is_superuser') = 'off',
    '[E-RLS-ROLE] is_superuser must be off';
  ASSERT (SELECT NOT rolsuper FROM pg_roles WHERE rolname = current_user),
    '[E-RLS-ROLE] passwd_app must not be SUPERUSER';
  ASSERT (SELECT NOT rolbypassrls FROM pg_roles WHERE rolname = current_user),
    '[E-RLS-ROLE] passwd_app must not have BYPASSRLS';

  -- 2. Discovery accessibility self-test. If passwd_app cannot SELECT from
  --    pg_catalog.pg_policy, the entire verify step is silently vacuous.
  ASSERT (
    SELECT count(*) FROM pg_catalog.pg_policy
    WHERE polname = 'tenant_isolation'
       OR polname LIKE '%\_tenant_isolation' ESCAPE '\'
  ) > 0,
    '[E-RLS-DISCOVER] passwd_app cannot read pg_policy — discovery is broken';

  -- 3. NULL USING / WITH CHECK clause guard.
  --    Convention: tenant_isolation policies are FOR ALL with non-NULL clauses.
  --    A FOR INSERT-only policy (polqual NULL, polwithcheck non-NULL) named
  --    `<table>_tenant_isolation` would false-positive here — use a different
  --    policyname for INSERT-only patterns.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
      AND (p.polqual IS NULL OR p.polwithcheck IS NULL)
  ),
    '[E-RLS-NULL] A tenant_isolation policy has a NULL USING or WITH CHECK clause (USING NULL = policy applies to all rows). Treat as a defect. Convention: tenant_isolation policies must be FOR ALL with non-NULL USING and WITH CHECK; FOR INSERT-only would also fire this guard as a false positive — use a different policyname for INSERT-only patterns.';

  -- 4. USING ↔ WITH CHECK symmetry guard.
  --    Compares pg_get_expr() output (canonicalized expression text). Catches
  --    the common asymmetric-write-clause bug (e.g., USING (tenant filter)
  --    + WITH CHECK (true) admits cross-tenant INSERTs). Theoretical false
  --    positives (cosmetic deparser differences) are loud failures and
  --    recoverable by reviewing pg_get_expr output directly.
  --    `IS DISTINCT FROM` is NULL-aware: NULL IS DISTINCT FROM NULL = FALSE,
  --    so the prior NULL-clause guard is the right place for that case.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
      AND pg_get_expr(p.polqual, p.polrelid)
          IS DISTINCT FROM pg_get_expr(p.polwithcheck, p.polrelid)
  ),
    '[E-RLS-SYM] A tenant_isolation policy has asymmetric USING vs WITH CHECK — add INSERT/UPDATE/DELETE assertions OR normalise the policy.';

  -- 5. [E-RLS-BYPASS-TABLE] #911 bypass branch, every policy in
  --    public (migration 20261019000000 rewrote all of them, including
  --    system_settings_bypass which has no tenant_id and so is invisible to
  --    every tenant_isolation-scoped check above). Mirrors the migration's
  --    own post-rewrite invariant check so a later CREATE/ALTER POLICY
  --    cannot silently regress to the admit-everything app.bypass_rls branch
  --    or a wrong/bare/non-sub-SELECT call.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (
        pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%( SELECT rls_bypass_admits(''' || c.relname || '''::text)%'
        OR pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE '%( SELECT rls_bypass_admits(''' || c.relname || '''::text)%'
        OR pg_get_expr(p.polqual, p.polrelid) LIKE '%app.bypass_rls%'
        OR pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.bypass_rls%'
      )
  ),
    format('[E-RLS-BYPASS-TABLE] policies not calling rls_bypass_admits(<own table>) in a sub-SELECT, or still referencing app.bypass_rls: %s', (
      SELECT string_agg(c.relname || '.' || p.polname, ', ')
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND (
          pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%( SELECT rls_bypass_admits(''' || c.relname || '''::text)%'
          OR pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE '%( SELECT rls_bypass_admits(''' || c.relname || '''::text)%'
          OR pg_get_expr(p.polqual, p.polrelid) LIKE '%app.bypass_rls%'
          OR pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.bypass_rls%'
        )
    ));

  -- 5b. [E-RLS-TENANT-INITPLAN] The tenant branch's cast sits in a sub-SELECT
  --    (migration 20261019000000). The bypass branch is an InitPlan the
  --    planner cannot fold, so a bare `current_setting('app.tenant_id')::uuid`
  --    is evaluated while planning a bypassed statement, and on a connection
  --    whose app.tenant_id reverted to '' it raises 22P02 for the bypass.
  --    A regex, not a LIKE: the bare cast is any occurrence not inside the
  --    sub-SELECT, on either side of `=` (a LIKE on `::uuid)` misses
  --    `current_setting(...)::uuid = tenant_id`).
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (
        pg_get_expr(p.polqual, p.polrelid) ~ '(?<!SELECT )\(current_setting\(''app\.tenant_id''::text, true\)\)::uuid'
        OR pg_get_expr(p.polwithcheck, p.polrelid) ~ '(?<!SELECT )\(current_setting\(''app\.tenant_id''::text, true\)\)::uuid'
      )
  ),
    format('[E-RLS-TENANT-INITPLAN] policies casting app.tenant_id outside a sub-SELECT: %s', (
      SELECT string_agg(c.relname || '.' || p.polname, ', ')
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND (
          pg_get_expr(p.polqual, p.polrelid) ~ '(?<!SELECT )\(current_setting\(''app\.tenant_id''::text, true\)\)::uuid'
          OR pg_get_expr(p.polwithcheck, p.polrelid) ~ '(?<!SELECT )\(current_setting\(''app\.tenant_id''::text, true\)\)::uuid'
        )
    ));

  -- 5c. [E-RLS-ARM-ORDER] The bypass call is the first operand of every
  --    policy expression, so the planner's left-to-right evaluation reaches the
  --    grant check before the tenant arm can admit the row (PostgreSQL does not
  --    promise the order; the integration suite pins the behaviour it shows
  --    today, this pins the policy shape that relies on it). pg_get_expr
  --    deparses a policy as `(( SELECT rls_bypass_admits('t'::text) AS
  --    rls_bypass_admits) OR (tenant_id = ...))`, or as the bare sub-SELECT for
  --    the bypass-only policy (system_settings); leading parentheses and spaces
  --    are skipped, so a neutered first arm `((bypass AND false) OR ...)` is
  --    still a first call (its own control is [E-RLS-BYPASS]).
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (
        pg_get_expr(p.polqual, p.polrelid) !~ ('^[( ]*SELECT rls_bypass_admits\(''' || c.relname || '''::text\)')
        OR pg_get_expr(p.polwithcheck, p.polrelid) !~ ('^[( ]*SELECT rls_bypass_admits\(''' || c.relname || '''::text\)')
      )
  ),
    format('[E-RLS-ARM-ORDER] policies whose first operand is not rls_bypass_admits(<own table>): %s', (
      SELECT string_agg(c.relname || '.' || p.polname, ', ')
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND (
          pg_get_expr(p.polqual, p.polrelid) !~ ('^[( ]*SELECT rls_bypass_admits\(''' || c.relname || '''::text\)')
          OR pg_get_expr(p.polwithcheck, p.polrelid) !~ ('^[( ]*SELECT rls_bypass_admits\(''' || c.relname || '''::text\)')
        )
    ));

  -- 5d. [E-RLS-ENFORCED] A bypassed statement that examines a row outside its
  --    grant is refused, not admitted (#921). The migration-owned function
  --    must return true, and must stay IMMUTABLE PARALLEL SAFE: the policies
  --    call it through rls_bypass_admits under parallel scans.
  ASSERT public.rls_bypass_enforced(),
    '[E-RLS-ENFORCED] public.rls_bypass_enforced() is not true — the database is in report mode (migration 20261114000500_rls_bypass_enforce not applied, or un-flipped)';
  ASSERT (
    SELECT provolatile = 'i' AND proparallel = 's'
    FROM pg_catalog.pg_proc
    WHERE oid = 'public.rls_bypass_enforced()'::regprocedure
  ),
    '[E-RLS-ENFORCED] public.rls_bypass_enforced() must be IMMUTABLE PARALLEL SAFE';

  -- 6. Column parity: every discovered policy table has a tenant_id column,
  --    and every public.tenant_id column (other than `tenants`) has a policy.
  SELECT count(*) INTO discovered_count
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN information_schema.columns col
    ON col.table_schema = n.nspname
   AND col.table_name = c.relname
   AND col.column_name = 'tenant_id'
  WHERE n.nspname = 'public'
    AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
    AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\');

  SELECT count(*) INTO column_count
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND column_name = 'tenant_id'
    AND table_name <> 'tenants'; -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c

  ASSERT discovered_count = column_count,
    format('[E-RLS-COLPARITY] tenant_id column count (%s) does not equal discovered tenant_isolation policy count (%s) — a column was added without a policy, or a policy without its column.',
      column_count, discovered_count);

  -- 7. Manifest \ discovery (extra in manifest, missing from DB).
  ASSERT NOT EXISTS (
    SELECT m.t FROM unnest(string_to_array(current_setting('app.expected_tables', true), ',')) AS m(t)
    EXCEPT
    SELECT c.relname
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
  ),
    format('[E-RLS-MANIFEST-EXTRA] Manifest has tables not in discovery: %s', (
      SELECT string_agg(m.t, ',')
      FROM unnest(string_to_array(current_setting('app.expected_tables', true), ',')) AS m(t)
      WHERE m.t NOT IN (
        SELECT c.relname
        FROM pg_catalog.pg_policy p
        JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN information_schema.columns col
          ON col.table_schema = n.nspname
         AND col.table_name = c.relname
         AND col.column_name = 'tenant_id'
        WHERE n.nspname = 'public'
          AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
          AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
      )
    ));

  -- 8. Discovery \ manifest (extra in DB, missing from manifest).
  ASSERT NOT EXISTS (
    SELECT c.relname
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
    EXCEPT
    SELECT m.t FROM unnest(string_to_array(current_setting('app.expected_tables', true), ',')) AS m(t)
  ),
    format('[E-RLS-MANIFEST-MISSING] Discovery has tables not in manifest: %s', (
      SELECT string_agg(c.relname, ',')
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN information_schema.columns col
        ON col.table_schema = n.nspname
       AND col.table_name = c.relname
       AND col.column_name = 'tenant_id'
      WHERE n.nspname = 'public'
        AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
        AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
        AND c.relname NOT IN (
          SELECT m.t FROM unnest(string_to_array(current_setting('app.expected_tables', true), ',')) AS m(t)
        )
    ));

  -- 9. FORCE ROW LEVEL SECURITY guard.
  --    Without FORCE, the table-owner role (passwd_user, used by migrations and
  --    Prisma's `migrate dev`) bypasses RLS even when policies exist. A migration
  --    that drops FORCE on a single table is a silent cross-tenant regression
  --    for every code path running as the owner. Asserts `relrowsecurity = true`
  --    AND `relforcerowsecurity = true` on every table that has a tenant_isolation
  --    policy.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
      AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
  ),
    format('[E-RLS-FORCE] Tables with tenant_isolation policy missing FORCE/ENABLE RLS: %s', (
      SELECT string_agg(c.relname || ' (rls=' || c.relrowsecurity || ', force=' || c.relforcerowsecurity || ')', ',')
      FROM pg_catalog.pg_policy p
      JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
        AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
    ));

  -- 10. SECURITY DEFINER function audit.
  --    A SECURITY DEFINER function in `public` runs with the function-owner's
  --    privileges. If the owner is passwd_user (SUPERUSER) and EXECUTE is granted
  --    to passwd_app (or PUBLIC), the function becomes an RLS-bypass primitive:
  --    its body executes with BYPASSRLS regardless of the calling role. This file
  --    asserts the absence of such functions; if a future migration introduces a
  --    legitimate SECURITY DEFINER (e.g., a tightly-scoped audit-rotation helper),
  --    add a per-name allowlist alongside this ASSERT and document the safety
  --    argument inline. Trigger functions invoked implicitly by row events are in
  --    scope — a SECURITY DEFINER trigger on a tenant table bypasses RLS the
  --    same way a directly-called function would.
  --
  -- Allowlist (C13 / OWASP A04-2): the audit-log REVOKE strategy needs two
  -- privileged operations on `audit_logs` that passwd_app can no longer perform
  -- directly. These are exposed as SECURITY DEFINER procedures owned by
  -- passwd_user with EXECUTE granted to passwd_app:
  --
  --   - audit_log_tenant_migrate(p_user_id, p_from_tenant, p_to_tenant)
  --       Called from src/auth.ts during bootstrap-tenant merge. Reassigns
  --       tenant_id on audit rows owned by the user. Tightly scoped: a single
  --       parameterized UPDATE filtered on (user_id, tenant_id). No dynamic SQL,
  --       no user-input string concatenation. Caller (the auth callback) has
  --       already validated the user owns both tenants.
  --   - audit_log_purge(p_tenant_id, p_cutoff)
  --       Called from /api/maintenance/purge-audit-logs by operator-token
  --       authenticated maintenance admins. Tightly scoped: parameterized
  --       DELETE filtered on (tenant_id, created_at). The route handler
  --       authenticates via operator token and verifies tenant membership
  --       before invoking.
  --
  -- Both procedures are intentional RLS-bypass surfaces required because
  -- passwd_app's UPDATE/DELETE on audit_logs has been REVOKEd (see migration
  -- 20260522000200_audit_log_revoke_via_definer). Without these definer
  -- procedures, legitimate tenant-merge and retention-purge flows would fail.
  --
  --   - team_member_key_prune(p_batch)  (#1009, 20261108120100; redefined 20261109100000, 20261109110000)
  --       Called only by the retention GC worker (sweep.ts sweepTeamMemberKeys).
  --       EXECUTE is granted to passwd_retention_gc_worker only (PUBLIC revoked;
  --       passwd_app cannot call it). Its first statement refuses unless the
  --       CALLER's RLS bypass is on (rls_bypass_admits('team_member_keys')),
  --       so it never widens a caller's view. Fixed SQL: chooses at most 25
  --       teams, locks them (SKIP LOCKED), then one bounded statement over them
  --       deletes team_member_keys versions below the team's current version
  --       that no entry, history row or mode-0 attachment of the team
  --       references. The worker role holds no grant on team_member_keys.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc pr
    JOIN pg_catalog.pg_namespace n ON n.oid = pr.pronamespace
    WHERE n.nspname = 'public'
      AND pr.prosecdef = true
      AND pr.proname NOT IN ('audit_log_tenant_migrate', 'audit_log_purge', 'team_member_key_prune')
  ),
    format('[E-RLS-SECDEF] SECURITY DEFINER functions exist in public schema: %s — these bypass RLS when called by passwd_app. Add an allowlist + safety justification next to this ASSERT before merging.', (
      SELECT string_agg(pr.proname || ' (owner=' || (SELECT rolname FROM pg_roles WHERE oid = pr.proowner) || ')', ',')
      FROM pg_catalog.pg_proc pr
      JOIN pg_catalog.pg_namespace n ON n.oid = pr.pronamespace
      WHERE n.nspname = 'public'
        AND pr.prosecdef = true
        AND pr.proname NOT IN ('audit_log_tenant_migrate', 'audit_log_purge', 'team_member_key_prune')
    ));

  -- 10b. Routines that grant themselves an RLS bypass. A SECURITY INVOKER
  -- routine that sets app.bypass_rls / app.bypass_tables reads past RLS as any
  -- caller, so it is reviewed like a definer. Allowlist:
  --   - share_creator_admitted(uuid) (#990, 20261102000000; #996/#998, 20261108000000;
  --     #1035, 20261114000100; 20261115000300)
  --       Read-only; returns one boolean for one share id. Grants itself exactly
  --       password_shares, team_password_entries, team_members, team_policies,
  --       password_entries, tenant_members, tenant_member_departures for the call,
  --       saves and restores the caller's settings, EXECUTE to passwd_app only.
  --   - departed_member_guard() (#1060, 20261117000100)
  --       Trigger function (not callable directly) on team_members,
  --       team_member_keys, tenant_members and tenant_member_departures. Reads
  --       only; grants itself exactly teams, team_members, tenant_members,
  --       tenant_member_departures for its reads, saves and restores the
  --       caller's settings before any RAISE, EXECUTE revoked from PUBLIC.
  --   - team_key_recipient_guard() (#1076, 20261119000000)
  --       Trigger function on team_member_keys. Reads the recipient's users row
  --       FOR KEY SHARE; grants itself exactly users, restores before any RAISE,
  --       EXECUTE revoked from PUBLIC.
  --   - users_ecdh_key_guard() (#1076, 20261119000000)
  --       Trigger function on users. On retiring a key, locks the user's own row
  --       FOR UPDATE and reads their team_member_keys / team_members rows; grants
  --       itself exactly users, team_members, team_member_keys, restores before
  --       any RAISE, EXECUTE revoked from PUBLIC.
  --   - sa_entry_grant_guard() (service-account-entry-grants, 20261217000000)
  --       Trigger function on service_account_entry_grants. Reads the grant's
  --       team_password_entries row FOR UPDATE, its service_accounts row FOR
  --       SHARE and its teams row; grants itself exactly
  --       team_password_entries,service_accounts,teams, restores before any
  --       RAISE, EXECUTE revoked from PUBLIC.
  --   - sa_grants_invalidate_item_key() and sa_grants_invalidate_sa_key()
  --       (same migration). Trigger functions on team_password_entries and
  --       service_accounts. The first routines that WRITE under a bypass: each
  --       runs one UPDATE of service_account_entry_grants matched by NEW.id
  --       (entry_id / service_account_id, never a caller-supplied tenant value)
  --       and grants itself exactly service_account_entry_grants, so a writer
  --       whose tenant context hides the grant rows still invalidates them
  --       instead of updating 0 rows. Restore before returning, EXECUTE revoked
  --       from PUBLIC.
  --   - sa_tokens_revoke_on_team_authority_loss(),
  --     sa_tokens_revoke_on_tenant_authority_loss() and
  --     sa_tokens_revoke_on_sa_unbind() (team-admin-service-accounts C9,
  --     20261220000000). Trigger functions on team_members, tenant_members and
  --     service_accounts. Each runs one UPDATE of service_account_tokens
  --     (revoked_at, revoked_reason) matched by the changed row's own ids and
  --     tenant_id (creator user id + team or tenant, or the SA id), never a
  --     caller-supplied value, reading service_accounts / teams for the team
  --     case. Each grants itself exactly
  --     service_account_tokens,service_accounts,teams, so a writer whose tenant
  --     context hides the tokens (or names no tenant) still revokes them.
  --     Restore before returning, EXECUTE revoked from PUBLIC.
  -- A review tripwire for accidents, not a boundary — any role may set these
  -- settings itself. Known bypasses: dynamic names (EXECUTE, variables), a
  -- double-quoted setting name, E'' / dollar-quoted literals, concatenation.
  -- The allowlist is a ::regprocedure cast, which errors if the function is
  -- missing (to_regprocedure in a NOT IN would turn a typo into a silent pass).
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc pr
    JOIN pg_catalog.pg_namespace n ON n.oid = pr.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND (pr.prosrc ~* $re$set_config\s*\(\s*'app\.bypass_$re$
           OR pr.prosrc ~* $re$\mSET\s+((LOCAL|SESSION)\s+)?app\.bypass_$re$
           OR EXISTS (SELECT 1 FROM unnest(pr.proconfig) c WHERE c LIKE 'app.bypass\_%'))
      AND pr.oid <> 'public.share_creator_admitted(uuid)'::regprocedure
      AND pr.oid <> 'public.departed_member_guard()'::regprocedure
      AND pr.oid <> 'public.team_key_recipient_guard()'::regprocedure
      AND pr.oid <> 'public.users_ecdh_key_guard()'::regprocedure
      AND pr.oid <> 'public.sa_entry_grant_guard()'::regprocedure
      AND pr.oid <> 'public.sa_grants_invalidate_item_key()'::regprocedure
      AND pr.oid <> 'public.sa_grants_invalidate_sa_key()'::regprocedure
      AND pr.oid <> 'public.sa_tokens_revoke_on_team_authority_loss()'::regprocedure
      AND pr.oid <> 'public.sa_tokens_revoke_on_tenant_authority_loss()'::regprocedure
      AND pr.oid <> 'public.sa_tokens_revoke_on_sa_unbind()'::regprocedure
  ),
    format('[E-RLS-BYPASS-ROUTINE] routines set an app.bypass_* setting: %s — each reads past RLS for every caller. Add an allowlist entry + justification next to this ASSERT before merging.', (
      SELECT string_agg(pr.oid::regprocedure::text, ',')
      FROM pg_catalog.pg_proc pr
      JOIN pg_catalog.pg_namespace n ON n.oid = pr.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND (pr.prosrc ~* $re$set_config\s*\(\s*'app\.bypass_$re$
             OR pr.prosrc ~* $re$\mSET\s+((LOCAL|SESSION)\s+)?app\.bypass_$re$
             OR EXISTS (SELECT 1 FROM unnest(pr.proconfig) c WHERE c LIKE 'app.bypass\_%'))
        AND pr.oid <> 'public.share_creator_admitted(uuid)'::regprocedure
        AND pr.oid <> 'public.departed_member_guard()'::regprocedure
        AND pr.oid <> 'public.team_key_recipient_guard()'::regprocedure
        AND pr.oid <> 'public.users_ecdh_key_guard()'::regprocedure
        AND pr.oid <> 'public.sa_entry_grant_guard()'::regprocedure
        AND pr.oid <> 'public.sa_grants_invalidate_item_key()'::regprocedure
        AND pr.oid <> 'public.sa_grants_invalidate_sa_key()'::regprocedure
        AND pr.oid <> 'public.sa_tokens_revoke_on_team_authority_loss()'::regprocedure
        AND pr.oid <> 'public.sa_tokens_revoke_on_tenant_authority_loss()'::regprocedure
        AND pr.oid <> 'public.sa_tokens_revoke_on_sa_unbind()'::regprocedure
    ));
  -- The allowlisted routine's bypass stays exactly its seven tables: it writes
  -- app.bypass_tables exactly twice, and those two writes are the grant of this
  -- list and the restore of the caller's value (a widened restore would carry the
  -- wider grant into the caller's transaction).
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'password_shares,team_password_entries,team_members,team_policies,password_entries,tenant_members,tenant_member_departures', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.share_creator_admitted(uuid)'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] share_creator_admitted no longer sets exactly password_shares,team_password_entries,team_members,team_policies,password_entries,tenant_members,tenant_member_departures';
  -- The same shape for the departed-member guard: its four tables, granted once
  -- and restored once.
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'teams,team_members,tenant_members,tenant_member_departures', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.departed_member_guard()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] departed_member_guard no longer sets exactly teams,team_members,tenant_members,tenant_member_departures';
  -- The team-key recipient guards (#1076): each grants its tables once and
  -- restores once.
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'users', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.team_key_recipient_guard()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] team_key_recipient_guard no longer sets exactly users';
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'users,team_members,team_member_keys', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.users_ecdh_key_guard()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] users_ecdh_key_guard no longer sets exactly users,team_members,team_member_keys';
  -- The service-account grant routines: the guard reads three tables, the two
  -- invalidation triggers write one; each grants once and restores once.
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'team_password_entries,service_accounts,teams', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.sa_entry_grant_guard()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] sa_entry_grant_guard no longer sets exactly team_password_entries,service_accounts,teams';
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'service_account_entry_grants', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.sa_grants_invalidate_item_key()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] sa_grants_invalidate_item_key no longer sets exactly service_account_entry_grants';
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'service_account_entry_grants', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.sa_grants_invalidate_sa_key()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] sa_grants_invalidate_sa_key no longer sets exactly service_account_entry_grants';
  -- The C9 token revokers: each grants the same three tables once and restores
  -- once.
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'service_account_tokens,service_accounts,teams', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.sa_tokens_revoke_on_team_authority_loss()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] sa_tokens_revoke_on_team_authority_loss no longer sets exactly service_account_tokens,service_accounts,teams';
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'service_account_tokens,service_accounts,teams', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.sa_tokens_revoke_on_tenant_authority_loss()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] sa_tokens_revoke_on_tenant_authority_loss no longer sets exactly service_account_tokens,service_accounts,teams';
  ASSERT (SELECT regexp_count(pr.prosrc, $re$set_config\s*\(\s*'app\.bypass_tables'$re$, 1, 'i') = 2
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', 'service_account_tokens,service_accounts,teams', true)$t$) > 0
                 AND strpos(pr.prosrc, $t$set_config('app.bypass_tables', COALESCE(v_prev_tables, ''), true)$t$) > 0
            FROM pg_catalog.pg_proc pr
           WHERE pr.oid = 'public.sa_tokens_revoke_on_sa_unbind()'::regprocedure),
    '[E-RLS-BYPASS-ROUTINE] sa_tokens_revoke_on_sa_unbind no longer sets exactly service_account_tokens,service_accounts,teams';
  -- A routine that grants itself the bypass (in its body or its SET clause, the
  -- forms counted above) and resolves names through the caller's search_path reads a caller's TEMP table in place of the real one
  -- (pg_temp is searched first): every such routine pins search_path. Readers
  -- of the setting (enforce_tenant_id_from_context) grant nothing and are not
  -- in the class.
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc pr
    JOIN pg_catalog.pg_namespace n ON n.oid = pr.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND (pr.prosrc ~* $re$set_config\s*\(\s*'app\.bypass_$re$
           OR pr.prosrc ~* $re$\mSET\s+((LOCAL|SESSION)\s+)?app\.bypass_$re$
           OR EXISTS (SELECT 1 FROM unnest(pr.proconfig) c WHERE c LIKE 'app.bypass\_%'))
      AND NOT EXISTS (SELECT 1 FROM unnest(pr.proconfig) c WHERE c LIKE 'search\_path=%')
  ),
    format('[E-RLS-BYPASS-ROUTINE] routines grant themselves an app.bypass_* setting without a pinned search_path: %s', (
      SELECT string_agg(pr.oid::regprocedure::text, ',')
      FROM pg_catalog.pg_proc pr
      JOIN pg_catalog.pg_namespace n ON n.oid = pr.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND (pr.prosrc ~* $re$set_config\s*\(\s*'app\.bypass_$re$
             OR pr.prosrc ~* $re$\mSET\s+((LOCAL|SESSION)\s+)?app\.bypass_$re$
             OR EXISTS (SELECT 1 FROM unnest(pr.proconfig) c WHERE c LIKE 'app.bypass\_%'))
        AND NOT EXISTS (SELECT 1 FROM unnest(pr.proconfig) c WHERE c LIKE 'search\_path=%')
    ));
END $$;

-- =====================================================================
-- Block 1b: `tenants` — fatal, seed-independent checks (#923). Placed
-- before Block 2's first SET LOCAL app.tenant_id so (a1) genuinely
-- observes a session that has never set the GUC (Block 1 above only reads
-- pg_catalog). FORCE/ENABLE and the no-context read hold on ANY `tenants`
-- table state, seeded or not, so scripts/pre-pr.sh runs this against the
-- long-lived dev DB unconditionally — unlike Block 1c below.
--   [E-RLS-TENANTS]
-- =====================================================================
DO $$
DECLARE
  n bigint;
  tenant_a constant uuid := '00000000-0000-0000-0000-0000000000A0';
  tenant_b constant uuid := '00000000-0000-0000-0000-0000000000B0';
BEGIN
  -- NULL only: '' (a value set and reverted earlier in the session) would make
  -- the (a1) read below raise 22P02 instead of this block's coded error.
  ASSERT current_setting('app.tenant_id', true) IS NULL,
    'pre-Block-1b: app.tenant_id must never have been set in this session';

  -- (a1) No scope, no bypass: a bare read sees neither seeded row, nor any
  -- other — the tenant branch has nothing to compare against, so the
  -- policy admits nothing.
  SELECT count(*) INTO n FROM tenants WHERE id IN (tenant_a, tenant_b);
  IF n <> 0 THEN
    RAISE EXCEPTION '[E-RLS-TENANTS] no-context read of tenants saw % of the seeded A0/B0 rows (expected 0)', n;
  END IF;

  SELECT count(*) INTO n FROM tenants;
  IF n <> 0 THEN
    RAISE EXCEPTION '[E-RLS-TENANTS] no-context read of tenants saw % row(s) total (expected 0)', n;
  END IF;

  -- FORCE + ENABLE, asserted from pg_class: a non-owner cannot observe
  -- FORCE any other way, and this needs no seed data.
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.tenants'::regclass) THEN
    RAISE EXCEPTION '[E-RLS-TENANTS] tenants does not have ENABLE and FORCE row level security';
  END IF;
END $$;

-- =====================================================================
-- Block 1c: `tenants` — seed-dependent checks (#923). Requires the A0/B0
-- rows scripts/rls-cross-tenant-seed.sql inserts; fails by design on the
-- unseeded long-lived dev DB, where scripts/pre-pr.sh allow-lists
-- [E-RLS-TENANTS-SEED] the same way it already allow-lists
-- COUNT-A/COUNT-B/BYPASS.
--   (b)  scope A0 sees exactly its own row.
--   (c1) scope A0 cannot touch B0's row (0 rows affected, B0 still intact
--        under its own scope).
--   (c2) scope A0 cannot INSERT a non-A0 row, or re-point its own row to a
--        non-A0 id — both refused by WITH CHECK (the UPDATE's target row
--        is visible under USING, so this is WITH CHECK doing the work).
--        Fresh, never-reused ids so a widened WITH CHECK cannot pass by
--        colliding with an existing row.
--   [E-RLS-TENANTS-SEED]
-- =====================================================================
DO $$
DECLARE
  n bigint;
  rc bigint;
  tenant_a constant uuid := '00000000-0000-0000-0000-0000000000A0';
  tenant_b constant uuid := '00000000-0000-0000-0000-0000000000B0';
  fresh_insert_id constant uuid := gen_random_uuid();
  fresh_update_id constant uuid := gen_random_uuid();
BEGIN
  SET LOCAL client_min_messages = 'NOTICE';

  SET LOCAL app.tenant_id = '00000000-0000-0000-0000-0000000000A0';
  ASSERT current_setting('app.tenant_id', true) = '00000000-0000-0000-0000-0000000000A0',
    'pre-Block-1c: SET LOCAL app.tenant_id failed';

  -- (b)
  SELECT count(*) INTO n FROM tenants WHERE id = tenant_a;
  IF n <> 1 THEN
    RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: expected exactly 1 row with id=A0, got %', n;
  END IF;

  SELECT count(*) INTO n FROM tenants;
  IF n <> 1 THEN
    RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: expected exactly 1 visible row total, got %', n;
  END IF;

  -- (c1)
  UPDATE tenants SET name = name WHERE id = tenant_b;
  GET DIAGNOSTICS rc = ROW_COUNT;
  IF rc <> 0 THEN
    RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: UPDATE WHERE id=B0 affected % row(s) (expected 0)', rc;
  END IF;

  SET LOCAL app.tenant_id = '00000000-0000-0000-0000-0000000000B0';
  SELECT count(*) INTO n FROM tenants WHERE id = tenant_b;
  IF n <> 1 THEN
    RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope B0: B0 row not visible after the blocked cross-tenant UPDATE attempt (got % row(s))', n;
  END IF;

  -- (c2). Each sub-block catches insufficient_privilege ONLY — any other
  -- SQLSTATE propagates, including the RAISE EXCEPTION issued here when a
  -- write unexpectedly succeeds (the regression a widened WITH CHECK would
  -- cause).
  SET LOCAL app.tenant_id = '00000000-0000-0000-0000-0000000000A0';

  BEGIN
    INSERT INTO tenants (id, name, slug, created_at, updated_at)
      VALUES (fresh_insert_id, fresh_insert_id::text, fresh_insert_id::text, NOW(), NOW());
    RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: INSERT of a non-A0 id succeeded (WITH CHECK should refuse id <> app.tenant_id)';
  EXCEPTION
    WHEN insufficient_privilege THEN
      -- insufficient_privilege is also raised by a plain GRANT/column
      -- privilege denial, which is not what this block exists to detect.
      -- Pin the message to the RLS refusal text itself so a different
      -- 42501 cause does not pass as "WITH CHECK worked".
      IF SQLERRM NOT LIKE '%row-level security policy for table "tenants"%' THEN
        RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: INSERT raised insufficient_privilege, but not an RLS refusal on tenants: %', SQLERRM;
      END IF;
      NULL; -- expected: WITH CHECK refused the row, nothing committed.
  END;

  BEGIN
    UPDATE tenants SET id = fresh_update_id WHERE id = tenant_a;
    RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: UPDATE of its own row to a non-A0 id succeeded (visible under USING, should be refused by WITH CHECK)';
  EXCEPTION
    WHEN insufficient_privilege THEN
      IF SQLERRM NOT LIKE '%row-level security policy for table "tenants"%' THEN
        RAISE EXCEPTION '[E-RLS-TENANTS-SEED] scope A0: UPDATE raised insufficient_privilege, but not an RLS refusal on tenants: %', SQLERRM;
      END IF;
      NULL; -- expected.
  END;
END $$;

-- =====================================================================
-- Block 2: Tenant A → exactly 1 row visible per discovered table.
-- Accumulator pattern (RAISE NOTICE per failing table, RAISE EXCEPTION at end)
-- so a multi-table predicate regression surfaces ALL offending tables in one
-- CI run instead of one per push.
-- =====================================================================
DO $$
DECLARE
  t text;
  n bigint;
  failures int := 0;
  tenant_a constant uuid := '00000000-0000-0000-0000-0000000000A0';
BEGIN
  -- Ensure NOTICE lines are not suppressed by a future PGOPTIONS=-c
  -- client_min_messages=WARNING invocation.
  SET LOCAL client_min_messages = 'NOTICE';

  -- Defensive prelude: bypass must NOT be on entering Block 2.
  ASSERT current_setting('app.bypass_rls', true) IS NULL
      OR current_setting('app.bypass_rls', true) = '',
    'pre-Block-2: app.bypass_rls must be unset';

  SET LOCAL app.tenant_id = '00000000-0000-0000-0000-0000000000A0';

  -- Defensive ASSERT confirming the GUC took effect — catches a hypothetical
  -- runtime regression in SET LOCAL semantics before per-table assertions run.
  ASSERT current_setting('app.tenant_id', true) = '00000000-0000-0000-0000-0000000000A0',
    'pre-Block-2: SET LOCAL app.tenant_id failed';

  FOR t IN
    SELECT c.relname
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
    ORDER BY c.relname
  LOOP
    -- Defensive identifier regex (belt-and-suspenders for SQL injection — `t`
    -- comes from pg_class which is trusted, but %I + this regex make the
    -- safety property local and obvious).
    ASSERT t ~ '^[a-z_][a-z0-9_]*$',
      format('table name failed regex: %L', t);

    -- %I quotes the identifier safely; never widen to %s for table names.
    EXECUTE format('SELECT count(*) FROM %I', t) INTO n;

    IF n <> 1 THEN
      RAISE NOTICE 'FAIL table=% block=verify-A tenant=A expected=1 got=% — likely cause: policy bug (cross-tenant leak). Coverage already confirmed exactly 1 row in DB.',
        t, n;
      failures := failures + 1;
    END IF;
  END LOOP;

  IF failures > 0 THEN
    RAISE EXCEPTION '[E-RLS-COUNT-A] Block 2 (tenant A): % tables failed — see NOTICE lines above', failures;
  END IF;
END $$;

-- =====================================================================
-- Block 3: Tenant B → exactly 1 row visible per discovered table.
-- Mirror of Block 2 with tenant B's UUID and error code [E-RLS-COUNT-B].
-- =====================================================================
DO $$
DECLARE
  t text;
  n bigint;
  failures int := 0;
  tenant_b constant uuid := '00000000-0000-0000-0000-0000000000B0';
BEGIN
  SET LOCAL client_min_messages = 'NOTICE';

  ASSERT current_setting('app.bypass_rls', true) IS NULL
      OR current_setting('app.bypass_rls', true) = '',
    'pre-Block-3: app.bypass_rls must be unset';

  SET LOCAL app.tenant_id = '00000000-0000-0000-0000-0000000000B0';

  ASSERT current_setting('app.tenant_id', true) = '00000000-0000-0000-0000-0000000000B0',
    'pre-Block-3: SET LOCAL app.tenant_id failed';

  FOR t IN
    SELECT c.relname
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
    ORDER BY c.relname
  LOOP
    ASSERT t ~ '^[a-z_][a-z0-9_]*$',
      format('table name failed regex: %L', t);

    EXECUTE format('SELECT count(*) FROM %I', t) INTO n;

    IF n <> 1 THEN
      RAISE NOTICE 'FAIL table=% block=verify-B tenant=B expected=1 got=% — likely cause: policy bug (cross-tenant leak). Coverage already confirmed exactly 1 row in DB.',
        t, n;
      failures := failures + 1;
    END IF;
  END LOOP;

  IF failures > 0 THEN
    RAISE EXCEPTION '[E-RLS-COUNT-B] Block 3 (tenant B): % tables failed — see NOTICE lines above', failures;
  END IF;
END $$;

-- =====================================================================
-- Block 4: Bypass-channel sanity. With app.bypass_rls=on AND app.tenant_id
-- reset, the OR-bypass clause in each policy must admit BOTH seeded rows
-- (3 for mcp_clients: A + B + NULL).
--
-- NOTE: app.bypass_rls is a soft GUC. SQL-level access to a passwd_app session
-- can SET it to 'on' and defeat RLS. RLS is one layer; do not rely on it as
-- the sole tenant boundary. Hardening tracked as a follow-up issue.
-- =====================================================================
DO $$
DECLARE
  t text;
  n bigint;
  expected bigint;
  filter_clause text;
  failures int := 0;
  tenant_a constant uuid := '00000000-0000-0000-0000-0000000000A0';
  tenant_b constant uuid := '00000000-0000-0000-0000-0000000000B0';
  -- Cannot use `RESET app.tenant_id`: Postgres custom-GUC quirk — once SET in
  -- a session, current_setting returns '' rather than NULL even after RESET,
  -- and the tenant branch's `''::uuid` errors whenever it is evaluated (since
  -- 20261019000000 only when the bypass branch is false). The nil sentinel
  -- parses cleanly and matches no real tenant_id.
  nil_sentinel constant uuid := '00000000-0000-0000-0000-000000000000';
  bypass_table_list text;
BEGIN
  SET LOCAL client_min_messages = 'NOTICE';

  -- #911: every policy's bypass branch checks app.bypass_tables membership
  -- before admitting (#921: an ungranted table is refused, after the WARNING).
  -- Grant every discovered table up front so this block's "both seeded rows
  -- visible" assertions test the OR-bypass clause itself, not the refusal —
  -- and so it raises no rls_bypass_not_granted WARNING (the withheld-table
  -- block right after this one covers the ungranted case deliberately).
  SELECT string_agg(c.relname, ',' ORDER BY c.relname) INTO bypass_table_list
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN information_schema.columns col
    ON col.table_schema = n.nspname
   AND col.table_name = c.relname
   AND col.column_name = 'tenant_id'
  WHERE n.nspname = 'public'
    AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
    AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\');

  SET LOCAL app.tenant_id = '00000000-0000-0000-0000-000000000000';
  SET LOCAL app.bypass_rls = 'on';
  PERFORM set_config('app.bypass_tables', bypass_table_list, true);

  ASSERT current_setting('app.tenant_id', true) = '00000000-0000-0000-0000-000000000000',
    'pre-Block-4: SET LOCAL app.tenant_id (nil sentinel) failed';
  ASSERT current_setting('app.bypass_rls', true) = 'on',
    'pre-Block-4: SET LOCAL app.bypass_rls failed';

  -- Marker for scripts/rls-verify-run.sh: no rls_bypass_not_granted WARNING
  -- is expected between this and the block-4-end marker below.
  RAISE NOTICE 'RLS-MARKER:block=4-start';

  FOR t IN
    SELECT c.relname
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname
     AND col.table_name = c.relname
     AND col.column_name = 'tenant_id'
    WHERE n.nspname = 'public'
      AND c.relname <> 'tenants' -- tenant_id-keyed; tenants has its own policy, verified in Block 1b/1c
      AND (p.polname = 'tenant_isolation' OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\')
    ORDER BY c.relname
  LOOP
    ASSERT t ~ '^[a-z_][a-z0-9_]*$',
      format('table name failed regex: %L', t);

    expected := CASE t WHEN 'mcp_clients' THEN 3 ELSE 2 END;

    -- filter_clause is inlined into the outer format() via %s. Only safe
    -- because the inputs are PL/pgSQL constants (tenant_a/tenant_b UUIDs);
    -- never widen this to interpolate user input.
    filter_clause := CASE t
      WHEN 'mcp_clients' THEN format(
        'tenant_id IN (%L::uuid, %L::uuid) OR tenant_id IS NULL',
        tenant_a, tenant_b)
      ELSE format(
        'tenant_id IN (%L::uuid, %L::uuid)',
        tenant_a, tenant_b)
    END;

    EXECUTE format('SELECT count(*) FILTER (WHERE %s) FROM %I', filter_clause, t) INTO n;

    IF n <> expected THEN
      RAISE NOTICE 'FAIL table=% block=bypass expected=% got=% — likely cause: policy bypass clause regression (the OR app.bypass_rls=on branch was removed or weakened)',
        t, expected, n;
      failures := failures + 1;
    END IF;
  END LOOP;

  -- Defense-in-depth: assert the mcp_clients NULL-tenant row is visible
  -- under bypass. The filtered count above already requires it (3 = 2 named +
  -- 1 NULL), but an explicit NULL-only assertion catches a regression where
  -- the policy admits exactly 2 named rows + 1 spurious row from elsewhere.
  SELECT count(*) INTO n FROM mcp_clients WHERE tenant_id IS NULL;
  IF n <> 1 THEN
    RAISE NOTICE 'FAIL mcp_clients NULL-tenant row not visible under bypass — count=%', n;
    failures := failures + 1;
  END IF;

  -- Marker for scripts/rls-verify-run.sh: closes the "no WARNING expected"
  -- region opened by the block=4-start marker above.
  RAISE NOTICE 'RLS-MARKER:block=4-end';

  IF failures > 0 THEN
    RAISE EXCEPTION '[E-RLS-BYPASS] Block 4 (bypass): % failures — see NOTICE lines above', failures;
  END IF;
END $$;

-- =====================================================================
-- Block 4b: #921 grant boundary. With app.bypass_rls=on and a grant naming
-- every OTHER discovered table, a bypassed read of the table LEFT OUT must be
-- refused: SQLSTATE 42501 (insufficient_privilege) with the message
-- `RLS_BYPASS_NOT_GRANTED: <table>`. The WARNING naming the table is raised
-- first and still reaches the client. The RLS-MARKER lines let
-- scripts/rls-verify-run.sh (reading psql's combined stderr) attribute the
-- WARNING lines that follow each marker to the table whose grant was withheld
-- for that iteration — this block cannot read its own RAISE WARNING text
-- back, so attribution happens at the psql-output layer, not in SQL.
--
-- Each table runs in its own sub-block with an exception handler, so one
-- table's refusal does not end the loop. The handler's pass is exactly 42501
-- with this table's refusal message; no exception, or another 42501, raises
-- [E-RLS-REFUSAL]. Any other SQLSTATE propagates uncaught.
--
-- system_settings has no tenant_id (bypass-only policy, not named
-- `tenant_isolation`) so it is unioned in explicitly rather than discovered
-- through the naming convention the other blocks use.
--
-- tenants is NOT excluded here, unlike the tenant_id-keyed discovery queries
-- elsewhere in this file: tenants_tenant_isolation matches the
-- `%_tenant_isolation` naming convention directly, and this block's per-table
-- loop only does a bare row count (no tenant_id column needed), so tenants
-- falls into the same coverage as every other discovered table.
-- =====================================================================
DO $$
DECLARE
  all_tables text[];
  t text;
  n bigint;
  refused boolean;
  refusal_message text;
  plan_json text;
  nil_sentinel constant uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  SET LOCAL client_min_messages = 'NOTICE';

  SELECT array_agg(DISTINCT c.relname ORDER BY c.relname) INTO all_tables
  FROM pg_catalog.pg_policy p
  JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND (
      p.polname = 'tenant_isolation'
      OR p.polname LIKE '%\_tenant_isolation' ESCAPE '\'
      OR c.relname = 'system_settings'
    );

  PERFORM set_config('app.tenant_id', nil_sentinel::text, true);
  SET LOCAL app.bypass_rls = 'on';
  PERFORM set_config('app.bypass_tables', array_to_string(all_tables, ','), true);

  -- T3-11: must be seeded (scripts/rls-cross-tenant-seed.sql), or the refusal
  -- below would hold vacuously — a table with zero rows is never examined, so
  -- its policy never runs and nothing is refused either way.
  ASSERT (SELECT count(*) FROM system_settings) > 0,
    '[E-RLS-REPORT] system_settings has no seeded rows — scripts/rls-cross-tenant-seed.sql must insert at least one row';

  FOREACH t IN ARRAY all_tables LOOP
    ASSERT t ~ '^[a-z_][a-z0-9_]*$',
      format('table name failed regex: %L', t);

    -- Grant every OTHER table; withhold this one.
    PERFORM set_config('app.bypass_tables', array_to_string(array_remove(all_tables, t), ','), true);

    RAISE NOTICE 'RLS-MARKER:block=report table=%', t;

    refused := false;
    refusal_message := NULL;
    BEGIN
      EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
    EXCEPTION WHEN insufficient_privilege THEN
      refused := true;
      GET STACKED DIAGNOSTICS refusal_message = MESSAGE_TEXT;
    END;

    IF NOT refused THEN
      RAISE EXCEPTION '[E-RLS-REFUSAL] table=% was not refused under an enforced bypass without its own grant (enforcement regressed?)', t;
    END IF;
    IF refusal_message IS DISTINCT FROM ('RLS_BYPASS_NOT_GRANTED: ' || t) THEN
      RAISE EXCEPTION '[E-RLS-REFUSAL] table=% was refused with 42501 but not by the bypass check: %', t, refusal_message;
    END IF;

    -- Restore the full grant before the next iteration's marker, so only the
    -- table named in that iteration's marker is ever ungranted.
    PERFORM set_config('app.bypass_tables', array_to_string(all_tables, ','), true);
  END LOOP;

  RAISE NOTICE 'RLS-MARKER:block=report-end';

  -- #911 (RP3-6): the bypass check is a scalar sub-SELECT so the planner
  -- materializes it once per statement (an InitPlan), not once per row (a
  -- SubPlan). A per-row re-evaluation would defeat the function's
  -- STABLE/PARALLEL SAFE cost assumptions and silently regress every
  -- bypassed read's performance.
  SET LOCAL app.bypass_tables = 'sessions';

  EXECUTE 'EXPLAIN (FORMAT JSON) SELECT count(*) FROM sessions' INTO plan_json;

  ASSERT plan_json ~ '"Parent Relationship"\s*:\s*"InitPlan"',
    format('[E-RLS-INITPLAN] expected an InitPlan for the bypass check, found none. Plan: %s', plan_json);
  ASSERT plan_json !~ '"Parent Relationship"\s*:\s*"SubPlan"',
    format('[E-RLS-INITPLAN] expected no per-row SubPlan for the bypass check, found one. Plan: %s', plan_json);
END $$;

-- =====================================================================
-- Block 5: Cleanup. Defensive no-op safety net — SET LOCAL from prior blocks
-- is already discarded at the transaction boundary; this block makes the
-- intent explicit and harmless if a future maintainer changes prior blocks
-- to non-LOCAL SET.
-- =====================================================================
DO $$
BEGIN
  RESET app.bypass_rls;
  RESET app.tenant_id;
  RESET app.bypass_tables;
END $$;
