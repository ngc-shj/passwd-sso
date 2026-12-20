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

## B3
- **D-B3-1 (tenant PUT lock follows C8, not C3's wording):** C3 says the tenant PUT takes `lockFootholdWriter` "unless the PUT is a pure deactivation"; C8's edit row says "when the body has `isActive: true` (as today)". C8 is the per-operation spec, so `tenantUpdateServiceAccount` locks on `isActive: true` exactly as before (a plain rename stays unlocked). The class is still re-read under `lockServiceAccount(…, "update")` and a change answers 409 `SA_STATE_CHANGED`, on both surfaces.
- **D-B3-2 (a tenant `isActive: false` on an inactive SA is an edit):** by C5's classification only active→inactive with unchanged fields is a deactivation, so this PUT classifies as an edit. On the tenant surface it therefore takes no lock (no `isActive: true`) and stamps `TENANT` only from NULL or `TEAM` (D-B1-2). On the team surface it is policy-gated and never writes `deactivated_via` (no laundering).
- **D-B3-3 (lock-timeout mapping):** a bounded wait that runs out inside `lockTeamServiceAccountWriter` — on the team row or on the actor's `team_members` row — throws `TeamRotationInProgressError`, which `footholdWriteErrorResponse` already answers as `TEAM_BUSY` (409 with Retry-After). `serviceAccountWriteErrorResponse` (`src/lib/http/service-account-response.ts`) composes it with the `TeamSaWriterRefused` (403, `SA_TEAM_MANAGEMENT_DISABLED` / `SA_TEAM_KEY_REQUIRED` / `FORBIDDEN`) and `ServiceAccountRefusal` mappings; no new status.
- **D-B3-4 (footprint counts self-service requests too):** the footprint select counts TENANT tokens, `accessRequests` and `selfServiceAccessRequests` (`requester_service_account_id`), so a JIT request the SA filed for itself is a footprint even if its target differs.
- **D-B3-5 (team token pre-lock re-check):** the team token POST also takes `lockServiceAccount(…, "share")` after C3 and refuses an SA that became inactive or left the scope (`SA_INACTIVE` / 404). The tenant token POST is unchanged (pre-read only).
- **D-B3-6 (step-up client exemptions are temporary):** the seven team step-up ids have no UI caller until B4. `check-step-up-client-coverage.sh` requires a client marker or an exemption, so they are in `stepup-client-exempt.txt` marked TEMPORARY; B4 must remove those seven lines when it adds the callers. The tenant create's client handling (`service-account-post` in `handleCreate`) is done here, since B3 adds its server step-up.
- **D-B3-7 (collection GET unchanged):** `/api/teams/[teamId]/service-accounts` (the grant dialog's source) already used `saListWhere` (B2), and both `sa-grants` routes were settled in B2 (D-B2-3). It keeps `requireTeamPermission` and its response; it does not adopt `resolveTeamServiceAccountScope`'s D3 tenant-row check, which would change who may open the grant dialog.
- **D-B3-8 (side-fixes demanded by gates or tests):**
  - `ApiErrors` en/ja messages for the five new codes (the i18n coverage test requires one per `API_ERROR` key); the full C6 copy stays B4's.
  - `apiPath` team helpers (the step-up manifest's path tokens) and their `api-path.test.ts` cells.
  - `EXPECTED_LIMITER_COUNT` 77 → 78 in `check-fail-closed-routes-have-test.sh`.
  - JIT approve counts token slots with `activeTokenCount` (C2 names it as the third slot site).
- **D-B3-9 (left to B5):** the C3 races, no-deadlock cells, the C5 cap race, the `pg_locks`-observed `SA_STATE_CHANGED` and footprint races, and the C7 "none when the lock refuses" outbox cell need concurrent connections; B3's integration file covers the single-connection D1/D2/D5/FR3/FR4/FR6 rows through the real routes.
- **D-B3-10 (scope resolver split):** C2 has `resolveTeamServiceAccountScope(req, teamId)` doing the session, `requireTeamPermission` and D3 checks. `team-route-auth-reach.test.ts` requires every team handler to call `requireTeamPermission` itself, so each handler does the 401 and `requireTeamPermission(…, TEAM_UPDATE, req)` inline, and `resolveTeamServiceAccountScope(actorUserId, teamId)` (`src/lib/team/team-service-account-scope.ts`) does D3 and the team's tenant only. Widening the reach gate to accept a wrapper was rejected: it binds to names and would accept any function so named.
- **D-B3-11 (bearer-passkey manifest):** the six service-layer functions whose token `where` comes from the scope helpers (or whose SA `data` is built by `updateDataOf`) are classified `opaque-where` in `bearer-passkey-gate-manifest.json`. `mintSaToken` names its digest `digest`, and the create writes `tokenHash: values.minted.digest` inside the create's own data literal, so the digest key stays placed in a write rather than floating.
- **D-B3-12 (pre-pr static, two known reds):** "rls-cross-tenant SQL parse" is D-B1-5 (the shared dev DB lacks the migration). "security-matrices drift" compares `docs/security/route-policy-matrix.md` against git: the file is regenerated (`npm run generate:security-matrices`, the five new team routes) and the check passes once it is committed with the batch.

## B4
- **D-B4-1 (scope prop shape):** C6 writes `ServiceAccountCard scope={{ teamId }}`. The prop is a tagged union, `{ kind: "tenant" } | { kind: "team"; teamId }` (`src/components/settings/developer/service-account-scope.ts`), defaulting to tenant, so the tenant page and its E2E selectors are unchanged and every branch names its surface. The key panel takes the same prop plus `canChange`.
- **D-B4-2 (team PUT sends changed fields only):** the team route classifies a PUT by what it changes (C5). Sending the unchanged name or a trimmed/normalized description would turn a policy-off deactivation into a policy-gated edit, so the team card sends only the fields that differ from the listed SA. The tenant card's body is unchanged.
- **D-B4-3 (row actions as a component):** the per-SA edit/delete controls, duplicated between the active and inactive rows, now render through one module-level `ServiceAccountRowActions`. Replacing the inline blocks with a render-time closure call made the React Compiler's `react-hooks/purity` rule report `Date.now` in `openTokenCreate` (an event handler), which HEAD did not report; a component, the idiom `api-key-manager.tsx` uses, lints clean. The icon-only edit and delete buttons gained `aria-label`s (`editServiceAccount` / `deleteServiceAccount`, existing keys); the E2E row selector (`name: SA_NAME`) is unaffected.
- **D-B4-4 (refusal messages on both surfaces):** `SA_TEAM_MANAGEMENT_DISABLED`, `SA_TEAM_KEY_REQUIRED`, `SA_TENANT_FOOTPRINT`, `SA_TENANT_DEACTIVATED`, `SA_STATE_CHANGED` and `TEAM_BUSY` are shown with their ApiErrors message by every card mutation (allow-listed like `tokenMintApiErrorKey`). On the tenant surface this changes one behaviour: an edit answered 409 `SA_STATE_CHANGED` / `TEAM_BUSY` no longer shows "name already exists". `SA_TEAM_MANAGEMENT_DISABLED` also reloads the list, so the card drops to the containment view.
- **D-B4-5 (tenant creator copy kept):** the TENANT-issued creator note keeps its existing key and wording ("no longer has access to manage it in this tenant"), which says what C6 asks; the TEAM-issued note is the new `tokenCreatorUnauthorizedTeam`.
- **D-B4-6 (reasons shown in the row and the dialog):** a footprint is stated in the row and disables the delete trigger (with a `title`); a reactivation refusal (footprint, `TENANT`/NULL, `CONTAINMENT`) is stated in the row and disables the edit dialog's active switch. While the policy is off, the notice replaces the create button, delete and token create are hidden, the edit dialog locks name and description and is offered only for active SAs, and the key panel shows the registered key without paste/register/clear.
- **D-B4-7 (team audit page, pre-existing gap not changed):** the team audit-log page's `ACTION_GROUPS` now include `SERVICE_ACCOUNT`, but it still omits `FOLDER`, `HISTORY`, `SCIM` and `WEBHOOK`, which `AUDIT_ACTION_GROUPS_TEAM` has. That predates this plan and is outside B4's scope; recorded for the caller.
- **D-B4-8 (step-up exemptions):** the seven TEMPORARY lines from D-B3-6 are removed; each team id now has a client marker on its own call site (card: create, PUT, DELETE, token POST, token DELETE; key panel: PUT, DELETE), and `check-step-up-client-coverage.sh` passes.

## B5
- **D-B5-1 (C5 race: the tenant key is the serialiser):**
  - `assertActivationCaps` takes the tenant cap key before the team key. Two activations in one team therefore queue on the tenant key, so the second never waits on the team key.
  - The cell holds the tenant key on a blocker, sees both requests waiting on an advisory lock, and asserts exactly one commits (10 active).
  - Red-proof: with both advisory locks removed the cell fails. With only the team lock removed it stays green (10, not the plan's 11), because the tenant key already serialises the count. The team key is defence in depth, as in D-B1-1.
  - The two requests come from two team ADMINs. One actor's two requests serialise earlier, on their own credential lock (C3 step 5).
- **D-B5-2 (concurrent auth):** cells that run two users' requests at once answer `auth()` from an `AsyncLocalStorage` the cell enters per request (`await vi.hoisted(async …)`). A shared `mockResolvedValue` would hand both requests the last user.
- **D-B5-3 (D3, a session tenant other than the team's):**
  - A user has one active tenant row (`tenant_members_one_active_per_user`). `sessions.tenant_id` follows `users.tenant_id`, and the team writer reads the session row under the team's tenant RLS (`isSessionRowLive`).
  - So a write whose session names another tenant answers 401. A write that passes D3 always has its session in the team's tenant.
  - The "opposite policies" cell is therefore built from the actor's departed row in a second tenant whose policy is the opposite: 403 `SA_TEAM_MANAGEMENT_DISABLED` / 201 follow the team's tenant only.
  - The guest cell (no row in the team's tenant) refuses 403. Its allow pair moves the user to the team's tenant: the row, `users.tenant_id` and a new session.
- **D-B5-4 (red-proofs that stay green, by design):**
  - D3: the resolver's `holdsTenantRow` check alone. C3 step 1 refuses the same actor, and with both removed the cell fails.
  - C4 unbound: the adjudicator's `teamId === null` check alone. The team-role lookup then finds no membership and still refuses (`TEAM_ROLE`).
  - Returned-member cell: a trigger skip on a persisted `tenant_member_departures` row. `departFromTenant` writes no such row (C9: no departure record on paths that write none). The cell is red under the team trigger being off.
  - No-deadlock cells are a property check (several concurrent pairs, none rejected or 5xx), not red-provable deterministically.
  - "Policy off keeps a TEAM token working" is an allow cell: nothing in the validator reads the policy to mutate.
- **D-B5-5 (C9 writer cells):**
  - The directory-sync engine changes no `role` or `deactivated_at` itself (only `lastScimSyncedAt`); its departures go through `departFromTenant`, covered by the library's directory-sync cell.
  - members POST, the invitation accept upsert and `rejectScimPending` only touch rows that were inactive. They are no-revoke cells, seeded with an unrevoked token on that inactive row. Each has a positive control in the same cell, as do the ownership transfer, the tenant owner assignment, rotate-key, confirm-key and `executeVaultReset`.
- **D-B5-6 (side-fixes):**
  - The raw NULL-creator seeders (`service-account-tenant-fk`, `tenant-member-passkey-revoke`, `member-foothold-departure`, `scripts/rls-cross-tenant-seed.sql`) name `creator_unrecorded = false` explicitly: their tokens are post-boundary NULL creators.
  - The I1 `sa-grants` cells live in `service-account-grant-routes.integration.test.ts`, beside that file's grant fixtures.
- **D-B4-7 resolved:** the team audit-log page derives its action groups from `AUDIT_ACTION_GROUPS_TEAM`, labelled by `AUDIT_ACTION_GROUP_LABEL`, so FOLDER, HISTORY, SCIM and WEBHOOK are offered. The unit test pins parity with `AUDIT_ACTION_GROUPS_TEAM` and a label in en and ja for each group. The group order now follows `AUDIT_ACTION_GROUPS_TEAM`.
- **D-B5-7 (E2E):**
  - The actor (`teamMember`, a tenant MEMBER) is seeded as team ADMIN with `key_distributed = false` on a team the spec creates through the UI. The team OWNER's unlock then distributes the key through the production pending-key distribution.
  - New DB helpers in `e2e/helpers/team.ts` (`teamIdBySlug`, `isTeamKeyDistributed`, `setTeamServiceAccountManagement`), with unit tests.
  - The spec was type-checked, linted and listed (6 tests) but not run locally: `:3000` and `:3001` are taken by running servers, and the E2E database was not migrated in this session. Its first run is CI's E2E job.
- **D-B5-8 (pre-pr static):**
  - "rls-cross-tenant SQL parse" is D-B1-5.
  - "Manual-test artifact gate (R35 Tier-1)" diffs `main...HEAD`, so it sees the manual-test document only once it is committed with the batch.
