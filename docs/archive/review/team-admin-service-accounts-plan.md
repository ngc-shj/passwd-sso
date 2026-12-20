# Plan: team-admin-service-accounts

## Project context

- Type: `web app`
- Test infrastructure: `unit + integration + E2E + CI/CD`
- Verification environment constraints:
  - **E1** — The live `:3000` instance shares the dev DB. Manual tests use the `:3001` dev server (tailnet) with throwaway tenants, teams and SAs.
  - **E2** — E2E runs locally against a throwaway `:3002` dev server and the `passwd_sso_e2e` DB, from a detached worktree with its own `node_modules`. No outbox worker drains that DB locally, so the teardown's `audit_outbox` delete fails; results are unaffected. CI runs the same spec on its own stack.

## Objective

A service account (SA) can be bound to one team, and that team's key-holding OWNER/ADMIN decide which entries it may read (per-entry grants, PR `#1115`). Creating the SA, issuing its tokens and registering its key still need a tenant OWNER/ADMIN (`SERVICE_ACCOUNT_MANAGE`).

This plan lets a team OWNER/ADMIN manage their own team's SAs while a tenant policy allows it. It also closes the gap that makes this unsafe today: an SA token stays valid after its creator loses the authority that issued it.

## Owner decisions

From plan review round 1 (2026-12-19):
- **D1** — Team-surface reactivation and deletion are allowed only for an SA with no tenant footprint (C5). Deactivation is allowed for every SA bound to the team.
- **D2** — Team-surface public-key PUT/DELETE requires the actor to hold the current team key.
- **D3** — Cross-tenant team admins are not admitted. The actor must be an active member of the team's tenant, and only that tenant's policy counts.
- **D4** — While the policy is off, the team surface keeps the containment actions (deactivate, token revoke). A token whose creator is unknown is refused, except tokens that predate creator recording.

From plan review round 2 (2026-12-20):
- **D5** — Record who deactivated an SA. The team surface may reactivate only an SA the team surface deactivated.
- **D6** — Revoke tokens durably when their creator loses the issuing authority, in the same transaction as the change. Re-promotion does not revive them.

## Requirements

Functional
- **FR1** New tenant policy `allowTeamServiceAccountManagement` (default `false`), edited on the machine-identity token policy page and audited in `POLICY_UPDATE` metadata. The page states what "off" leaves available (FR6).
- **FR2** While the policy is on, a team member holding `TEAM_UPDATE` who is an active member of the team's tenant (D3) can act on SAs whose `teamId` is that team:
  - create (always bound to the team);
  - list and view;
  - edit name and description;
  - deactivate, and reactivate (D1, D5);
  - delete (D1);
  - issue, list and revoke tokens;
  - register and clear the public key (D2).
- **FR3** On the team surface, an SA bound to another team or to none answers 404, as a missing one does. So does a token that is not on the addressed SA.
- **FR4** Team-issued tokens carry at most `vault:status` and `grants:read`. `access-request:create` stays tenant-issued, for two reasons:
  - JIT requests land in the tenant admins' approval queue;
  - the JIT self-approval guard is keyed on the SA's creator.
- **FR5** Caps on active SAs, applied whenever an SA becomes active (create, or the inactive→active transition) on both surfaces:
  - `MAX_SERVICE_ACCOUNTS_PER_TEAM = 10` per team;
  - the tenant cap of 50.
- **FR6** Policy off:
  - team-surface create, edit, reactivate, delete, token issue and key change answer 403 `SA_TEAM_MANAGEMENT_DISABLED`;
  - list, view, deactivate and token revoke still work (D4), and this applies to every SA bound to the team, including tenant-created ones. The policy page and the release note say so;
  - existing SAs and tokens keep working, and tenant admins keep full control.
- **FR7** Token validity follows the issuer's authority, enforced twice:
  - durable revocation on authority loss (C9);
  - a validation-time check (C4).
- **FR8** A "Service accounts" page under team admin (OWNER/ADMIN, like its siblings). While the policy is off it shows a disabled notice and the containment-only view.
- **FR9** Both token lists show `issuedVia` and a creator status whose wording depends on it.

Non-functional
- **NFR1** Every team-surface mutation:
  - is step-up gated;
  - re-checks the actor's tenant row, team role, team key (where required), policy (where required), credentials and session under locks in the write transaction (C3).
- **NFR2** No lifecycle logic is duplicated between the tenant and team routes.
- **NFR3** The validation-time check adds a bounded number of unique-key point lookups.

## Technical approach

- **Shared service layer.** `src/lib/services/service-account-service.ts` holds the lifecycle logic, parameterized by a `ServiceAccountScope`:
  - `{ kind: "tenant", tenantId }`;
  - `{ kind: "team", tenantId, teamId }`, where `tenantId` always comes from the team row (D3).

  - **What is shared:** pure helpers. They validate, classify transitions, build predicates and data, and read counts.
  - **What is not shared:** the writes. Every write lives in a per-scope, per-operation exported function (`tenantCreateServiceAccount`, `teamCreateServiceAccount`, …). That function takes the route's transaction plus the lock inputs, and its first statement is its scope's lock:
    - tenant scope: `lockFootholdWriter`, or none for the cells C8 marks unlocked;
    - team scope: `lockTeamServiceAccountWriter`.
  - **Why:** `foothold-member-set.test.ts` is not flow-sensitive and looks for the lock in the write's own lexical function chain. A shared write body behind a conditional lock would therefore read as locked on both paths.
  - The route owns authentication, step-up and the response.
- **Team routes** live under `/api/teams/[teamId]/service-accounts/`:
  - `manage` (static segment): GET list, POST create;
  - `[saId]`: GET, PUT, DELETE;
  - `[saId]/tokens`: GET, POST;
  - `[saId]/tokens/[tokenId]`: DELETE;
  - `[saId]/public-key`: PUT, DELETE.

  The existing collection GET (the grant dialog's source) keeps its response and moves onto the C2 helpers.
- **Token issuer and creator state** are recorded on the token (C4):
  - durable revocation on authority loss is schema-enforced, by triggers (C9);
  - the validator and both token lists decide creator authority through one function (C4).
- **Policy** follows the `requireVaultTimeoutLogout` pattern through PATCH `/api/tenant/policy`.
- **UI:**
  - `ServiceAccountCard` and `ServiceAccountPublicKeyPanel` take a `scope` prop;
  - `useTenantTeamOptions({ enabled })` is not called in team mode;
  - each scope has its own `apiPath` helpers and step-up-marked call sites.

## Contracts

### C1 — Tenant policy `allowTeamServiceAccountManagement`

- Migration: `ALTER TABLE tenants ADD COLUMN allow_team_service_account_management BOOLEAN NOT NULL DEFAULT false`. It is additive, and old code never names the column.
- PATCH takes a boolean (400 otherwise); GET returns it.
- Acceptance:
  - the value is persisted and audited;
  - existing tenants default to `false`.
- Consumer-flow walkthroughs:
  - `TenantTokenPolicyCard` reads `{ allowTeamServiceAccountManagement }` for the switch.
  - `lockTeamServiceAccountWriter` (C3) reads the column `FOR SHARE` from the team's tenant's `tenants` row.
  - The team page reads `{ managementEnabled }` from the `manage` GET (C6).

### C2 — Team routes, scope and predicates

- `resolveTeamServiceAccountScope(req, teamId): Promise<{ actorUserId, scope } | NextResponse>`:
  - 401 when there is no session;
  - `requireTeamPermission(userId, teamId, TEAM_UPDATE, req)`, which gives 404 for a non-member and 403 without the permission;
  - takes the team's tenant from `withTeamTenantRls`;
  - 403 unless the actor has an active, not-departed tenant row there (D3).

  The policy is checked in C3, because list, view and containment stay open while it is off.
- Predicate helpers, typed per model in `src/lib/services/service-account-scope.ts`:
  - `saWhere(scope, id)` returns `Prisma.ServiceAccountWhereInput`: `{ id, tenantId }`, plus `teamId` in team scope;
  - `saWhereUnique(scope, id)` is the `WhereUniqueInput` form;
  - `saListWhere(scope)` filters lists;
  - `saTokenWhere(scope, saId, tokenId)` and `saTokenWhereUnique(scope, saId, tokenId)` give `{ id: tokenId, serviceAccountId: saId, serviceAccount: saWhere(scope, saId) }`;
  - `saTokenListWhere(scope, saId)` filters token lists;
  - `tenantActiveSaCount(tx, tenantId, excludeId?)` and `teamActiveSaCount(tx, tenantId, teamId, excludeId?)` are the cap counts;
  - `activeTokenCount(tx, scope, saId)` is the unrevoked, unexpired token count. It is the slot count at all three sites, re-derived with `git grep -n MAX_SA_TOKENS_PER_ACCOUNT -- src ':!*.test.*'`: the tenant token POST, the team token POST, and JIT approve.
  - `lockServiceAccount(tx, scope, id, mode: "update" | "share")` is the raw `SELECT … FROM service_accounts WHERE id = $1 AND tenant_id = $2 [AND team_id = $3] FOR UPDATE | FOR SHARE`. It replaces the public-key route's `lockAccount` (mode `update`) and the grant POST's `FOR SHARE` lock (mode `share`).
  - A relation filter on another model (`serviceAccount: { … }` in the `sa-grants` routes) uses `saWhere`.
- Invariants (app-enforced):
  - **I1:** every Prisma call on `serviceAccount` / `serviceAccountToken`, every relation filter onto `serviceAccount`, and every raw SQL over `service_accounts` / `service_account_tokens`, in the service layer and under `src/app/api/teams/**`, takes its predicate from a helper above.
    - The existing members this plan migrates:
      - the collection GET's `findMany({ where: { teamId, tenantId } })`;
      - the grant POST's raw `FOR SHARE` lock;
      - the relation filters in `passwords/[id]/sa-grants/route.ts` and `sa-grants/route.ts`.
    - The guard derives the rest by AST.
  - **I2:** the team create schema is `.strict()` with no `teamId`; the service sets `teamId = scope.teamId`.
  - **I3:** no update schema has `teamId`.
- Guard `scripts/checks/check-sa-scope-where.mjs` (AST):
  - a covered predicate must be a direct helper call;
  - spreads with sibling keys, aliases and other raw SQL are refused;
  - a committed self-test (`scripts/__tests__/check-sa-scope-where.test.mjs`) has pass and fail fixtures for:
    - a token lookup by bare `tokenId`;
    - a dropped `teamId`;
    - an inline relation filter;
    - a raw lock;
    - each migrated existing site;
  - it is wired into `scripts/pre-pr.sh` and the CI static-checks job.
- Control class:
  - the predicate is an enforceable boundary, adjudicated by the DB `WHERE`;
  - the guard is a fail-closed verification gate over its member set.

### C3 — Team write lock

- `lockTeamServiceAccountWriter(tx, req, { tenantId, teamId, actorId, requirePolicy, requireTeamKey })` throws `TeamSaWriterRefused(reason)`. The route maps it to 403, with `SA_TEAM_MANAGEMENT_DISABLED` / `SA_TEAM_KEY_REQUIRED` where they apply.
- It is the first statement of the service write function, before any `advisoryXactLock`. Every row lock comes before the credential lock, so no row read waits while the credential lock is held (`user-auth-serialization.ts`):
  1. `lockTenantRows(tx, tenantId, [actorId], "share")`; requires `holdsTenantAuthority(row, null)`.
  2. When `requireTeamKey`: `lockTeamsAgainstRotation(tx, [teamId])`.
  3. A raw `SELECT role, admitted_at, created_at, key_distributed FROM team_members WHERE team_id = $1 AND user_id = $2 AND deactivated_at IS NULL FOR SHARE`. It requires:
     - `hasTeamPermission(role, TEAM_UPDATE)`;
     - `!actorDepartedSinceAdmission`;
     - `key_distributed` when `requireTeamKey`, the predicate `approveScimPending` uses after the same rotation lock.
  4. When `requirePolicy`: `SELECT allow_team_service_account_management FROM tenants WHERE id = $1 FOR SHARE` must be `true`. This is a separate row (`tenants`) from step 1's `tenant_members`.
  5. `lockUsersAuthArtifacts(tx, [actorId], { bounded: true })` and `isSessionRowLive`.
- `lockFootholdWriter` is split into `lockFootholdRows` (step 1) and `lockFootholdCredentials` (step 5) without changing its behaviour. `lockFootholdWriter` stays as their composition for existing callers, and C3 calls the parts around steps 2 to 4. Both functions live in `src/lib/tenant/foothold-write-gate.ts`, the gate's one `GATE_MODULE`.
- Lock-order derivation:
  - the team-member writers listed in C9, including the member DELETE route, which locks the remover's tenant row and the team rows and then deletes the target's `team_members` and key rows before the target's credential lock;
  - `team-departure.ts`;
  - `scim-user-service.ts`;
  - the rotate-key route;
  - the policy PATCH, which UPDATEs `tenants`.

  With every row lock before the credential lock, C3 never holds the credential lock while waiting on a row. Phase 2 re-derives the order from these writers, and integration covers each one concurrently (Testing).
- `requirePolicy` per mutation:
  - true: create, edit, reactivate, delete, token POST, key PUT/DELETE;
  - false: deactivate, token DELETE.
- `requireTeamKey` is true only for key PUT/DELETE.
- Step-up:
  - every team-surface mutation carries a `// @stepup id:team-sa-…` marker, registered in `stepup-route-paths.json`;
  - the tenant create gains `service-account-post`, with client handling in `handleCreate`.
- **Lock set, by pre-read.** The lock is chosen before the row is locked. A PUT reads the SA (the C8 404 pre-read) and classifies its transition optimistically, then takes the lock for the stronger class:
  - team scope: `requirePolicy` is false only for a pure deactivation;
  - tenant scope: `lockFootholdWriter` is taken unless the PUT is a pure deactivation. This matches today's tenant PUT, which locks whenever the body has `isActive: true`.

  Under `lockServiceAccount(…, "update")` the transition is classified again. If the class changed, the PUT is refused with 409 `SA_STATE_CHANGED` and nothing is written. No lock is taken after the credential lock.
- `foothold-member-set.test.ts`:
  - `GATE` becomes a set of the two full locks only: `lockFootholdWriter` and `lockTeamServiceAccountWriter`. The parts are not gate names, so a write gated only by `lockFootholdRows` or only by `lockFootholdCredentials` is refused, and self-test fixtures pin both;
  - the moved writers are keyed at their service sites;
  - the existing tenant `WRITER_EXEMPT` entries for the unlocked cells (C8) move to the new keys as renames (one-for-one, same reason text);
  - no other exemption is added;
  - a self-test fixture refuses a team write without the lock.
- Control class: fail-closed verification gate.

### C4 — Token issuer, creator state, validation-time check

- Migration:
  - enum `SaTokenIssuer { TENANT, TEAM }`;
  - `service_account_tokens.issued_via "SaTokenIssuer" NOT NULL DEFAULT 'TENANT'`;
  - `service_account_tokens.creator_unrecorded BOOLEAN NOT NULL DEFAULT false`;
  - `service_account_tokens.revoked_reason "SaTokenRevokedReason"`, nullable. Values and the revokers that set them (re-derived with `git grep -n "revokedAt:\|revoked_at" -- src ':!*.test.*'`):
    - `MANUAL`: the tenant and the team token DELETE;
    - `CREATOR_DEPARTED`: `endCreatorFootholdsInTx`;
    - `CONTAINED`: both arms of `member-containment.ts`;
    - `CREATOR_AUTHORITY_LOST`: the C9 role triggers;
    - `SA_UNBOUND`: the C9 unbind trigger.

    Rows revoked before this migration stay NULL, and the UI shows them as "revoked".

    A BEFORE UPDATE trigger fills `MANUAL` when `revoked_at` goes from NULL to non-NULL without a reason. It fills rather than refuses because `migrate` runs before the services roll. During that window old pods keep revoking without setting a reason, and refusing would break their token DELETE, departure and containment.

    So that the fill only ever applies to old pods, a static AST check, `check-sa-token-revoke-reason.mjs`, requires every `serviceAccountToken` write whose data sets `revokedAt` to also set `revokedReason`.
    - It derives its member set by AST: `update`, `updateMany`, `updateManyAndReturn` and nested writes. It does not anchor on the list above.
    - It refuses `data` built in a variable, spreads, and raw `UPDATE service_account_tokens SET revoked_at`.
    - The C9 triggers are SQL, which it cannot see; the C9 integration cells pin their reasons.
    - It has a self-test with a fixture for each spelling, is listed in the `check-gate-selftest-coverage.sh` member set, and is wired into pre-pr and CI.
- Backfill, under the bypass pattern of `20261109162613`:
  `creator_unrecorded = true WHERE created_by_id IS NULL AND created_at < (SELECT finished_at FROM _prisma_migrations WHERE migration_name = '20261109162613_service_account_token_creator')`.
  - It RAISEs when that row is missing or its `finished_at` is NULL, and it logs the count (`RAISE NOTICE`).
  - A NULL creator after the boundary is refused: either the creator was deleted, or the token was minted by a not-yet-replaced old pod during that migration's rollout window (Owner-visible changes).
- Guard trigger `service_account_token_creator_unrecorded_guard`, created **after** the backfill in the same migration. A test pins the order from the migration text.
  - It refuses:
    - any INSERT with `creator_unrecorded = true`;
    - an UPDATE from `false` to `true`;
    - any change to `issued_via`.
  - It allows every other UPDATE, including revocation and the `lastUsedAt` write on a legacy row, and `true` → `false`.
- One adjudicator, `saTokenCreatorVerdicts(tx, tenantId, tokens)` (`src/lib/tenant/sa-token-creator-authority.ts`, import-safe for workers). Input per token: `{ createdById, createdAt, issuedVia, creatorUnrecorded, serviceAccount: { teamId } }`.
  - NULL creator: legacy (valid) when `creatorUnrecorded`; refused otherwise.
  - `TENANT`: `holdsTenantAuthority(row, SERVICE_ACCOUNT_MANAGE)` and `!departedSince(row, createdAt)`.
  - `TEAM`:
    - `teamId` non-null;
    - `holdsTenantAuthority(row, null)` and `!departedSince(row, createdAt)`;
    - an active membership in `teamId` whose role holds `TEAM_UPDATE`;
    - `COALESCE(admitted_at, created_at) <= token.createdAt`;
    - `!actorDepartedSinceAdmission`.
- Callers:
  - `validateServiceAccountToken`, inside its `withBypassRls(..., SERVICE_ACCOUNT_TOKEN_VALIDATE)`; the grant is widened to the read tables. Its callers, re-derived with `git grep -n "validateServiceAccountToken(" -- src ':!*.test.*'`, are `auth-or-token.ts` and `v1-auth.ts`.
  - The tenant tokens GET and the team tokens GET.
- A refused token gets the same response as a revoked one. It also:
  - logs `sa_token.creator_unauthorized` (token id and reason; no prefix or hash);
  - writes no audit row;
  - leaves `lastUsedAt` unchanged.

  With C9 in place, this check is the backstop for any authority loss a trigger does not see.
- The token-slot count stays unrevoked plus unexpired (`activeTokenCount`). C9 revokes the creator-lost tokens, so the slot rule needs no exclusion.
- NFR3: unique-key point lookups. On the dev DB, `EXPLAIN` shows an Index Scan on `tenant_members_tenant_id_user_id_key`, and `team_members @@unique([teamId, userId])` serves the team read. Phase 2 re-runs `EXPLAIN` on the seeded integration DB.
- Owner-visible behaviour change: an existing tenant-issued token whose creator no longer holds `SERVICE_ACCOUNT_MANAGE` stops working. So does a token whose creator user was deleted after creators began to be recorded.
- Control class: fail-closed verification gate.

### C5 — Caps, footprint, deactivation source, limits, names, scopes

- **Edit classification.** PUT is classified by transition, read under `lockServiceAccount(…, "update")`:
  - inactive→active: reactivate;
  - active→inactive with name and description unchanged: deactivate;
  - anything else: edit;
  - active→inactive together with other changes: edit (policy-gated).
- **Caps** apply to create and to reactivate only. They take the tenant key first (`advisoryXactLock(tx, tenantId)`), then `advisoryXactLock(tx, "team-sa-cap:" + teamId)`, and count with the SA itself excluded. Both surfaces apply them.
- **Tenant footprint (D1).** An SA has one when it has any TENANT token row (revoked or expired included) or any access request (any status).
  - It is read after `lockServiceAccount(…, "update")`. Token and access-request inserts take `FOR KEY SHARE` on the SA row and so serialize behind it.
  - Retention GC can remove those rows over time. That is accepted: the protected evidence is the rows that still exist.
- **Deactivation source (D5).** Column `service_accounts.deactivated_via "SaDeactivationSource"` (nullable; `TENANT`, `TEAM`, `CONTAINMENT`).
  - It is written only on the active→inactive transition:
    - the tenant PUT writes `TENANT`;
    - the team PUT writes `TEAM`;
    - `member-containment.ts` writes `CONTAINMENT`.

    These are the only deactivation writers, re-derived with `git grep -n "serviceAccount\.\(update\|updateMany\|updateManyAndReturn\)\|UPDATE service_accounts" -- src ':!*.test.*'`.
  - Schema enforcement, by one BEFORE UPDATE trigger that is rollout-safe because old code never names the column:
    - On inactive→active, it clears `deactivated_via`. Normalizing rather than refusing keeps the old tenant PUT working.
    - On inactive→inactive, it allows only a move to a stricter source, `TEAM` → `TENANT` → `CONTAINMENT` (NULL counts as `TENANT`).
    - It refuses any move to `TEAM` or to NULL while the SA stays inactive.
    - While the SA stays active, it forces the column to NULL.
  - A tenant PUT `isActive: false` on an already-inactive SA writes `TENANT`. This is a stricter move, which lets a tenant admin stop the team surface from reactivating a team-deactivated SA without containing or deleting it.
    - No API schema carries the field.
  - Containment stamps `CONTAINMENT` on the contained member's SAs even when they are already inactive, and revokes their tokens (`CONTAINED`). This is a stricter-source move, so the trigger allows it, and an earlier team deactivation cannot be reused to reactivate them.
    - Containment's SA filter (`saLive`, `isActive: true`) widens to the member's SAs whatever their state.
    - Already-inactive SAs are counted and audited separately (`alreadyInactive` in the per-SA audit metadata).
    - `listMemberContainment`'s preview uses the same widened filter, so preview and result agree. A test pins the agreement.
  - The team surface may reactivate only when the column is `TEAM`. An SA inactive before this migration, or deactivated by an old pod during rollout, has NULL, which counts as `TENANT`.
- **Reactivate and delete on the team surface** require no footprint, and reactivate also requires `deactivated_via = TEAM`. Otherwise the answer is 403 `SA_TENANT_FOOTPRINT` / `SA_TENANT_DEACTIVATED`.
- **Rate limits:**

  | Route | Key | Limit | Notes |
  |---|---|---|---|
  | team create | `rl:team_sa_create:${teamId}:${userId}` | 10/h | fail-closed; in `fail-closed-manifest.txt` with an `assertRedisFailClosed` test |
  | team token POST | `rl:team_sa_token:${teamId}:${userId}` | 20/h | fail-open, as the tenant token POST has no limiter |
  | key PUT/DELETE | `saPublicKeyLimiter` | existing | |
  | `manage` GET | `rl:team_sa_manage_read:${teamId}:${userId}` | 60/min | |
  | PUT, DELETE, token DELETE | none | — | matches the tenant routes |

- **Names** stay unique tenant-wide; a conflict gives `SA_NAME_CONFLICT`. A name's use being visible across the tenant is accepted.
- **Team token schema:** `.strict()`, with `scope: z.array(z.enum(SA_TEAM_TOKEN_ISSUABLE_SCOPES)).min(1)`; expiry is clamped by `tenant.saTokenMaxExpiryDays`.

### C6 — Team UI and responses

- `GET …/manage` returns `{ managementEnabled, serviceAccounts }`. Each service account is:
  `{ id, name, description, isActive, createdAt, createdBy: { name } | null, tokenCount, hasTenantFootprint, deactivatedVia }`.

  `hasTenantFootprint` comes from the same predicate as the C5 refusal, and the list and the refusal are tested against the same fixtures.
- `GET …/[saId]` returns:
  `{ id, name, description, isActive, createdAt, createdBy: { name } | null, ecdhPublicKey, ecdhPublicKeyFingerprint, ecdhPublicKeyRegisteredAt, resumableGrantCount, hasTenantFootprint, deactivatedVia }`.
- `GET …/[saId]/tokens` returns:
  `[{ id, name, prefix, scope, expiresAt, lastUsedAt, revokedAt, revokedReason, issuedVia, creatorAuthorized }]`.
  It carries no creator email and no hash. The tenant tokens GET gains `issuedVia` and `revokedReason`.
- New page `src/app/[locale]/admin/teams/[teamId]/service-accounts/page.tsx` mounts `ServiceAccountCard scope={{ teamId }}`:
  - the picker is hidden and the tenant teams fetch is disabled;
  - token scopes are limited to FR4;
  - with the policy off, only the notice and containment controls are shown;
  - reactivate and delete are disabled with the reason (D1, D5).
- The creator-status copy depends on `issuedVia`: "no longer manages service accounts in this tenant" / "no longer administers this team".
- Sidebar: `getTeamNavItems` gains "Service accounts". The nav-count tests are updated.
- Copy (en/ja):
  - the policy switch and its note (FR6);
  - the page title and description;
  - the disabled notice;
  - the refusal reasons;
  - the `issuedVia`, `revokedReason` and `deactivatedVia` labels;
  - the error codes `SA_TEAM_MANAGEMENT_DISABLED`, `SA_TENANT_FOOTPRINT`, `SA_TENANT_DEACTIVATED` and `SA_TEAM_KEY_REQUIRED`, registered in `API_ERROR`.

### C7 — Audit

- The team surface writes the existing `SERVICE_ACCOUNT_*` actions with `teamAuditBase`, inside the write transaction. The tenant surface keeps tenant scope and its current enqueue mode.
- `AUDIT_ACTION_GROUP.SERVICE_ACCOUNT` is added to `AUDIT_ACTION_GROUPS_TEAM`, apart from `MACHINE_ACCESS`. `TEAM_WEBHOOK_EVENT_GROUPS` gains it.

### C8 — Per-operation behaviour

The ordering follows the tenant routes as they are today.

| Operation | Order before the transaction | Lock (tenant / team) | Caps | Audit (tenant / team) |
|---|---|---|---|---|
| list | — | — | — | — |
| create | step-up | `lockFootholdWriter` / C3 policy | both | async / in-tx |
| view | 404 pre-read | — | — | — |
| edit | 404 pre-read, step-up | `lockFootholdWriter` when the body has `isActive: true` (as today) / C3 policy | — | async / in-tx |
| deactivate | 404 pre-read, step-up | none / C3 | — | async / in-tx |
| reactivate | 404 pre-read, step-up | `lockFootholdWriter` / C3 policy + D1 + D5 | both | async / in-tx |
| delete | 404 pre-read, step-up | none / C3 policy + D1 | — | async / in-tx |
| token list | 404 pre-read | — | — | — |
| token create | step-up, then SA pre-read (404, `SA_INACTIVE`) | `lockFootholdWriter` / C3 policy | slots | async / in-tx |
| token revoke | 404 pre-read, step-up, then `SA_TOKEN_ALREADY_REVOKED` | none / C3 | — | async / in-tx |
| key put | UUID check, step-up, limiter; 404 from the lock in-tx | `lockFootholdWriter` / C3 policy + key | — | in-tx / in-tx |
| key delete | UUID check, step-up, limiter; 404 from the lock in-tx | none / C3 policy + key | — | in-tx / in-tx |

- Edit, deactivate and reactivate are one PUT, classified by transition (C5). The lock set is chosen from the pre-read and re-checked under the row lock (C3; 409 `SA_STATE_CHANGED`). Delete and reactivate take `lockServiceAccount(…, "update")` before the footprint read.
- Response envelopes: the tenant surface is unchanged (a bare array for the list); the team surface uses `{ serviceAccounts }`.

### C9 — Durable revocation on authority loss (D6)

Each event has exactly one revoker, so every revoked token carries the audit trail and reason of the event that ended it.

- **Departure stays with `endCreatorFootholdsInTx`.** Tenant departure (`departFromTenant`, `departCreatedMembership`, `returnToTenant`, SCIM user removal) already revokes every token the departing user created, of either issuer, with per-token `SERVICE_ACCOUNT_TOKEN_REVOKE` audit rows. Gate rule 9 of `check-team-rotation-input-lock.mjs` pins that it runs.
  - It now also sets `CREATOR_DEPARTED`.
  - The role triggers skip departure transitions. A departure is identified by a transaction-local marker, so it is bound to this transaction, unlike a persisted row or a timestamp, which a concurrent transaction could also match.
    - A new helper `withMemberDepartureMark(tx: Prisma.TransactionClient, userIds, fn)` covers only its own membership writes:
      - it adds the batch to `app.member_departure_users`, a comma-separated list of lowercase uuids, transaction-local. It adds rather than overwrites, so nested or repeated calls compose;
      - it runs the departure helper's membership writes;
      - it restores the previous value after they succeed. When they throw, it rethrows the original error without touching the database: the transaction is aborted and discards the setting anyway, and a restore would fail with 25P02 and mask the error. A unit cell pins that a P2002 thrown inside comes out unchanged, and an integration cell pins that a departure hitting the bounded lock timeout inside the mark still returns its original error code.
    - The batch marked is exactly the set the helper transitions and will revoke (`transitioned`), not the requested ids. So a requested user who was already inactive, or an OWNER the helper excludes, is not marked.
    - It wraps the membership writes of `departFromTenant` and `departCreatedMembership`, and the SCIM user DELETE before its departure insert. All of these take batches, and directory sync calls several in one transaction.
    - `returnToTenant` needs no mark: it only reactivates rows, and an inactive old row never fires the trigger.
    - The triggers skip when `OLD.user_id = ANY(string_to_array(current_setting('app.member_departure_users', true), ',')::uuid[])`. The cast to uuid makes the comparison independent of case.
    - An unset or empty mark compares as "not marked": `NULL = ANY(…)` is NULL, and `string_to_array('', ',')` is `{}`. The C9 triggers are plain AFTER ROW triggers, never `DEFERRABLE` constraint triggers, because a deferred trigger would run after the mark is restored.
    - The literal `app.member_departure_users` may appear only in `withMemberDepartureMark` and in the trigger function. The check scans `src`, `scripts` and the migrations.
    - The helper may be called only from the departure paths named above, inside the same transaction callback as their membership writes. Its `TransactionClient` type keeps it out of autocommit, where the setting would last for one statement only.
    - No departure record is added to paths that write none today, because a record survives `returnToTenant` and would turn the returned member into a leftover.
    - The tenant trigger also skips when the tenant row is deactivated or deleted.
    - Gate rule 9 of `check-team-rotation-input-lock.mjs` is extended to cover the mark:
      - the membership writes of each departure path must sit inside `withMemberDepartureMark`;
      - the GUC literal must appear only where allowed;
      - the helper must be called only by the allowed callers.
    - Its self-test gets these fixtures:
      - a missing wrap;
      - a batch write outside the wrap;
      - the literal set elsewhere;
      - a call from a non-departure path.
  - Writers that remove a tenant row without the departure helper (for example `auth.ts`'s user-delete path) rely on C4.
- **Role trigger on `team_members`** (AFTER UPDATE OF `role`, `deactivated_at` / AFTER DELETE).
  - It fires when the old row was active and its role held `TEAM_UPDATE`, and the new row is deleted, deactivated, or has a role without `TEAM_UPDATE`.
  - It skips departures (above), and it skips when the parent `teams` row no longer exists, because a team delete is the unbind trigger's event.
  - It sets `revoked_at` and `CREATOR_AUTHORITY_LOST` on that user's unrevoked TEAM tokens on SAs with `team_id = OLD.team_id AND tenant_id = OLD.tenant_id`.
- **Role trigger on `tenant_members`** (AFTER UPDATE OF `role`).
  - It fires when the old row was active and held `SERVICE_ACCOUNT_MANAGE` and the new role does not.
  - It revokes that user's unrevoked TENANT tokens in `OLD.tenant_id` with `CREATOR_AUTHORITY_LOST`. Tokens in another tenant are untouched.
- **Unbind trigger on `service_accounts`** (AFTER UPDATE OF `team_id`, non-NULL → NULL, which includes the team-delete SetNull).
  - It revokes that SA's unrevoked TEAM tokens with `SA_UNBOUND`.
  - This covers team deletion whatever order the cascade and the SetNull run in. The team trigger's team-gone skip makes `SA_UNBOUND` the only reason recorded there.
- **Mechanics.** All three are `SECURITY INVOKER` with a pinned `search_path`.
  - Each sets `app.bypass_tables = 'service_account_tokens,service_accounts,teams'` and a named `app.bypass_purpose` for its statements, restoring the caller's settings afterwards (the `#1115` pattern).
  - Each filters explicitly by `tenant_id`. EXECUTE is revoked from PUBLIC.
  - They are registered in `[E-RLS-BYPASS-ROUTINE]` with that table list, so the caller's RLS context (any bypass list, or no tenant id) cannot make them miss rows. `check-migration-rls-dml.mjs` does not read trigger bodies, so the RLS-context integration cells are the check on this.
- **Role predicates live in SQL functions** the triggers call: `team_role_grants_team_update(role)` and `tenant_role_grants_sa_manage(role)`. They are the SQL twin of the TS role→permission maps, pinned in two ways:
  - integration calls the deployed functions for every `TEAM_ROLE` / `TENANT_ROLE` and compares them with `hasTeamPermission` / `hasTenantPermission`;
  - a behavioural matrix changes real member rows through every ordered pair (old → new, plus removal and deactivation) and asserts a revocation exactly when the TS permission held before and not after.
- **Writers it covers:** every UPDATE or DELETE on those tables, schema-enforced. The writers used in integration, re-derived with `git grep -n "teamMember\.\(update\|updateMany\|updateManyAndReturn\|upsert\|delete\|deleteMany\)\|tenantMember\.\(update\|updateMany\|upsert\|delete\|deleteMany\)\|\(UPDATE\|DELETE FROM\) \"\?\(team\|tenant\)_members" -- src ':!*.test.*'`:
  - role-changing or removing writers:
    - `members/[memberId]` PUT and DELETE;
    - `members` POST;
    - `teams/invitations/accept` (upsert);
    - `tenant/teams/[teamId]/owner`;
    - the `scim-group-service.ts` updates and deletes;
    - `scim-admission.ts` reject;
    - `directory-sync/engine.ts`;
    - `tenant/members/[userId]` PUT;
  - departure writers (no trigger revoke; `endCreatorFootholdsInTx` revokes): `team-departure.ts`, `scim-user-service.ts`;
  - writers that change neither `role` nor `deactivated_at`, kept as no-revoke controls: `rotate-key`, `vault-reset.ts`, `confirm-key`.
- Audit: the role change is audited by its writer, and each revoked token carries `revoked_reason`. Departure keeps its per-token audit rows.
- Control class: enforceable boundary (schema-enforced) for role loss and unbinding. Departure is covered by the gate-pinned helper. C4 is the backstop for every case.

## Testing strategy

**Unit, service and helpers**
- Helper shapes per scope, including `saTokenWhere` binding `serviceAccountId`.
- Create forces `teamId`.
- Edit classification by transition:
  - a rename of an active SA at the cap is allowed;
  - a policy-off deactivation that carries unchanged fields is allowed;
  - a policy-off deactivation that carries a rename is refused.
- Cap order and keys: a mutation-kill assertion on the team key and on the tenant key coming first.
- The team token schema refuses `access-request:create` and unknown scopes with 400, and writes no token row.

**Unit, routes**
- Team surface:
  - 401; 404 for a non-member; 403 for MEMBER;
  - 403 when the policy is off, on each policy-gated mutation; allow on deactivate and revoke while it is off;
  - 404 for another team's SA, an unbound SA, and a token on another SA;
  - 400 for a supplied `teamId`;
  - step-up refusal and allow per mutation;
  - every C8 cell, table-driven (operation × surface × column), each named and mutation-killed, ordering cells included (for example, a missing SA without step-up gets 404, not the step-up 403).
- Tenant surface: the existing tests, plus the create step-up mock and cells, plus the same C8 matrix rows.

**Unit, adjudicator and fixtures**
- Adjudicator cells for TENANT, TEAM, legacy, and deleted-creator.
- Typed validator fixtures (`satisfies` the select type) in `service-account-token.test.ts`, both `auth-or-token` tests, `v1-auth.test.ts`, `passwords/route.test.ts`, `sa-lifecycle.test.ts` and `audit-and-isolation.test.ts`.
- Both token lists call the adjudicator, and return `issuedVia` and `revokedReason`.

**Integration** (real DB, app role, `assertRlsApplies`, two teams in two tenants)
- **I1:**
  - SA, token, key and `sa-grants` routes give 404 across teams, with an allow pair on the own team;
  - a token of SA B addressed under SA A, in the same team and across teams: DELETE gives 404 and the token is not revoked.
  - Red-proved on the `teamId` leg.
- **D2:**
  - key pending → 403 `SA_TEAM_KEY_REQUIRED`, the key unchanged and no grant invalidated;
  - key held at an old version → refused, with that state produced by the real rotate-key route (which clears `keyDistributed`), not seeded;
  - current key → allow.
- **D3:**
  - a user with a team membership but no active tenant row in the team's tenant → 403;
  - the session's active tenant differs from the team's tenant and the two policies are opposite, so only the team's tenant policy decides;
  - each with its allow pair.
- **D1 and D5,** with real rows on reactivate and delete:
  - only TEAM tokens → allow;
  - a revoked TENANT token → refused;
  - an expired TENANT token → refused;
  - an access request in each status → refused;
  - `deactivated_via` TENANT, CONTAINMENT or NULL → reactivate refused; TEAM → allow;
  - laundering: an inactive SA with each of TENANT, CONTAINMENT and NULL receives a team PUT carrying `isActive: false` plus a rename. `deactivated_via` is unchanged, and the following reactivate is refused;
  - `deactivated_via` is set by each writer (tenant PUT `TENANT`, team PUT `TEAM`, containment `CONTAINMENT`, including containment of an already-inactive SA) and cleared on reactivation on both surfaces. A tenant reactivation of a TEAM-deactivated SA is allowed;
  - a PUT whose class changes between the pre-read and the lock → 409 `SA_STATE_CHANGED`, and no write:
    - a tenant deactivation is held uncommitted on a second connection, and the PUT is shown waiting on `lockServiceAccount` (`pg_locks`) before the commit;
    - it runs with the policy off, so removing the re-classification would let a rename land under the policy-free lock set;
    - allow pair: an unrelated concurrent change leaves the class unchanged and the PUT proceeds;
  - the `deactivated_via` trigger:
    - allow X → `CONTAINMENT` from `TEAM`, `TENANT` and NULL while inactive;
    - allow `TEAM` → `TENANT`;
    - refuse `CONTAINMENT`/`TENANT`/NULL → `TEAM`, and any move to NULL;
    - clear on reactivation, including the old-code PUT shape that never names the column;
    - allow an unchanged source: a team PUT renaming an inactive SA still at `TEAM`, an unrelated update of an inactive SA at NULL, and an old-code active→inactive PUT that leaves it NULL;
    - an UPDATE that sets the column on an active SA reads back NULL;
    - a tenant PUT `isActive: false` on a TEAM-deactivated SA gives `TENANT`, and a later team reactivate is refused with `SA_TENANT_DEACTIVATED`. A team PUT of the same shape leaves `TEAM`;
  - containment of a member whose SA the team already deactivated succeeds: the SA becomes `CONTAINMENT`, its tokens `CONTAINED`, a later team reactivate is refused, and the preview lists that SA;
  - `hasTenantFootprint` in the list agrees with the refusal on the same fixtures;
  - a race: a TENANT token mint held uncommitted on a second connection while a team delete runs. The delete waits on the SA row lock (`pg_locks`), then sees the footprint and refuses.
- **C3 races:** a demotion, a policy-off, a session revoke, and a rotation (for key PUT), each held uncommitted on a second connection. The test asserts the request waits (`pg_locks`), then commits and asserts 403 with no write. Each re-check step is red-proved singly.
- **No-deadlock cells:** C3 runs concurrently with:
  - the real `members/[memberId]` DELETE and PUT;
  - `team-departure.ts`;
  - the rotate-key route;
  - the policy PATCH.

  Several pairs each; all settle, none fails with 40P01.
- **C4:**
  - TEAM token: creator demoted (refused by C9, and by C4 with the revocation bypassed in a seeded row); removed and re-added (refused); unbound through the real team delete (refused);
  - tenant authority standing in for team authority (deny), and the reverse (deny);
  - policy off keeps a TEAM token working;
  - TENANT token: creator demoted;
  - a JIT token whose approver is demoted;
  - legacy NULL with `creator_unrecorded` → works; NULL without it → refused;
  - a creator who departed and returned before the token was created → valid;
  - tenant departure seeded directly with `revoked_at` still NULL, so C4 alone refuses;
  - every deny asserts `lastUsedAt` unchanged and no audit row;
  - one cell through `authOrToken` and one through `v1-auth`.
- **C9:**
  - every role-changing writer named in C9 revokes exactly that user's tokens of that issuer, team and tenant, with `CREATOR_AUTHORITY_LOST`. Re-promotion leaves them revoked. A change that keeps the permission (OWNER→ADMIN) revokes nothing;
  - the no-revoke control writers (`rotate-key`, `vault-reset`, `confirm-key`) revoke nothing, with a positive control in the same test showing a demotion does revoke;
  - the behavioural role-pair matrix and the deployed-function pin described in C9;
  - RLS context: each writer runs in its real context, plus one cell with `app.tenant_id` unset and a caller bypass list naming other tables. The trigger still revokes;
  - a demotion in tenant A leaves the same user's tokens in tenant B untouched;
  - team delete through the real route revokes the SAs' TEAM tokens with `SA_UNBOUND`;
  - tenant departure through `departFromTenant`, `departCreatedMembership` and the SCIM user DELETE (which deletes `team_members` rows) writes one `SERVICE_ACCOUNT_TOKEN_REVOKE` audit row per token of either issuer, with reason `CREATOR_DEPARTED`. The trigger revokes none;
  - a member who departed and came back (`returnToTenant`) and is demoted later, in a separate transaction, is revoked by the trigger with `CREATOR_AUTHORITY_LOST`. A demotion in a different transaction running concurrently with someone else's departure is also revoked;
  - the mark is transaction-local: on one connection (a `max: 1` pool), a departure transaction commits, then a demotion transaction on the same connection revokes with `CREATOR_AUTHORITY_LOST`. Red-proof: `is_local = false`;
  - the mark is per user: user A departs and user B is demoted in the same transaction, and B's tokens are revoked with `CREATOR_AUTHORITY_LOST`. Red-proof: skip on any non-empty mark;
  - two users depart in one transaction, and both users' tokens carry `CREATOR_DEPARTED` with one audit row each. Red-proof: mark only the first user;
  - a directory-sync run departs two team ADMINs who created TEAM tokens: every token gets a `CREATOR_DEPARTED` audit row;
  - `departFromTenant` called twice in one transaction: every token still gets a `CREATOR_DEPARTED` audit row;
  - in the same transaction, after the departure helper returns, a role loss of another marked user is revoked by the trigger, because the mark was restored;
  - in the role-pair matrix, deactivation is split: a team deactivation revokes, and a departure-driven one does not (the helper does);
  - an old-code revocation without a reason is filled with `MANUAL`;
  - no-deadlock pair: team token revoke against `members/[memberId]` PUT on the same creator;
  - the existing tests that change with this plan are listed and updated:
    - integration files whose role changes or removals now fire the triggers;
    - containment tests whose counts and preview change with the widened filter (`tenant-member-passkey-revoke.integration.test.ts`, the `member-containment` and `listMemberContainment` unit tests).

    They are derived in Phase 2 by grepping the C9 writers and the containment entry points under the test trees.
  - `revoked_reason` is set by each revoker: tenant and team DELETE `MANUAL`, departure, containment `CONTAINED`, and the triggers;
  - team delete: the deleted team's tokens carry `SA_UNBOUND` and no `CREATOR_AUTHORITY_LOST`. Red-proof: remove the team-gone skip, run the cell repeatedly, and the reason becomes order-dependent.
- **Backfill** (precedent: `tenant-member-passkey-revoke.integration.test.ts`):
  - the `-- BEGIN BACKFILL` block is extracted and run on one connection in one transaction that is rolled back:
    1. as the owner, `ALTER TABLE service_account_tokens DISABLE TRIGGER service_account_token_creator_unrecorded_guard`, named rather than `ALL`;
    2. `SET LOCAL ROLE passwd_app`, then the precedent's `rolbypassrls` / `rolsuper` assertion under that role;
    3. the `20261109162613` block and then the new block. `passwd_app` has SELECT on `_prisma_migrations`;
    4. `ROLLBACK`, after which the test asserts the trigger is enabled.

    The ACCESS EXCLUSIVE lock is held only for this transaction, so other integration files see a short wait.
  - seeded timestamps are relative to the scratch DB's own `finished_at`:
    - NULL before the boundary → `true`;
    - NULL after → `false`;
    - a JIT token whose creator the `20261109162613` block attributes, run first in the same transaction → `false`;
    - non-NULL → `false`;
  - a missing boundary row RAISEs;
  - the migration text has the backfill before `CREATE TRIGGER`;
  - red-proved by editing the predicate.
- **Guard trigger:**
  - deny cells: INSERT with `true`; UPDATE `false` → `true`; any change to `issued_via`;
  - allow cells on a `creator_unrecorded = true` row: revocation by the tenant DELETE, by `endCreatorFootholdsInTx` and by containment; the `lastUsedAt` write; an UPDATE that leaves the flag `true`; and `true` → `false`.
- **Raw seeders that insert NULL-creator tokens** set `creator_unrecorded` explicitly for the case each one means:
  - `service-account-tenant-fk.integration.test.ts`;
  - `tenant-member-passkey-revoke.integration.test.ts`;
  - `member-foothold-departure.integration.test.ts`;
  - `scripts/rls-cross-tenant-seed.sql`.
- **C5 race:** at 9 active, two concurrent creates. The second is observed waiting on the team advisory lock (`pg_locks`) before the first commits, and the final count is exactly 10. Red-proof: removing the team lock gives 11. The same is checked for reactivation.
- **C7:**
  - a TEAM-scope outbox row with `teamId` per team mutation;
  - none when the lock refuses;
  - the tenant surface stays tenant-scoped.
- **Move regression:** the `foothold-write-gate`, `tenant-teams-route` and `service-account-grant-routes` integration tests.

**Unit, UI**
- `ServiceAccountCard` team mode:
  - no tenant teams fetch;
  - the team API base;
  - FR4 scopes;
  - footprint- and source-disabled actions;
  - the policy-off containment view;
  - `issuedVia` and `revokedReason` labels;
  - creator-status copy per issuer.
- Tenant mode unchanged (the E2E selectors).
- The key panel per scope.
- The page's disabled state.
- `admin-sidebar` nav counts.
- The policy card switch.

**E2E** (`e2e/tests/team-sa-management.spec.ts`)
- The actor is a team ADMIN who is a tenant MEMBER and holds the team key.
- The policy is set in `beforeAll` and restored in `afterAll` through a DB helper.
- Steps: create; register a key; issue a `grants:read` token; grant an entry; fetch it with the token.
- Then the policy goes off: the same token still fetches, and the page shows the notice.
- The nav link uses a unique-match selector.

**Gates**
- `foothold-member-set.test.ts` (C3).
- `check-sa-scope-where.mjs` and its self-test (C2).
- Route-policy manifest and matrix.
- `stepup-route-paths.json` and `api-path.test.ts`.
- `fail-closed-manifest.txt` and its test gate.
- `check-count-then-create-lock.mjs`.
- `raw-sql-usage.txt`.
- `required-user-relation-manifest.json`.
- RLS grant evidence, `rls-cross-tenant-verify.sql` (C9 routines) and `check-migration-rls-dml.mjs` (the backfill DML).
- `check-sa-token-revoke-reason.mjs` and its self-test (C4).
- Gate rule 9's departure-mark extension and its fixtures (C9).
- Audit group, i18n coverage and narrative-sink checks.

**Red-proof:** every new assertion, through the scratch alias method (unit) or a scratch copy (integration and E2E).

## Considerations & constraints

### Scope contract

- **SC1** — JIT approval by team admins. JIT stays tenant-approved (FR4).
- **SC2** — Re-binding an SA. `teamId` stays create-only.
- **SC3** — Team webhook POST/DELETE lack a foothold lock and an in-transaction role re-check. This is a separate surface. Anti-Deferral:
  - worst case: a demoted team admin's in-flight webhook create commits;
  - likelihood: low (requires a demotion racing the request);
  - cost: about 1 hour, with C3's lock.

  Reported to the owner as its own fix.
- **SC4** — `allowAppSideAutofill` is stored but not enforced. It is unrelated and reported to the owner.

### Owner-visible behaviour changes

- C4 and C9: tenant-issued tokens whose creator no longer holds `SERVICE_ACCOUNT_MANAGE` stop working. At deploy, C4 refuses the existing ones (C9 revokes on future changes only). The tokens list flags them, and a current admin re-issues them.
- C4: tokens whose creator user was deleted after creators began to be recorded stop working. So do NULL-creator tokens minted by old pods during the `20261109162613` rollout window; a current admin re-issues them.
- FR6: with the policy off, every team ADMIN can still deactivate their team's SAs and revoke their tokens, including tenant-created ones.
- During the rollout window, two things degrade:
  - Departures handled by old pods set no departure mark, so the triggers revoke those users' tokens with `CREATOR_AUTHORITY_LOST`, and no per-token departure audit rows are written. The tokens are still revoked.
  - Old pods' revocations get the reason `MANUAL`.

## User operation scenarios

1. A tenant OWNER turns the policy on.
   - A team ADMIN of "Ops", who is a tenant MEMBER and holds the team key, creates `ops-backup`, registers its host key and issues a `grants:read` token.
   - They grant an entry, and the CLI fetches it.
2. The team ADMIN is demoted to MEMBER. Their token is revoked in the same transaction (`CREATOR_AUTHORITY_LOST`). Re-promoting them does not bring it back.
3. The policy is turned off.
   - The team page shows the notice, and the team ADMIN can still deactivate `ops-backup` or revoke its token.
   - `ops-backup` keeps running until they do.
4. A tenant admin deactivates `ops-backup`. On the team page, reactivate is disabled ("deactivated by a tenant admin").
5. An SA a tenant admin created with a JIT token is bound to "Ops". The team ADMIN can deactivate it, but reactivate and delete are disabled with the reason.
6. A "Payments" team ADMIN requests `ops-backup` under their own team URL and gets 404.
7. A team ADMIN whose team key is pending tries to register a key and gets 403 `SA_TEAM_KEY_REQUIRED`.

## Go/No-Go Gate

| ID | Subject | Status |
|----|---------|--------|
| C1 | Tenant policy flag | locked |
| C2 | Team routes, scope, predicates, guard | locked |
| C3 | Team write lock | locked |
| C4 | Token issuer, creator state, validation-time check | locked |
| C5 | Caps, footprint, deactivation source, limits, names, scopes | locked |
| C6 | Team UI and responses | locked |
| C7 | Audit | locked |
| C8 | Per-operation behaviour | locked |
| C9 | Durable revocation on authority loss | locked |

## Implementation Checklist

Each batch is verified (full vitest, lint, tsc, the relevant integration files, its gates) and committed before the next starts.

**B1 — Schema and triggers** (C1, C4 schema, C5 `deactivated_via`, C9).
- One migration, `20261220000000_team_admin_service_accounts`, containing:
  - the tenant policy column;
  - the `SaTokenIssuer`, `SaTokenRevokedReason` and `SaDeactivationSource` enums;
  - the token columns `issued_via`, `creator_unrecorded` and `revoked_reason`;
  - `service_accounts.deactivated_via`;
  - the backfill (bounded, RAISE on a missing boundary), then the guard trigger;
  - the reason-fill trigger and the `deactivated_via` trigger;
  - the role functions and the three C9 triggers.
- `prisma/schema.prisma`.
- `scripts/rls-cross-tenant-verify.sql` `[E-RLS-BYPASS-ROUTINE]` registrations.
- `db-grants-manifest.json` and the migration baselines, where the gates require them.
- Integration tests:
  - backfill;
  - guard trigger allow and deny cells;
  - reason fill;
  - `deactivated_via` trigger cells;
  - C9 role matrix, deployed-function pin, RLS-context cells, unbind and team delete.

**B2 — Library and gates** (C3, C4 adjudicator and validator, C9 departure mark, revoker reasons, containment).
- `src/lib/tenant/foothold-write-gate.ts` (split; `lockTeamServiceAccountWriter`).
- `src/lib/services/service-account-scope.ts` (C2 helpers, `lockServiceAccount`).
- `src/lib/tenant/sa-token-creator-authority.ts`.
- `src/lib/auth/tokens/service-account-token.ts`.
- `src/lib/team/team-departure.ts` and `scim-user-service.ts` (`withMemberDepartureMark`).
- `src/lib/tenant/departure-footholds.ts` and `member-containment.ts` (reasons, widened filter, `CONTAINMENT` stamp, preview).
- Every token revoker sets `revokedReason`.
- Gates:
  - `foothold-member-set.test.ts` (GATE set);
  - `check-team-rotation-input-lock.mjs` rule 9 extension;
  - new `check-sa-scope-where.mjs` and `check-sa-token-revoke-reason.mjs`, with self-tests and wiring (pre-pr, CI, `check-gate-selftest-coverage.sh`).
- Typed validator fixtures in every test tree.

**B3 — Service layer and routes** (C2, C5, C6 responses, C7, C8, C1 route).
- `src/lib/services/service-account-service.ts` (per-scope write functions).
- The tenant SA routes moved onto it, and the tenant create step-up added.
- Team routes under `src/app/api/teams/[teamId]/service-accounts/` (`manage`, `[saId]`, `tokens`, `public-key`).
- The existing collection GET and the `sa-grants` routes moved onto the helpers.
- `src/app/api/tenant/policy/route.ts`.
- Audit groups.
- `API_ERROR`.
- Manifests: route-policy and the matrix, `stepup-route-paths.json`, `fail-closed-manifest.txt`, `api-path`.
- `CLAUDE.md` API tables.

**B4 — UI** (C6).
- `ServiceAccountCard` and `ServiceAccountPublicKeyPanel` `scope` prop.
- `useTenantTeamOptions({ enabled })`.
- The new team page.
- `getTeamNavItems`.
- The `tenant-token-policy-card.tsx` switch.
- en/ja messages.
- Unit tests.

**B5 — Cross-cutting integration and E2E.**
- The C3 races and no-deadlock cells.
- The I1 cross-team cells.
- D1, D2, D3 and D5 real-DB cells.
- The C4 cells.
- The C5 race.
- C7.
- The departure-mark cells.
- `e2e/tests/team-sa-management.spec.ts`.
- `docs/archive/review/team-admin-service-accounts-manual-test.md`.

Shared utilities to reuse:
- `lockTenantRows`, `lockUsersAuthArtifacts`, `isSessionRowLive`, `lockTeamsAgainstRotation`;
- `holdsTenantAuthority`, `departedSince`, `actorDepartedSinceAdmission`, `hasTeamPermission`, `hasTenantPermission`;
- `withTeamTenantRls`, `withTenantRls`, `withBypassRls`, `advisoryXactLock`;
- `logAuditInTx`, `logAuditAsync`, `teamAuditBase`, `tenantAuditBase`;
- `createRateLimiter`;
- the `#1115` trigger bypass pattern (`20261217000000`);
- the backfill bypass pattern (`20261109162613`).
