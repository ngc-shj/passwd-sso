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

## B2
- **D-B2-1 (containment's "live" SA):** the widened filter takes the member's SAs whatever `is_active`, except those already `deactivated_via = CONTAINMENT`. Taking those too would keep `remaining` above zero after every containment and list contained SAs in the preview forever. A CONTAINMENT-stamped SA had its tokens revoked when it was stamped, and only a tenant reactivation (which clears the source) makes it live again.
- **D-B2-2 (where the GUC literal lives):** check-bypass-rls's writer rule allows `set_config` only in `tenant-rls.ts` and `tenant-rls-grants.ts`. So the read/write primitives (`readMemberDepartureMark`, `writeMemberDepartureMark`) live in the grants module, and `withMemberDepartureMark` (`src/lib/team/member-departure-mark.ts`) calls them. Rule 9 allows the literal in the grants module, the trigger migration, the gate itself and test code, and pins the primitives' callers to the helper's module.
- **D-B2-3 (sa-grants "relation filters"):** both `sa-grants` routes hold a relation SELECT onto `serviceAccount`, not a `where` filter. A select chooses no rows. The gate covers filters in a `where` tree, so nothing was migrated there. Adding a filter would change which grants the response lists.
- **D-B2-4 (self-test coverage set):** `check-gate-selftest-coverage.sh` derives its member set from `ls scripts/checks`. The two new self-tests satisfy it, so that script needed no edit.
- **D-B2-5 (is_local red-proof):** while the helper restores the mark on success, `is_local = false` cannot be seen. The transaction-local cell therefore also leaves a mark unrestored: its callback throws, the caller catches the error, and the transaction commits.
- **D-B2-6 (adjudicator team read):** it reads `teamId IN … AND userId IN …`, not an `OR` of pairs. check-bypass-rls cannot read a spread `OR`, so the validator's relation reach would become unknown.
- **D-B2-7 (validator select):** the select is written inline, and the read is typed by `SaTokenValidateRow`. A shared `const` select makes check-bypass-rls's relation reach unknown, and the cursor-pagination gate refuses a `satisfies` const.
- **D-B2-8 (extra containment output):** `ContainedCounts.serviceAccounts.alreadyInactive` and the revoke-all row's `serviceAccountsAlreadyInactive` count the stamped already-inactive SAs.
- **D-B2-9 (left to B3/B5):** the containment cell's "a later team reactivate is refused" needs the team PUT (B3). The C3 races and no-deadlock cells are B5's. The C4 "deleted creator" cell is a NULL creator, which is what the FK's SET NULL leaves.
- **D-B2-10 (not run locally):** `check:rls-grant-evidence` for the widened `SERVICE_ACCOUNT_TOKEN_VALIDATE` grant needs CI's evidence file.
