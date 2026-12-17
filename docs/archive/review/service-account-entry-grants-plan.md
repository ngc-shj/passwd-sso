# Plan: service-account-entry-grants

## Project context

- Type: `mixed` (web app + CLI + DB schema)
- Test infrastructure: `unit + integration + E2E + CI/CD` (vitest unit, real-DB integration via `npm run test:integration`, Playwright E2E, GitHub Actions)
- Verification environment constraints:
  - **E1** — The macOS Keychain backend (`/usr/bin/security`) runs only on macOS. Linux CI and the Linux dev host exercise it only through a fake executable. The real-protocol check runs on z1mn over ssh.
  - **E2** — Unattended execution under launchd (no TTY) can only be observed on z1mn with a real LaunchAgent.
  - **E3** — The live `:3000` instance shares the dev DB; manual tests use the `:3001` dev server and throwaway SAs / teams.

## Objective

Let a service account (SA) decrypt **specific team entries** with no human present, without placing a vault passphrase or any team-wide key on the machine.

Today `passwd-sso run` needs the user's vault key, and the only unattended way to get it is `PSSO_PASSPHRASE` on disk, which exposes the whole personal vault. SAs exist but cannot decrypt anything: the server is zero-knowledge and the SA has no key. Delegation (`/api/vault/delegation`) is browser-created and capped at one hour (`DELEGATION_MAX_TTL_SEC = SEC_PER_HOUR`, `src/lib/auth/access/delegation.ts:29`), so it cannot serve a nightly job.

After this change: a team admin grants an SA access to one team entry by wrapping that entry's ItemKey to the SA's ECDH public key in the browser. The SA host holds the private key and an `sa_` token, fetches the ciphertext plus the wrapped ItemKey, and decrypts locally. Compromise of the host exposes only the granted entries; every fetch is durably audited; revoking the grant stops the server serving it immediately.

## Requirements

Functional
- FR1 An SA can have one registered ECDH P-256 public key. Registering a different key or clearing it invalidates every existing grant for that SA; re-registering the same key changes nothing.
- FR2 A team OWNER/ADMIN who holds the team key can grant, refresh and revoke an SA's access to a team entry whose `itemKeyVersion >= 1`. Only active SAs bound to that team (`ServiceAccount.teamId = teamId`, same tenant) are eligible.
- FR3 The SA lists its grants and fetches a granted entry's blob ciphertext with the wrapped ItemKey via `sa_` Bearer auth.
- FR4 A grant is **live** only when it is not invalidated, its `itemKeyId` equals the entry's, its fingerprint equals the SA's current key fingerprint, the SA is active, and the entry is not trashed. Otherwise nothing decryptable is served.
- FR5 Invalidation on ItemKey change or SA key change is **persistent**: a later write that restores the old ItemKey or the old key does not revive the grant. Only an explicit refresh does.
- FR6 The CLI generates the SA key pair, stores the private key and the SA token in a file (0600) or the macOS Keychain, and runs `passwd-sso run` / `passwd-sso env` in SA mode with no TTY and no passphrase.
- FR7 The web UI shows each entry's grants with status and offers grant / refresh / revoke; the SA page shows and registers the public key with its fingerprint.

Non-functional
- NFR1 The server never receives an ItemKey, a team key, or an SA private key. The CLI never writes an unwrapped ItemKey or decrypted blob to disk.
- NFR2 Every grant mutation and every successful SA fetch writes an audit row in the same transaction that authorises it; if the audit enqueue fails, nothing is served.
- NFR3 New routes are rate-limited (before any lookup) and subject to tenant IP restriction.

## Technical approach

- Reuse the ECDH P-256 + HKDF + AES-GCM wrap used for team-key distribution. `deriveTeamWrappingKey` in `src/lib/crypto/crypto-team.ts` was private with the info string fixed to `HKDF_TEAM_WRAP_INFO`; it is refactored into an exported `deriveEcdhAesKey(privateKey, publicKey, salt, info)` that `wrapTeamKeyForMember` / `unwrapTeamKey` call with their existing info string. The existing team-key wrap tests are the regression guard for that refactor. The SA grant uses a **new HKDF info string and a new AAD scope**.
- The grant wraps the entry's **ItemKey**, not the team key. The entry blob stays encrypted exactly as today; the SA derives the item encryption key the same way team members do and opens the blob with the existing "OV" AAD at `aadVersion = 1`.
- **Invalidation is schema-enforced, not writer-enforced.** Two triggers mark grants invalid when what they were wrapped for changes, so every present and future writer is covered without touching it:
  - on `team_password_entries` AFTER UPDATE OF `item_key_id` WHEN `OLD.item_key_id IS DISTINCT FROM NEW.item_key_id`: grants of that entry (`entry_id = NEW.id`) whose `item_key_id` differs from NEW and that are not yet invalidated get `invalidated_at = now()`, `invalidated_reason = 'ITEM_KEY_CHANGED'`.
  - on `service_accounts` AFTER UPDATE OF `ecdh_public_key_fingerprint` WHEN `OLD.… IS DISTINCT FROM NEW.…` (covers clearing): all that SA's grants (`service_account_id = NEW.id`) get `invalidated_reason = 'SA_KEY_CHANGED'` and `invalidated_at` set if null. This **overwrites** an existing `ITEM_KEY_CHANGED` reason: an SA-key change dominates, so a grant that needs a new recipient key can never be picked up by bulk refresh (N2).
  - Only the refresh write (C5) clears `invalidated_at`, and the I3 guard requires the refresh to carry the current `item_key_id` and fingerprint.
  - Trigger privilege (N3, F2-02): both are `SECURITY INVOKER` with `search_path` pinned and copy `team_key_recipient_guard`'s pattern — set `app.bypass_rls`, `app.bypass_tables = 'service_account_entry_grants'` and a named `app.bypass_purpose` for their one UPDATE, restore the previous settings, `REVOKE EXECUTE … FROM PUBLIC`. The SQL gate for such routines is the `[E-RLS-BYPASS-ROUTINE]` block of `scripts/rls-cross-tenant-verify.sql` (allowlist by `::regprocedure`, exact `app.bypass_tables` strings, pinned `search_path`): I3 is registered as reading `team_password_entries,service_accounts,teams`; the two I4 triggers as writing `service_account_entry_grants` — the first routines that write under bypass, which the block's comment records. They match only by `entry_id = NEW.id` / `service_account_id = NEW.id`, so no caller-supplied tenant value is involved, and an `item_key_id` writer whose tenant context would hide the grant rows still invalidates them (otherwise the UPDATE would affect 0 rows silently — fail open).
  - Lock order (F2-01): entry, then SA, then grant. C5 locks the entry `FOR UPDATE` and the SA `FOR SHARE` (`FOR KEY SHARE` does not conflict with a plain UPDATE's `FOR NO KEY UPDATE`), so a concurrent key re-registration either commits first (C5 sees the new fingerprint → 409) or waits for C5 and then its trigger sees the committed grant. I3's `sa_*` and entry arms read with the same locks so non-C5 writers are serialised too.
  - Member set of `item_key_id` writers, recorded for the test matrix (C1 acceptance) — `grep -rln "itemKeyId\|item_key_id" src/app/api src/lib/services src/lib/team --include='*.ts' | grep -v test`, then read each: create (`team-password-service.ts`, new UUID), edit legacy→v1 upgrade (`team-password-service.ts`, new UUID), rekey route (new ItemKey), history restore route (may switch to the history row's ItemKey — this is the revival path FR5 closes), bulk-import (create). `rotate-key/route.ts` re-wraps the ItemKey and never writes `item_key_id` (comment near line 300): **rotation alone leaves grants live**; only the per-entry rekey that follows invalidates them.
- Transient states are not persistent: trash (`deleted_at`) and SA deactivation (`is_active`) make a grant non-live while they hold; restoring the entry or reactivating the SA is an admin's deliberate act and resumes serving. This is stated in the UI copy for both actions.
- Public-key canonical form: the server validates and stores `{"crv":"P-256","kty":"EC","x":…,"y":…}` (fixed member order, no other members). The fingerprint is SHA-256 hex of that canonical string (`saPublicKeyFingerprint`), which differs from `recipientKeyFingerprint` (`crypto-team.ts`, hashes the stored string as-is); `recipientKeyFingerprint` is not reused for SA keys.
- **Trust in the recipient key.** The key and the fingerprint both come from the server, so a browser-side recomputation cannot detect substitution. The control is an out-of-band comparison with the fingerprint the CLI printed on the host, made **explicit**: every grant and every refresh (single or bulk) requires the admin to paste the **full 64-hex** fingerprint printed by `passwd-sso sa pubkey` on the host (a short suffix is grindable by whoever registers the key, N1). The dialog does not display the expected value before the paste; comparison is case-insensitive after trimming whitespace; the confirm button stays disabled and no wrap is computed until it matches the fingerprint the browser computes from the key it is about to wrap to. There is no no-paste refresh: the grant's `recipientKeyFingerprint` and the SA's fingerprint are both rows a DB writer controls, so their agreement says nothing about the host (Phase 3 review S1). Bulk refresh offers rows with reason `ITEM_KEY_CHANGED` **and** `recipientKeyFingerprint` equal to the SA's current fingerprint, grouped by SA, and asks for one paste per SA (all of an SA's grants share its key). Control class: **best-effort tripwire against substitution by a party that does not control the served JavaScript** (a tenant admin re-registering a key, a DB-only attacker). It does not protect against a malicious server, which can serve a page that skips the check. Known bypass: an admin who copies the fingerprint from somewhere other than the host.

## Contracts

### C1 — Schema: SA public key, grant table, guards

- `ServiceAccount` gains `ecdhPublicKey String? @db.Text`, `ecdhPublicKeyFingerprint String? @db.VarChar(64)`, `ecdhPublicKeyRegisteredAt DateTime?`; CHECK both key columns null together.
- New model `ServiceAccountEntryGrant` → `service_account_entry_grants`: `id`, `tenantId`, `teamId`, `serviceAccountId`, `entryId`, `itemKeyId uuid`, `recipientKeyFingerprint varchar(64)`, `ephemeralPublicKey text`, `hkdfSalt varchar(64)`, `encryptedItemKey text`, `itemKeyIv varchar(24)`, `itemKeyAuthTag varchar(32)`, `wrapVersion int`, `invalidatedAt timestamptz?`, `invalidatedReason` (enum `SaGrantInvalidReason { ITEM_KEY_CHANGED, SA_KEY_CHANGED }`)?, `createdById`, `refreshedById?`, `createdAt`, `updatedAt`, `refreshedAt?`. CHECK `invalidated_at` and `invalidated_reason` null together.
- Invariants (schema-enforced):
  - I1 `@@unique([serviceAccountId, entryId])`.
  - I2 composite FK `(serviceAccountId, tenantId) → service_accounts(id, tenant_id)` (`@@unique([id, tenantId])` exists, `schema.prisma` ~1844) CASCADE; `entryId → team_password_entries` CASCADE; `teamId → teams` CASCADE.
  - I3 `sa_entry_grant_guard` BEFORE INSERT OR UPDATE, modelled on `team_key_recipient_guard` (migration `20261119000000`), raising SQLSTATE `23514` with message token `SA_ENTRY_GRANT_GUARD:<arm>` for each arm: `entry_team` (entry.team_id = NEW.team_id), `team_tenant` (teams.tenant_id = NEW.tenant_id), `item_key_version` (entry.item_key_version >= 1), `item_key_id` (entry.item_key_id = NEW.item_key_id), `sa_team` (sa.team_id = NEW.team_id), `sa_active`, `sa_fingerprint` (sa fingerprint = NEW.recipient_key_fingerprint). Every INSERT is judged. An UPDATE returns early **only** when no column other than `invalidated_at`, `invalidated_reason` and `updated_at` changed **and** it does not move `invalidated_at` from non-null to null; any other UPDATE (refresh, or any change to an identity column such as `service_account_id`, `entry_id`, `team_id`, `tenant_id`) runs every arm (N6). So the I4 triggers' own UPDATEs pass even when the SA is inactive or the entry trashed, and a raw `SET invalidated_at = NULL` is judged. Same INVOKER / bypass-purpose / `REVOKE EXECUTE` pattern as the model; its reads take the locks named in Technical approach.
  - I4 invalidation triggers as described in Technical approach.
  - Indexes: `@@index([entryId])`, `@@index([teamId])` for the trigger lookup, the cascade and the C4 lists (`service_account_id` is the leading column of I1).
  - I5 RLS: tenant isolation policy in the form of `team_member_keys_tenant_isolation`.
- DB grants: `passwd_app` SELECT/INSERT/UPDATE/DELETE on the new table; no worker role gets access.
- Data repair in the same migration (N5): `service_accounts.team_id` values pointing at a team of another tenant (possible before C3's create check) are set to NULL by a standalone `UPDATE … RETURNING id` statement, so the repaired rows are a result set a test can read (no `DO` block notice).
- Gates the migration must satisfy (each named so Phase 2 updates it, not discovers it): `scripts/rls-cross-tenant-tables.manifest`; `scripts/checks/db-grants-manifest.json` (`audit-db-grants.mjs --write`); `scripts/checks/check-rls-grant-evidence.ts` and its baseline (drop newly exercised grants); `scripts/checks/app-role-denied-privileges.json` + its integration test; `audit-db-grants.integration.test.ts`; `scripts/checks/check-migration-drift.mjs` and `db:check-drift`; `scripts/checks/check-destructive-migration.mjs`; `scripts/checks/check-migration-rls-dml.mjs` (the repair is DML); `scripts/rls-cross-tenant-verify.sql` `[E-RLS-BYPASS-ROUTINE]` (three new routines); `check-required-user-relation.mjs`; enum migration for the new `AUDIT_ACTION` values; `bootstrap-rds-roles.mjs` checked (not assumed) to cover the table.
- Control class: I1–I5 `enforceable boundary`; adjudication authority PostgreSQL.
- Forbidden: `pattern: serviceAccount[^\n]*encryptedTeamKey — reason: a grant wraps an ItemKey, never a team key`
- Acceptance (integration, real DB, in the style of `team-key-recipient-binding.integration.test.ts`: raw writes as `passwd_app` under tenant context, assert the `<arm>` token, assert nothing was written, paired allow cell per arm): every I3 arm on INSERT and on UPDATE (refresh); RLS cross-tenant hiding; cascades on SA / entry / team delete; I4 — for each `item_key_id` writer in the member set, drive the **production route or service**, then assert the grant is invalidated with `ITEM_KEY_CHANGED`; history restore back to the original ItemKey leaves it invalidated (FR5); an edit that keeps the ItemKey (same-value write) leaves it live; team-key rotation alone leaves it live; a paused grant (trashed entry, inactive SA) is still invalidated by a rekey or key change, and the trigger's UPDATE is not refused by I3; a different SA key or a clear invalidates with `SA_KEY_CHANGED`, overwriting an earlier `ITEM_KEY_CHANGED`; the same key re-registered leaves a live grant live and an invalidated one invalidated; an `item_key_id` write from a transaction whose tenant context does not match the grant's still invalidates it; second race — SA key re-registration concurrent with a grant POST ends with no live grant naming the old fingerprint; each trigger and the FR5 property red-proved by dropping the trigger in a scratch engine. Migration repair (T12, Q4-1): the test reads the migration file with `readFileSync` and executes its repair statement (as `session-revocation-residue-migration.integration.test.ts` does, including its `redProofOverride` hook — not a pasted copy); seeds through bypass-RLS an SA bound to another tenant's team, one bound to a same-tenant team and one unbound; only the first becomes NULL and `RETURNING` yields exactly its id; red-proved by dropping the tenant predicate in a scratch copy of the migration file passed through the override hook.

### C2 — Crypto: grant wrap/unwrap (web + CLI twin)

- `src/lib/crypto/crypto-team.ts`: export `deriveEcdhAesKey(privateKey, publicKey, salt, info)`; `deriveTeamWrappingKey` callers switch to it with `HKDF_TEAM_WRAP_INFO`. **Before** the refactor, a known-answer test is committed: a frozen `wrapTeamKeyForMember` output with its member private key, unwrapped by `unwrapTeamKey` to a known team key (the existing tests are round trips and would pass a change made identically on both sides, Q2-1). Red-proof: change the info string in a scratch copy and see the KAT fail.
- `src/lib/crypto/crypto-sa-grant.ts`:
  - `canonicalEcPublicJwk(input: string): string` — refuses input over 1 KiB before parsing; throws `InvalidPublicKeyError` unless `kty="EC"`, `crv="P-256"`, `x`/`y` base64url 32-byte coordinates, no other members; a JWK containing `d` throws `PrivateKeySuppliedError` (refused, not stripped; message never echoes input). Point validated with `importKey`.
  - `saPublicKeyFingerprint(canonicalJwk: string): Promise<string>`
  - `wrapItemKeyForServiceAccount(itemKey, saPublicKeyJwk, ctx: SaGrantWrapContext): Promise<SaGrantWrap>`
  - `unwrapItemKeyAsServiceAccount(wrap, saPrivateKey, ctx): Promise<Uint8Array>`
  - `SaGrantWrapContext = { teamId, entryId, serviceAccountId, itemKeyId, wrapVersion }`; `CURRENT_SA_GRANT_WRAP_VERSION = 1`.
- `src/lib/crypto/crypto-aad.ts`: scope `"SG"` with those fields; HKDF info `"passwd-sso-sa-grant-v1"`.
- CLI twin — the CLI is a separate package that cannot import `src/` and today has none of this (`cli/src/lib/crypto-aad.ts` has no team scopes; `cli/src/lib/crypto.ts` has no ECDH or item-key HKDF). New/changed CLI files: `cli/src/lib/crypto-sa-grant.ts` (ECDH import/derive, HKDF infos, item-key derivation `passwd-sso-item-enc-v1`, unwrap, canonicalisation, fingerprint) and `cli/src/lib/crypto-aad.ts` ("OV" team-entry builder with teamId/entryId/vaultType/itemKeyVersion, "SG" builder). The CLI opens the blob only at `aadVersion === 1` and `itemKeyVersion >= 1` and refuses anything else; it zeroes the unwrapped ItemKey after use.
- Gates: `scripts/checks/aad-scope-manifest.json` entry for "SG" (crossCodebase, parity and roundTrip test paths that exist); `docs/security/crypto-domain-ledger.md` rows for the info string and "SG" (`npm run check:crypto-domains`); "SG" golden entry in `scripts/checks/aad-golden-vectors.json`.
- Shared vectors (RT9): `cli/src/__tests__/fixtures/sa-grant-vectors.json`, produced by a generator script from the **web** implementation (like `generate-audit-anchor-vectors.mjs`), holding a recipient private JWK, a frozen wrap, a frozen entry blob, AADs and fingerprints. Loaded by the CLI suite via `new URL(..., import.meta.url)` and by the root suite by relative path; a root parity test imports both implementations in the style of `src/__tests__/aad-parity.test.ts`; the fixture path is added to the `app` path filter in `.github/workflows/ci.yml` (as the audit-anchor fixture is) and pinned by `scripts/__tests__/sa-grant-vectors-ci-filter.test.mjs` modelled on `audit-anchor-vectors-ci-filter.test.mjs`; a root test re-derives the fixture with the web implementation so generator and file cannot drift.
- Forbidden: `pattern: HKDF_ECDH_WRAP_INFO|HKDF_TEAM_WRAP_INFO in crypto-sa-grant — reason: domain separation`
- Acceptance: frozen web-wrap → CLI-unwrap → blob opens; a wrap fails to unwrap with another entry, SA, `itemKeyId` or team in the context; existing team-key wrap tests unchanged and green.

### C3 — SA public key registration, SA team binding

- `PUT /api/tenant/service-accounts/[id]/public-key` body `{ publicKeyJwk: string }` (Zod max 1 KiB) → `200 { fingerprint, registeredAt }`; `DELETE` same path → clears the key. Both: session, `TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE`, step-up (`requireRecentCurrentAuthMethod`, `@stepup` id), rate-limited. Server canonicalises with C2; a private JWK → 400 before anything is logged.
- `GET /api/tenant/service-accounts/[id]` adds `ecdhPublicKey`, `ecdhPublicKeyFingerprint`, `ecdhPublicKeyRegisteredAt`.
- Pre-existing defect fixed here (it decides grant eligibility): `POST /api/tenant/service-accounts` writes `teamId` without checking the team (the POST handler of `src/app/api/tenant/service-accounts/route.ts`, schema `serviceAccountCreateSchema` in `src/lib/validations/service-account.ts`). It now requires the team to exist in the actor's tenant (404 otherwise) and records `teamId` in the create audit metadata. `teamId` stays create-only.
- Re-registering the key already registered is a no-op: nothing is written, the existing `registeredAt` is returned.
- Audit (in tx): `SERVICE_ACCOUNT_KEY_REGISTER`, `SERVICE_ACCOUNT_KEY_CLEAR`, metadata `{ fingerprint, invalidatedGrantCount }`, where the count is the grants this change moved from not-invalidated to invalidated (rows already invalidated are not counted), read in the same transaction after the trigger ran. Pinned by an integration cell against the real trigger: N live + M invalidated grants → count N; a same-key PUT writes no audit row (T15).
- SA reactivation (`PUT /api/tenant/service-accounts/[id]` with `isActive: true`) confirmation shows the count of paused grants that will resume.
- Control class: JWK validation `fail-closed verification gate` (adjudication: WebCrypto `importKey` after canonicalisation).
- Consumer walkthrough: SA detail page reads `{ ecdhPublicKeyFingerprint, ecdhPublicKeyRegisteredAt }` to display. Grant dialogs read the key through C4's team route, not this tenant route.

### C4 — Team-side reads

- `GET /api/teams/[teamId]/service-accounts` → `{ serviceAccounts: [{ id, name, isActive, ecdhPublicKey, ecdhPublicKeyFingerprint, ecdhPublicKeyRegisteredAt }] }` — SAs with `teamId = teamId` **and** `tenantId` = the team's tenant (N5). `TEAM_PERMISSION.TEAM_UPDATE`. This is how a team admin, who usually lacks `SERVICE_ACCOUNT_MANAGE`, sees eligible SAs and their keys.
- `GET /api/teams/[teamId]/passwords/[id]/sa-grants` → `{ grants: [{ id, serviceAccountId, serviceAccountName, status, reason, recipientKeyFingerprint, createdAt, refreshedAt }] }`, ordered by `createdAt, id`.
- `GET /api/teams/[teamId]/sa-grants` → same rows across the team plus `entryId`, same order.
- `status: "live" | "invalidated" | "paused"`; `reason: "item_key_changed" | "sa_key_changed" | "item_key_mismatch" | "sa_key_mismatch" | "sa_key_missing" | "sa_inactive" | "entry_trashed" | null`. One adjudicator `classifySaGrant(grant, entry, sa)` (C4 and C6 call it; C5 does not classify, it only compares the submitted `itemKeyId` and fingerprint with the locked rows; ItemKey comparison through `itemKeyIdsMatch` from `src/lib/team/team-item-key`). Precedence, first match wins: persisted invalidation → `*_mismatch` / `sa_key_missing` (defence in depth if a trigger was bypassed) → `sa_inactive` → `entry_trashed` → live. `invalidated` and `*_mismatch` need refresh; `paused` (`sa_inactive`, `entry_trashed`) does not.
- Consumer walkthrough: the "Machine access" panel reads `{ id, serviceAccountId, serviceAccountName, status, reason, recipientKeyFingerprint }`: `id` for revoke, `serviceAccountId` to fetch the SA's current key from the team SA route for refresh, `recipientKeyFingerprint` vs the SA's current fingerprint to decide whether refresh needs the typed confirmation.

### C5 — Grant create / refresh / revoke

- `POST /api/teams/[teamId]/passwords/[id]/sa-grants` body `{ serviceAccountId, itemKeyId, recipientKeyFingerprint, ephemeralPublicKey, hkdfSalt, encryptedItemKey, itemKeyIv, itemKeyAuthTag, wrapVersion }` with Zod bounds mirroring the sibling routes' encrypted-field schemas (hex lengths, ephemeral key via `canonicalEcPublicJwk`, `wrapVersion` in an allowlist) → upsert on `(serviceAccountId, entryId)`: `201` create, `200` refresh (clears `invalidated_*`, sets `refreshedAt/By`).
  - In the tx, the entry row is locked `FOR UPDATE` and the SA row `FOR SHARE` (lock order in Technical approach); `itemKeyId` and fingerprint mismatches → `409 SA_GRANT_STALE_INPUT`, before the write, so a race with a rekey or key re-registration is a 409 and not a raw 23514.
- `DELETE /api/teams/[teamId]/passwords/[id]/sa-grants/[grantId]` → `204`.
- AuthZ: session, `TEAM_PERMISSION.TEAM_UPDATE`, step-up on POST and DELETE (`@stepup` ids), rate-limited per (team, user).
- Audit (in tx, `logAuditInTx`, team scope with `teamId`): `SA_ENTRY_GRANT_CREATE`, `SA_ENTRY_GRANT_REFRESH` (metadata adds previous and new fingerprint when they differ), `SA_ENTRY_GRANT_REVOKE`.
- Control class: `enforceable boundary` (handler permission + I3).

### C6 — SA fetch API

- Auth: `validateV1Auth(req, SA_TOKEN_SCOPE.GRANTS_READ)`; its success data becomes a discriminated union on `actorType` whose `service_account` variant alone carries `serviceAccountId` and `tokenId` (`src/lib/auth/session/v1-auth.ts` ~90 currently returns only `rateLimitKey`; `validateServiceAccountToken` already yields both). The four existing callers (`v1/vault/status`, `v1/tags`, `v1/passwords`, `v1/passwords/[id]`) read only shared fields and are unchanged; `v1-auth.test.ts`'s exact-shape assertion is updated. The route refuses any `actorType !== "service_account"`. Status: no/invalid bearer → 401; `api_` key → 403 (scope insufficient); SA token without `grants:read` → 403. New `SA_TOKEN_SCOPE.GRANTS_READ = "grants:read"`.
- Order in the handler: auth → `enforceAccessRestriction(req, SYSTEM_ACTOR_ID, tenantId, ACTOR_TYPE.SERVICE_ACCOUNT)` → limiter keyed per SA (`rl:sa_grant:${serviceAccountId}`, so minting new tokens does not reset it) → lookup. Every response sets `Cache-Control: no-store` (N4). `/api/v1/*` returns early in the proxy (`src/lib/proxy/api-route.ts` ~94), so these in-route steps are the only enforcement; route tests assert each.
- `GET /api/v1/sa/grants` → `{ serviceAccountId, grants: [{ entryId, teamId, status, reason }] }`, ordered by `createdAt, id`.
- `GET /api/v1/sa/grants/[entryId]` → live: `{ entry: { id, teamId, encryptedBlob, blobIv, blobAuthTag, aadVersion, itemKeyVersion, itemKeyId }, grant: { serviceAccountId, itemKeyId, ephemeralPublicKey, hkdfSalt, encryptedItemKey, itemKeyIv, itemKeyAuthTag, wrapVersion } }`; not live → `409 SA_GRANT_NOT_LIVE { status, reason }` with no ciphertext; no grant / another SA's / another tenant's → `404`.
- Audit: a live fetch enqueues `SA_ENTRY_GRANT_ACCESS` with `enqueueAuditInTx` in the transaction that reads the grant; if the enqueue fails the route returns 5xx and no body. A not-live fetch enqueues `SA_ENTRY_GRANT_ACCESS_REFUSED` the same way (it signals a broken job); if that enqueue fails the route returns 5xx (no status detail), the same as the live arm. 404 and limiter refusals write nothing durable; probing for entry ids is bounded by the per-SA limiter. Metadata `{ entryId }`, `actorType SERVICE_ACCOUNT`, `serviceAccountId`, team scope with `teamId` so the rows appear in the team audit log.
- Gates: `route-policy-manifest.json`, `bearer-passkey-gate-manifest.json` / `check-bearer-passkey-gate.mjs`, `fail-closed-manifest.txt` + test classifier, `check-null-tenant-fail-closed.mjs`, `check-audit-metadata-narrative.mjs`, `check-critical-audit-atomic.mjs`, `src/lib/openapi-spec.ts` and its test. (C3–C5 routes: the same manifests plus `stepup-route-paths.json`.)
- Consumer walkthrough: CLI SA mode (C8) reads `grant.*`, `entry.*`; checks `grant.serviceAccountId` equals its configured id and `grant.itemKeyId === entry.itemKeyId` (refuses otherwise with a named error); builds the SG context `{ teamId: entry.teamId, entryId: entry.id, serviceAccountId, itemKeyId, wrapVersion }`; unwraps; derives the item encryption key; opens `encryptedBlob` with "OV" `{ teamId, entryId, vaultType: blob, itemKeyVersion }` at `aadVersion 1`.

### C7 — Web UI

- Fingerprint confirmation (grant dialog, refresh dialog, bulk refresh once per SA): full 64-hex paste as specified in Technical approach. Bulk refresh row selection as specified there.
- SA detail (tenant admin): public-key panel — paste JWK, fingerprint shown before submit, register / clear with step-up; clear warns that all grants are invalidated.
- Team entry detail, "Machine access" panel (OWNER/ADMIN): list (C4); grant dialog (eligible SA from the team SA route, full fingerprint paste, confirm); refresh (full fingerprint paste always required; when the SA key differs from the grant's `recipientKeyFingerprint` the dialog shows only the grant's old fingerprint, never the new one; every stored fingerprint the UI shows — the grant row, the refresh dialog, the SA key panel — is shortened to its first and last 8 hex, so no page shows a stored fingerprint the full-64-hex paste accepts; the only full value shown is the one computed from a JWK being pasted at registration (Phase 3 review S4)); revoke (copy: the SA keeps whatever it already decrypted and the ItemKey it unwrapped; rotate the upstream secret if the host is suspect; a rotation followed by rekey is what cuts off future versions). Legacy entries (`itemKeyVersion 0`) explain why they cannot be granted.
- Team settings: grant list with status; bulk refresh for `item_key_changed` rows only, one fingerprint paste per SA.
- Team key rotation dialog and member-removal flow show the count of live grants and say rotation alone does not invalidate them.
- i18n in `messages/en/*.json` and `messages/ja/*.json` (ja: 保管庫).

### C8 — CLI SA mode

- `passwd-sso sa keygen --key <ref> [--replace]` refuses when `<ref>` already holds a key (file: `O_EXCL`; keychain: probe with `find-generic-password` first and write without `-U`), because every grant is wrapped to the existing key; `--replace` is the deliberate rotation path and says the grants must be refreshed after the new key is registered (F5-01). `sa token set` keeps `-U` so tokens can rotate. Tests pair refusal (existing item, non-zero exit, old secret unchanged) with allow (fresh ref; `--replace`) on both backends. It generates a P-256 key pair, stores the private key at `<ref>`, prints only the canonical public JWK and fingerprint (never the private key). `passwd-sso sa pubkey --key <ref>` reprints them. `passwd-sso sa token set --token-ref <ref>` stores an `sa_` token read from stdin. `<ref>` is `file:<path>` or `keychain:<service>`.
- `.passwd-sso-env.json` gains `serviceAccount: { id, tokenRef, keyRef }`; mappings accept `{ entry, team, field }`. With `serviceAccount`, `run`/`env` call `/api/v1/sa/grants/[entryId]`, never unlock the vault, ignore `PSSO_PASSPHRASE`; `serviceAccount` with `apiKey` → config error. Child env strips the SA token as `PSSO_PASSPHRASE`/`PSSO_API_KEY` are stripped today.
- `cli/src/lib/secret-store.ts`:
  - `file:` — create with `O_EXCL|O_NOFOLLOW`, mode 0600; read with `O_NOFOLLOW`, then `fstat` the fd: refuse if not a regular file, not owned by the uid, or group/world-accessible; refuse if the parent directory is group/world-writable or not owned by the uid or root.
  - `keychain:` — darwin only (other platforms: named error). `<service>` must match `^[A-Za-z0-9._-]{1,128}$` and not start with `-`; the account is the constant `passwd-sso`. Stored format: the secret's base64url text (ASCII). Write by spawning `security -i` and sending on stdin the line `add-generic-password [-U for tokens only] -s <service> -a passwd-sso -X <hex of that base64url text>` (`-X` takes the data as hex, so no quoting or newline handling exists); read with argv `find-generic-password -s <service> -a passwd-sso -w`, which prints the stored ASCII text; trim the trailing newline and base64url-decode. Because `security -i` may exit 0 when a command inside it failed, a write counts as done only when the session wrote nothing to stderr **and** an immediate read-back returns the stored text; `sa keygen` prints the public JWK and fingerprint only after that check, and on failure stores nothing it reports and exits non-zero (S4-01). E1 repeats a failing write on z1mn. (CLI tests: Testing strategy.) The `security -i` line length for a hex-encoded private JWK (~650 chars: ~240-byte JSON → ~320 base64url → ~640 hex) is confirmed on z1mn (E1).
  - Test seam (Q2-2): `createSecretStore({ platform, securityBin, spawn })` with production defaults `process.platform`, `/usr/bin/security`, `child_process.spawn`; tests inject a fake script that records argv and stdin to a tmp file.
- Forbidden (added as cases to `scripts/checks/check-cli-shell-safety.mjs` with self-tests that include the correct stdin form passing):
  - `pattern: add-generic-password or -X/-w with a secret value in a spawn/execFile argv array — reason: secret on argv is visible in ps`
  - `pattern: shell:\s*true — reason: shell-free spawn`
- Control class: file checks `fail-closed verification gate` (adjudication: `fstat` on the opened fd); Keychain storage gives **no isolation from same-uid processes** (items written through `/usr/bin/security` trust that binary, which any same-uid process can run) — it protects against backups and accidental disclosure, same as the file.

### C9 — Constants, audit, docs coverage

- `AUDIT_ACTION` additions: `SERVICE_ACCOUNT_KEY_REGISTER`, `SERVICE_ACCOUNT_KEY_CLEAR`, `SA_ENTRY_GRANT_CREATE`, `SA_ENTRY_GRANT_REFRESH`, `SA_ENTRY_GRANT_REVOKE`, `SA_ENTRY_GRANT_ACCESS`, `SA_ENTRY_GRANT_ACCESS_REFUSED`. Registration points (from `grep -rn "SERVICE_ACCOUNT_TOKEN_REVOKE" src messages`): `src/lib/constants/audit/audit.ts` (action const and both group arrays; `SA_ENTRY_GRANT_*` in a team-scope group of their own, `group:machineAccess` — not the membership group `group:team`, whose webhook subscribers would otherwise receive every unattended fetch (Phase 3 review F1), `SERVICE_ACCOUNT_KEY_*` beside the SA actions), `messages/{en,ja}/AuditLog.json`, `src/lib/tenant/departure-footholds.ts` and `member-containment.ts` (decide: a grant is not held by a user, so not a departure foothold; record the decision in a test). Coverage tests that pin them: `audit-action-group-coverage.test.ts` (plus an explicit membership assertion for `SA_ENTRY_GRANT_ACCESS*`), `audit-i18n-coverage.test.ts`.
- `SA_TOKEN_SCOPE.GRANTS_READ`: also reaches `SA_TOKEN_SCOPES` and therefore token-create validation and JIT access requests; scope label i18n added; JIT approval UI shows it.
- API error codes `SA_GRANT_STALE_INPUT`, `SA_GRANT_NOT_LIVE`: i18n, `check-api-error-codes.sh`, `check-api-error-body-drift.sh`, `api-errors-i18n-coverage.test.ts`, `docs/api/error-handling.md` if it enumerates codes.
- `CLAUDE.md` API endpoint tables: the new routes.

### C10 — Stop issuing unbacked SA scopes (SC3, decided by the user: fix in this PR)

- `SA_TOKEN_SCOPE` keeps every value so stored tokens still parse and validate, but a new `SA_TOKEN_ISSUABLE_SCOPES` (`vault:status`, `access-request:create`, `grants:read`) is what SA token creation, JIT access requests and the token-mint UI accept and offer. `passwords:*`, `tags:read`, `folders:*`, `team:passwords:*` are refused at issue with 400 (they authorise nothing today: `validateV1Auth` authenticates an SA on `/api/v1/passwords*` and `/api/v1/tags`, and those routes refuse a null `userId`; no route serves `team:passwords:*`).
- Member set of issuance paths: `grep -rn "SA_TOKEN_SCOPES\|SaTokenScope\|parseSaTokenScopes" src --include='*.ts*' | grep -v test`, read each: token create schema (`src/lib/validations/service-account.ts`), access-request POST schema (`access-requests/route.ts`), the two UI lists (`access-request-card.tsx`, `service-account-card.tsx`), and JIT approval (`access-requests/[id]/approve/route.ts`, which re-parses the stored request with the full-set `parseSaTokenScopes`). The schemas and UI lists switch to `SA_TOKEN_ISSUABLE_SCOPES`; approval intersects the parsed scopes with it and refuses with `SA_INVALID_SCOPE` if nothing remains; the approve response and its audit metadata carry the scopes actually issued and, when any were dropped, the dropped ones; the approval UI shows the issued set (S4-02). `parseSaTokenScopes` and `hasSaTokenScope` keep the full set for validating stored tokens.
- Acceptance: issuing each unbacked scope → 400 with nothing written; each issuable scope → 201; an existing token carrying an unbacked scope still authenticates for its issuable scopes; approve route tests — issuable-only request → 200, response lists the issued scopes with no `droppedScopes`, token row holds them; mixed request (issuable + unbacked) → 200, token excludes the unbacked scope, response and audit metadata carry both lists; unbacked-only request → 400 `SA_INVALID_SCOPE`, no token created, no approve audit row; one mutation per clause (intersection, response field, metadata field); approval UI component test renders the issued set.

## Testing strategy

- Unit: C2 vectors and negative contexts; team-wrap KAT (C2); `canonicalEcPublicJwk` accept/refuse matrix (private `d`, wrong curve, off-curve point, extra members, oversize); `classifySaGrant` every reason, live, and multi-reason precedence cases.
- Single adjudicator, behaviourally: the same grant/entry/SA fixtures run through C4 (list) and C6 (fetch) must report identical status and reason. C5 gets its own table: submitted `itemKeyId` or fingerprint differing from the locked rows → 409; otherwise 201/200 whatever the grant's prior status.
- UI (component tests, Q2-3): grant dialog — wrong or partial fingerprint keeps confirm disabled and `wrapItemKeyForServiceAccount` uncalled; full match (any case, surrounding whitespace) proceeds; the expected value is not rendered before paste. Refresh dialog — demands the fingerprint whether or not the SA key changed. Bulk refresh — excludes `SA_KEY_CHANGED` rows and rows whose `recipientKeyFingerprint` differs from the SA's, groups by SA, and submits nothing until that SA's paste matches. Each red-proved by removing the comparison.
- Route tests (C3–C6, C10): auth matrix with allow pairs (SA+scope → 200; SA without scope → 403; `api_` → 403; none → 401), step-up refusal, limiter before lookup, 404 for another SA's grant, `Cache-Control: no-store` on every C6 response. C3: SA create with a missing team → 404, another tenant's team → 404, a valid team → 201 with `teamId` in the audit metadata, no team → 201 (the prisma mock gains the team lookup). Denial tests assert absence: no `encryptedBlob` / `encryptedItemKey` key in the body, no grant row written, audit enqueue called only for the intended `ACCESS_REFUSED`, zero audit calls on 404 and limiter refusal. Audit enqueue failure on a live or a refused fetch → 5xx with no body (route test), plus real-DB integration cells using the `withFailingAudit` trigger helper from `departed-member-followups.integration.test.ts` (extracted to a shared helper), filtered by `payload->>'action'`: once for `SA_ENTRY_GRANT_ACCESS`, once for `SA_ENTRY_GRANT_ACCESS_REFUSED`; each asserts 5xx, no `encryptedBlob` / `encryptedItemKey` in the body and no `audit_outbox` row; positive control: a successful fetch leaves exactly one row from the same transaction.
- Integration (real DB): C1 acceptance list. SA-key race (T13): connection A runs C5 to just after its SA `FOR SHARE`, connection B starts the key PUT and is asserted to block, A commits, B commits, the grant ends `SA_KEY_CHANGED`; mirror order — B commits first, C5 returns 409; red-proof by removing the SA `FOR SHARE` in a scratch copy. C5 race — hold the entry row locked from a second connection running the rekey path, start the grant POST, assert it blocks, then returns `409 SA_GRANT_STALE_INPUT` and leaves no row; positive control without contention returns 201; red-prove by removing `FOR UPDATE` in a scratchpad copy.
- CLI: secret-store file refusals on real tmp files (symlink, group-readable, foreign-owned parent where feasible); keychain through the injected seam with `platform: "darwin"` and a fake `securityBin`: positive control — a valid service produces one `security -i` write spawn (secret as `-X <hex>` on stdin, nowhere in argv) followed by one read-back spawn, and the round trip returns the secret; failing write with stderr output and exit 0 → CLI exits non-zero and prints no public JWK; silently dropped write (empty stderr, exit 0, read-back returns nothing or another value) → the same; each of the two arms red-proved by its own mutation; `"`, `;`, newline and leading `-` in `<service>` are refused with zero spawns; non-darwin named error tested on Linux; `run` SA mode against a mocked HTTP server serving the web-generated fixture; tmp files and `PATH` restored on failure.
- E2E: register key → grant with a wrong fingerprint (no POST sent) → grant with the right one → list live → rekey entry → invalidated → refresh → live → revoke. Seeding confirms an ItemKey v1 team entry and a team-bound SA.
- Manual (z1mn): E1 `verifiable-local` — keygen into Keychain, register, grant, `passwd-sso run` from an ssh session. E2 `verifiable-local` — a LaunchAgent with `StartCalendarInterval` a few minutes ahead, run twice (once live, once after revoking), observe exit status in the agent's log and `SA_ENTRY_GRANT_ACCESS` / `_REFUSED` rows; a crash loop is visible as repeated `_REFUSED` rows.

## Considerations & constraints

- Revocation scope: revoking stops the server serving. An SA that already unwrapped the ItemKey can decrypt future versions of that entry only if it obtains the ciphertext some other way; rotation followed by rekey removes even that. The upstream secret must be rotated if the host was compromised.
- The host holds two secrets (SA token, private key). Neither file nor Keychain storage isolates them from same-uid processes.

### Scope contract

- SC1 Personal-vault entries are not grantable: they have no ItemKey. Machine secrets go in a team (a single-member team works).
- SC2 Automatic grant refresh inside the rekey runner. Refresh is explicit (C5/C7).
- SC3 (resolved into C10): unbacked SA scopes stop being issuable in this PR. Implementing them (an SA reading personal or team entries through `/api/v1`) is not planned; grants are the SA's decryption path.

## User operation scenarios

1. Nightly soma token refresh on z1mn: tenant admin creates SA "z1mn-soma" bound to team "infra-bots"; on z1mn `passwd-sso sa keygen --key keychain:passwd-sso-z1mn-soma`; tenant admin registers the printed JWK; team admin grants the soma entry, pasting the fingerprint printed on z1mn; `sa token set` stores the `sa_` token; a LaunchAgent runs `passwd-sso run -c ~/.config/soma/psso.json -- soma-refresh`.
2. A member leaves; the team key is rotated: the soma grant stays live (rotation re-wraps, does not replace, ItemKeys). The admin then re-keys the entries: the grant is invalidated (`item_key_changed`), the job fails with `SA_GRANT_NOT_LIVE`, audit shows `SA_ENTRY_GRANT_ACCESS_REFUSED`, the admin bulk-refreshes, pasting the soma fingerprint once.
3. Someone restores a history version that used the pre-rekey ItemKey: the grant stays invalidated (FR5).
4. Host reinstalled: new keygen, key re-registered → grants invalidated (`SA_KEY_CHANGED`) → per-grant refresh pasting the new fingerprint (not in bulk).
5. A tenant admin re-registers a key they control, even after the entry was re-keyed: the grant's reason becomes `SA_KEY_CHANGED`, bulk refresh skips it, and the refresh dialog asks for the fingerprint from the host; the one printed on z1mn does not match → no wrap.
6. Laptop stolen: admin deactivates the SA (grants paused, token validation fails), revokes the grants, rotates the soma token upstream.
7. Admin pastes the private JWK by mistake: 400 `PrivateKeySupplied`, nothing stored or logged.

## Go/No-Go Gate

| ID | Subject | Status |
|----|---------|--------|
| C1 | Schema, guard trigger, invalidation triggers, RLS, DB grants | locked |
| C2 | Grant wrap/unwrap crypto, web + CLI twin, shared vectors | locked |
| C3 | SA public key registration; SA team binding validation | locked |
| C4 | Team-side reads + single status adjudicator | locked |
| C5 | Grant create / refresh / revoke | locked |
| C6 | SA fetch API (`/api/v1/sa/grants`) | locked |
| C7 | Web UI | locked |
| C8 | CLI SA mode + secret store | locked |
| C9 | Constants, audit, docs coverage | locked |
| C10 | Stop issuing unbacked SA scopes | locked |

## Carried-Forward Plan Findings

Planning closed after Round 5 by the user's decision (2026-12-17). The three Minors below are already resolved in this plan's text; what is carried forward is that no review round verified those resolutions. Phase 2 Step 2-1 reads this section.

### F5-01 Minor Keychain keygen silently replaced the SA private key — Accepted
- **Anti-Deferral check**: acceptable risk (resolution written, not re-reviewed)
- **Justification**:
  - Worst case: the C8 refusal/`--replace` text is implemented wrongly and a rerun of `sa keygen` replaces the host key, making every grant for that SA undecryptable until re-registration and refresh.
  - Likelihood: low — the paired refusal/allow tests on both backends are in the Testing strategy and fail if the refusal is missing.
  - Cost to fix: none now; verification happens in Phase 2 tests and Phase 3 review.
- **What settles it**: the C8 refusal and `--replace` tests green, each red-proved; E1 on z1mn.
- **Orchestrator sign-off**: acceptable-risk exception satisfied with the three values above.

### T5-1 Minor Keychain read-back arm lacked its own failing test — Accepted
- **Anti-Deferral check**: acceptable risk (resolution written, not re-reviewed)
- **Justification**:
  - Worst case: the read-back check is dropped and a silently failed Keychain write goes unnoticed until the first unattended run.
  - Likelihood: low — the silently-dropped-write test case is specified with its own mutation.
  - Cost to fix: none now; Phase 2 writes the case.
- **What settles it**: the silently-dropped-write test exists and goes red when the read-back comparison is removed.
- **Orchestrator sign-off**: acceptable-risk exception satisfied.

### T5-2 Minor No approve-route acceptance cells for C10 narrowing — Accepted
- **Anti-Deferral check**: acceptable risk (resolution written, not re-reviewed)
- **Justification**:
  - Worst case: approval keeps issuing unbacked scopes or omits the issued/dropped lists without a test failing.
  - Likelihood: low — three cells and per-clause mutations are specified in C10.
  - Cost to fix: none now; Phase 2 writes the cells.
- **What settles it**: the three approve cells green, each clause red-proved.
- **Orchestrator sign-off**: acceptable-risk exception satisfied.

## Implementation Checklist

Derived in Phase 2 Step 2-1 from the contracts and the review rounds' code reads.

Files to add
- `prisma/migrations/<ts>_service_account_entry_grants/migration.sql` (C1: columns, table, enum, I3, I4, RLS, grants, repair)
- `src/lib/crypto/crypto-sa-grant.ts` (+ test), `cli/src/lib/crypto-sa-grant.ts` (+ test), `cli/src/__tests__/fixtures/sa-grant-vectors.json`, `scripts/generate-sa-grant-vectors.mjs`, `src/__tests__/sa-grant-parity.test.ts`, `scripts/__tests__/sa-grant-vectors-ci-filter.test.mjs`
- `src/lib/team/sa-grant-status.ts` (`classifySaGrant`, + test)
- Routes: `src/app/api/tenant/service-accounts/[id]/public-key/route.ts`, `src/app/api/teams/[teamId]/service-accounts/route.ts`, `src/app/api/teams/[teamId]/sa-grants/route.ts`, `src/app/api/teams/[teamId]/passwords/[id]/sa-grants/route.ts`, `.../sa-grants/[grantId]/route.ts`, `src/app/api/v1/sa/grants/route.ts`, `src/app/api/v1/sa/grants/[entryId]/route.ts` (each + test)
- `cli/src/lib/secret-store.ts`, `cli/src/commands/sa.ts` (+ tests)
- Integration tests under `src/__tests__/db-integration/` (grant guard/invalidation, races, repair migration, SA fetch audit failure)
- UI components for SA public-key panel, machine-access panel, grant/refresh dialogs (+ component tests)

Files to modify
- `prisma/schema.prisma`; `src/lib/crypto/crypto-team.ts` (`deriveEcdhAesKey`) + KAT in `crypto-team.test.ts`; `src/lib/crypto/crypto-aad.ts`; `cli/src/lib/crypto-aad.ts`
- `src/lib/auth/session/v1-auth.ts` (+ `v1-auth.test.ts`); `src/lib/constants/auth/service-account.ts` (`GRANTS_READ`, `SA_TOKEN_ISSUABLE_SCOPES`); `src/lib/validations/service-account.ts`; `src/app/api/tenant/access-requests/route.ts`; `src/app/api/tenant/access-requests/[id]/approve/route.ts`; `src/app/api/tenant/service-accounts/route.ts` (team check) and `[id]/route.ts` (key fields)
- `src/lib/constants/audit/audit.ts`; `messages/{en,ja}/AuditLog.json` and feature message files; API error codes + i18n; `src/lib/openapi-spec.ts`; `CLAUDE.md` endpoint tables
- UI: `service-account-card.tsx`, `access-request-card.tsx`, team entry detail, team settings, rotation dialog, member removal
- CLI: `cli/src/lib/secrets-config.ts`, `cli/src/commands/run.ts`, `cli/src/commands/env.ts`, `cli/src/index.ts`
- Gates/manifests: `scripts/rls-cross-tenant-tables.manifest`, `scripts/rls-cross-tenant-verify.sql`, `scripts/checks/{db-grants-manifest.json,app-role-denied-privileges.json,aad-scope-manifest.json,aad-golden-vectors.json,route-policy-manifest.json,bearer-passkey-gate-manifest.json,fail-closed-manifest.txt,stepup-route-paths.json,check-cli-shell-safety.mjs}`, `docs/security/crypto-domain-ledger.md`, grant-evidence baseline, `.github/workflows/ci.yml` app filter

Shared utilities to reuse (not reimplement)
- Crypto: `generateECDHKeyPair` / `importPublicKey` / `exportPublicKey` (`crypto-emergency.ts`), `deriveItemEncryptionKey`, `buildTeamEntryAAD`, `itemKeyIdsMatch` (`src/lib/team/team-item-key`)
- Auth/HTTP: `validateV1Auth`, `authOrToken`, `requireTeamPermission`, `requireRecentCurrentAuthMethod`, `enforceAccessRestriction`, `withRequestLog`, `parseBody`, `errorResponse`/`notFound`/`rateLimited`, `withTeamTenantRls`/`withTenantRls`
- Audit: `logAuditInTx`, `enqueueAuditInTx`, `teamAuditBase`
- Rate limiting: `src/lib/security/rate-limiters.ts` pattern; CLI `secure-file.ts`, `redirect-refusal.ts`, `blocked-keys.ts`
- Tests: `team-key-recipient-binding.integration.test.ts` conventions, `withFailingAudit` (from `departed-member-followups.integration.test.ts`), `redProofOverride` (from `session-revocation-residue-migration.integration.test.ts`)

CI gate parity (Step 2-1 item 7): CI runs 25 extracted gates (`extract-ci-checks.sh`); the `npm run check:*`, lint, typecheck and `typecheck:test` gates are run locally in Step 2-4 alongside `scripts/pre-pr.sh`. Terraform, license and npm-audit gates are unaffected by this diff (no infra or dependency change).
