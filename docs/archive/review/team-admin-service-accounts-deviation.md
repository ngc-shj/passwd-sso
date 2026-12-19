# Coding Deviation Log: team-admin-service-accounts

## B1
- **D-B1-1 (team-gone skip is defensive only):**
  - The plan's red-proof "remove the team-gone skip and the reason becomes order-dependent" could not be produced.
  - With the skip removed, a team delete still records only `SA_UNBOUND`, in both forced FK firing orders.
  - The FK cascade's queued AFTER triggers run after both ON DELETE actions, by which point `team_id` is already NULL, so the team trigger matches no token.
  - The skip is kept as defence in depth. The test pins the outcome, `SA_UNBOUND` only, in both orders.
- **D-B1-2 (`CONTAINMENT` → `TENANT` refused):** the `deactivated_via` trigger refuses moves that are not stricter, `CONTAINMENT` → `TENANT` included. B3's tenant PUT `isActive: false` on an inactive SA must therefore stamp `TENANT` only when the current source is NULL or `TEAM`.
- **D-B1-3 (GUC literal in the migration):** `app.member_departure_users` also appears in this migration's header comment and trigger bodies. B2's literal gate must allow this migration file.
- **D-B1-4 (side-fixes demanded by gates):**
  - `bootstrap-rds-roles.mjs` gets `ROUTINE_EXECUTE` entries for the two role functions;
  - `bearer-passkey-gate-manifest.json` gets an `sqlObjects` entry for the migration.
- **D-B1-5 (not run locally):**
  - Pre-pr's "rls-cross-tenant SQL parse" step runs against the shared dev DB, which does not have this migration. The dev DB is shared with the live instance and was not migrated.
  - Instead, Block 1 of the verify SQL was run as `passwd_app` on a scratch DB, and it goes red when one allowlist line is removed.
  - `check:rls-grant-evidence` needs CI's evidence file.
