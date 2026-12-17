# Code Review: service-account-entry-grants
Date: 2026-12-17T06:27:30Z
Review round: 3

## Changes from Previous Round
Initial review.

## Functionality Findings

### F1 [Major] SA grant audit actions sit in the membership group `group:team`, so team webhooks for member events also receive every SA fetch (R11)
- File: src/lib/constants/audit/audit.ts (inside `AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.TEAM]`). Also docs/operations/audit-log-reference.md.
- Problem: `group:team` holds membership events (TEAM_MEMBER_ADD/REMOVE/ROLE_UPDATE/SCIM_*). `TEAM_WEBHOOK_EVENT_GROUPS` (audit.ts) passes this group through unchanged, so a team webhook subscribed to `group:team` for membership changes now also receives `SA_ENTRY_GRANT_ACCESS`, which fires on every unattended fetch of every granted entry (the hourly or nightly job volume). It also receives `_ACCESS_REFUSED` and the create/refresh/revoke actions. The audit-log "team" filter mixes the same rows. The plan's C9 wording ("`SA_ENTRY_GRANT_*` in the team group") meant the team-scope group arrays (as opposed to the tenant ones), not the membership key.
- Fix: add a dedicated team-scope group, e.g. `AUDIT_ACTION_GROUP.MACHINE_ACCESS = "group:machineAccess"`, with the five `SA_ENTRY_GRANT_*` actions. It needs i18n, the audit-log-reference table, and `audit-action-group-coverage.test.ts` membership. Webhooks must still be able to subscribe to it explicitly.
  - Pair: a `group:team` subscriber no longer receives `SA_ENTRY_GRANT_ACCESS`, and a `group:machineAccess` subscriber does.
  - Red-proof each side separately.
  - Preserve: every action stays in exactly one team group and remains filterable in the team audit log.

### F2 [Minor] The grant POST answers `status: "live"` without the adjudicator, and grants or refreshes a trashed entry (R48)
- File: src/app/api/teams/[teamId]/passwords/[id]/sa-grants/route.ts (the locked entry read selects no `deleted_at`) and :291-294 (hard-coded `SA_GRANT_STATUS.LIVE`).
- Problem: a POST on a trashed entry succeeds and returns `status: live`. For the same grant, `classifySaGrant` (the declared single adjudicator) returns `paused/entry_trashed`, and so do the C4 lists and the C6 fetch. Today the client ignores the body (`submitSaGrant` reads only `res.status`), so the symptom is a wrong contract, not a wrong UI.
- Fix: select `deleted_at` (with the existing lock) and either:
  - (a) refuse a trashed entry with 409 (pair: an untrashed entry still answers 201/200), or
  - (b) derive the response `status` by calling `classifySaGrant` with the locked entry and account facts.
  - Boundary: a `deleted_at` set by a concurrent trash that commits before the entry lock is judged trashed.

### F3 [Minor] The CLI tells the operator to refresh a grant that is only paused
- File: cli/src/lib/v1-entry-failure.ts (`describeSaGrantFetchFailure`).
- Problem: every 409 `SA_GRANT_NOT_LIVE` prints "A team admin must refresh or re-create it". For `entry_trashed` (status `paused`), a refresh does not help: the POST accepts it (F2) and the grant stays paused. The fix is to restore the entry. `details.status` is in the body (v1 grants/[entryId] route:151-155) but is never read.
- Fix: branch on `details.status`:
  - `paused` → "the entry is in the trash / the account is inactive; restore or reactivate it" (keyed by the known reason);
  - `invalidated` → keep the refresh text.
  - Pair: one test per status, each red when the branch is removed.

### F4 [Minor] Two different sources decide whether a refresh needs the host fingerprint (R48)
- Files: src/lib/team/sa-grant-ui.ts (`selectBulkRefreshGrants` compares the server field `ecdhPublicKeyFingerprint`); src/components/team/security/team-sa-grants-card.tsx (bulk refresh calls `submitSaGrant` with `pastedFingerprint: null`); src/lib/team/sa-grant-client.ts (with a null paste, the computed fingerprint is never compared with anything).
- Problem: D19 records that the refresh dialog decides "same key" from the fingerprint the browser computes from `ecdhPublicKey`. The bulk path decides it from the server-served fingerprint field and then wraps to whatever key the server served. If the two served fields disagree, the server's own check rejects the POST with 409, so this is not a live bypass. Still, the "no paste needed" verdict has two semantics, and the client-side tripwire the plan describes is weaker on the bulk path than on the per-grant path. [Adjacent] this may overlap with Security's scope.
- Fix: give `submitSaGrant` an `expectedFingerprint` argument for the no-paste case: the grant's `recipientKeyFingerprint`, compared with the browser-computed fingerprint. Use it from both the dialog and the bulk card, and throw `FINGERPRINT_MISMATCH` before any wrap.
  - Pair: a matching row still posts.
  - Red-proof: remove the comparison and the mismatch cell goes red.

### F5 [Minor] `file:` secret refs resolve against the process cwd, not the config file
- File: cli/src/lib/secret-store.ts (`resolve(path)`); config refs are read in cli/src/lib/secrets-config.ts / sa-secrets.ts.
- Problem: a relative `tokenRef` / `keyRef` in `.passwd-sso-env.json` resolves against wherever `passwd-sso run` was started. Under launchd (scenario 1, E2) the cwd is `/`, so the same config that works from a shell finds no token and exits non-zero. `~` is not expanded either (`file:~/x` → `<cwd>/~/x`).
- Fix: in `validateServiceAccount`, either resolve relative `file:` refs against `dirname(configPath)`, or refuse non-absolute `file:` paths with a named `INVALID_REF`.
  - Pair: an absolute path is accepted unchanged.
  - Test: the same config loaded from two different cwds names the same file.

### F6 [Minor] Machine-access panel styling differs from its sibling section in the same entry detail (R8)
- File: src/components/team/security/machine-access-panel.tsx (bare `space-y-2`), :124-128 (`h4 text-sm font-medium` + `h-4 w-4` icon), :146 (`rounded-md border p-2` rows).
- Problem: the adjacent `TeamAttachmentSection` in the same `PasswordDetailInline` uses `space-y-3 rounded-lg border bg-muted/20 p-4` with a `text-sm text-muted-foreground` label and an `h-3.5 w-3.5` icon (src/components/team/forms/team-attachment-section.tsx). History rows use `rounded-lg border bg-muted/30 p-2` (entry-history-section.tsx). The new panel renders as an unframed block with a different header weight.
- Fix: use the sibling container, header and row classes.

### F7 [Minor] The live-grants notice uses a one-off amber palette (R8)
- File: src/components/team/security/sa-live-grants-notice.tsx (`border-amber-300 … dark:border-amber-700`, `p-2`).
- Problem: the established warning callouts use `border-amber-200 bg-amber-50 … dark:border-amber-800 dark:bg-amber-950` with `p-3` (qr-capture-dialog.tsx, travel-mode-indicator.tsx).
- Fix: match those classes.

### F8 [Minor] Entry-restore copy about resuming grants is missing (plan, Technical approach: "stated in the UI copy for both actions")
- Files: no trash/restore component or message is in `git diff main...HEAD --name-only`. Only the SA reactivation got a note (`saReactivateNote*`, service-account-card.tsx). The only restore mention is the passive reason text `saGrantReasonEntryTrashed` (messages/en/Team.json), which appears only after the fact in the panel.
- Problem: restoring a trashed team entry silently resumes serving it to every granted SA, and the restore action says nothing about it. The plan requires the copy on both deliberate resume actions.
- Fix: add the note to the team entry restore confirmation/success path (en + ja). If restore is per-entry only, a component test can assert the note renders when the entry has grants.

### F9 [Minor] Mapping `team` is not normalised like `entry` / `field`
- File: cli/src/lib/secrets-config.ts (validates a trimmed `team` but stores `rawMapping.team` untrimmed); cli/src/lib/sa-secrets.ts (exact compare).
- Problem: `"team": " <uuid>"` passes validation and then fails every fetch with "belongs to a different team".
- Fix: store `team: rawMapping.team?.trim()` alongside `entry` / `field`, and compare case-insensitively as the UUIDs elsewhere are.

### F10 [Adjacent] [Minor] The personal-vault path of `run` / `env` still lets a decrypted-text `SyntaxError` reach stderr — this may overlap with Security's scope
- Files: cli/src/commands/run.ts, cli/src/commands/env.ts (`JSON.parse(decrypted)`), both changed by this diff. The SA path guards the same call (sa-secrets.ts).
- Problem: V8's `SyntaxError` message embeds a prefix of the input. index.ts prints `err.message` (index.ts), so a malformed decrypted blob prints plaintext. This is a pre-existing defect in a changed file. run.ts and env.ts also now carry about 70 duplicated lines of SA/non-SA branching.
- Fix: wrap both parses the way sa-secrets does, with a fixed message naming the entry.
  - Pair: a valid blob still parses.
  - Preferably extract the shared resolve-one-mapping step for run/env so the guard exists once.

## Security Findings

### S1 [Major] The no-paste refresh paths (bulk and single) trust fingerprints the DB stores, so a DB-only attacker gets a real ItemKey wrapped to their own key. The plan says this case is covered (R49, R48)

- Files:
  - src/lib/team/sa-grant-ui.ts (`refreshNeedsFingerprintPaste`), :67 (`selectBulkRefreshGrants`)
  - src/components/team/security/team-sa-grants-card.tsx (bulk refresh calls `submitSaGrant` with `pastedFingerprint: null`)
  - src/components/team/security/sa-grant-dialog.tsx (single refresh skips the paste when the computed fingerprint equals `refreshGrant.recipientKeyFingerprint`)
  - src/lib/team/sa-grant-client.ts (with `pastedFingerprint === null`, nothing compares the key about to be wrapped to anything)
  - prisma/migrations/20261217000000_service_account_entry_grants/migration.sql (the guard judges a recipient-fingerprint rewrite only against the SA's *current* fingerprint)
- Problem: the plan (Technical approach, "Trust in the recipient key") names the control's class as a tripwire "against substitution by a party that does not control the served JavaScript (a tenant admin re-registering a key, **a DB-only attacker**)". The paste is skipped when two values agree: `grant.recipientKeyFingerprint` and the SA's fingerprint. The browser computes the SA's fingerprint from the key in the dialog, but bulk refresh reads it from the column. Both values come from rows a DB writer controls. A DB writer can line the two up on an attacker key, and the guard accepts that rewrite because all of its arms still hold. The two refresh paths also decide "same key" differently: the dialog uses the browser-computed fingerprint, while bulk uses the `ecdh_public_key_fingerprint` column and never recomputes the fingerprint against the grant's (R48). Only the server-side 409 then catches a key/column split.
- Attack path (attacker with write access to the DB as `passwd_app`, e.g. a leaked `DATABASE_URL` or an injection elsewhere; this attacker sees ciphertext only):
  1. Inside its own transaction, set `app.tenant_id` = victim tenant, then `UPDATE service_accounts SET ecdh_public_key = K_att, ecdh_public_key_fingerprint = F_att WHERE id = S`. `trg_service_accounts_sa_grants_invalidate` marks S's grants `SA_KEY_CHANGED`.
  2. `UPDATE service_account_entry_grants SET recipient_key_fingerprint = F_att, invalidated_reason = 'ITEM_KEY_CHANGED' WHERE service_account_id = S`. Because a non-invalidation column changed, `sa_entry_grant_guard` judges the row in full. Every arm passes: `item_key_id` still equals the entry's (no re-key happened), and `sa_fingerprint` compares F_att with F_att.
  3. A team OWNER/ADMIN sees "N grants need refresh (item key changed)" and clicks bulk refresh. `selectBulkRefreshGrants` selects the rows (reason ITEM_KEY_CHANGED, F_att == F_att), and `submitSaGrant` wraps the real ItemKey to K_att with no paste. The server's check (`account.ecdh_public_key_fingerprint === fingerprint`) passes, and step-up passes because the admin is legitimate. The single-refresh dialog behaves the same way: the computed F_att equals the grant's F_att, so no paste is asked for.
  4. The attacker reads the stored wrap from `service_account_entry_grants`, derives the key from ECDH with the private half of K_att, unwraps the ItemKey and decrypts `team_password_entries.encrypted_blob`. That gives the plaintext of every entry granted to S, with no access to served JS and no compromise of the SA host.
- Fix: decide the "same recipient key as before" verdict from something a DB writer cannot forge, and decide it in one place.
  (a) At create/refresh, the browser stores a MAC under a team-key-derived key (new HKDF info, e.g. "passwd-sso-sa-grant-recipient-v1") over (teamId, entryId, serviceAccountId, recipientKeyFingerprint, itemKeyId?), or binds the fingerprint into an existing team-key-authenticated field. The paste may be skipped only when that MAC verifies under the team key the admin holds AND equals the fingerprint the browser computes from the key it is about to wrap to.
  (b) Move the comparison into `submitSaGrant`. Replace `pastedFingerprint: null` with a required `expectedFingerprint` that is either the paste or the MAC-verified grant fingerprint, and refuse to compute any wrap unless it equals `saPublicKeyFingerprint(canonicalKey)`. Bulk and single refresh then share one adjudicator (R48).
  A cheaper alternative: drop the no-paste paths. Bulk refresh asks for one paste per SA, because all of an SA's grants share one key. Then narrow the plan's control-class sentence so it no longer claims coverage of a DB-only attacker (R49).
  Optional, and not sufficient alone: have the guard refuse a move of `invalidated_reason` from `SA_KEY_CHANGED` to anything else.
  Remedy floor:
  - Allow side: a bulk refresh after a genuine re-key, with an unchanged SA key and a valid MAC, still proceeds without a paste. A pasted, matching fingerprint still proceeds.
  - Red-prove separately: (i) a MAC that fails to verify forces a paste; (ii) a computed fingerprint that differs from the expected one leaves the wrap uncalled; (iii) on the bulk path, a mismatch between key and column leaves the wrap uncalled.
  - Fail closed: a legacy row with no MAC, or a team key that cannot be resolved, means a paste is required, not "same key".
  - Preserve: bulk refresh of genuine ITEM_KEY_CHANGED rows stays available.
  - Boundary: the fingerprint comparison is exact full-64-hex equality after lowercasing. No prefix or suffix ever matches.

### S2 [Minor] The CLI does not check that the entry the server served is the entry it asked for, so a forged response can put one granted secret into the env var meant for another

- File: cli/src/lib/sa-secrets.ts (and cli/src/lib/crypto-sa-grant.ts `openGrantedEntryBlob`, whose AAD context takes `entry.id` / `entry.teamId` from the response)
- Problem: `createSaBlobFetcher` checks `body.entry.teamId` only when `mapping.team` is configured, and never compares `body.entry.id` with `mapping.entry`. The unwrap AAD and the blob AAD are built from the response's own `entry.id`, so a response carrying a different granted entry decrypts cleanly.
- Attack path: a party that can shape the responses (a compromised server or a TLS-terminating proxy) answers `GET /api/v1/sa/grants/<A>` with entry B's ciphertext and wrap. B must be another live grant of the same SA, e.g. a production credential. The CLI decrypts B and exports B's `password` under the variable mapped to A, e.g. into a staging or less trusted child process. This is a confused-deputy disclosure, and the CLI has no "trust the server's label" path anywhere else.
- Fix: before unwrapping, require `body.entry.id.toLowerCase() === mapping.entry.toLowerCase()`, and build the AAD context from `mapping.entry` rather than from the response. Throw a named `SaGrantRefusedError("ENTRY_MISMATCH")`.
  - Allow side: a matching id, including different case, still decrypts.
  - Red-prove: a test that swaps entry and wrap for another grant of the same SA fails only because of the new check.

### S3 [Minor] Grant creation ignores the team's `allowSharing` policy, which the sibling route for sharing team entries enforces (R3/R17)

- File: src/app/api/teams/[teamId]/passwords/[id]/sa-grants/route.ts (POST transaction). Sibling: src/app/api/share-links/route.ts (`assertPolicyAllowsSharing(teamEntry.teamId)`).
- Problem: a grant is a new channel that sends an entry's plaintext key off the platform to a non-human principal. Grant creation does not consult `TeamPolicy.allowSharing`, and the plan does not discuss it (grep of plan and deviation log: only NFR3 mentions policy, and only IP restriction).
- Attack path: the team OWNER sets `allowSharing=false`. A team ADMIN (TEAM_UPDATE) grants a production entry to a team-bound SA whose host they can reach. The secret leaves despite the policy, and the only trace is an audit row. This is Minor only because the same TEAM_UPDATE permission can flip the policy, and that flip is itself an audited, visible policy change.
- Fix: inside the POST transaction, before writing, call `assertPolicyAllowsSharing(teamId)` (map `PolicyViolationError` to 403), or add a dedicated `allowMachineAccess` flag and enforce it there. Otherwise, record in the plan why a team-bound SA is outside `allowSharing`.
  - Allow side: with the default `allowSharing=true`, grants still succeed.
  - Red-prove: with `allowSharing=false`, the request returns 403, no row is written and no audit entry is enqueued.

## Testing Findings

### T1 [Major] A CLI-only change skips the root parity test, and nothing on the CLI side checks the reason list
- File: src/__tests__/sa-grant-parity.test.ts; scripts/__tests__/sa-grant-vectors-ci-filter.test.mjs; .github/workflows/ci.yml (app filter)
- Problem: `sa-grant-parity.test.ts` is the first root test that imports CLI source modules: `cli/src/lib/crypto-aad`, `cli/src/lib/crypto-sa-grant` and `cli/src/lib/v1-entry-failure`. The existing precedent (`anchor-manifest.unit.test.ts`) reads only the shared fixture. The `app` path filter lists only the vector JSON from cli/, and `sa-grant-vectors-ci-filter.test.mjs` ("the only cli/ entries in the app filter are the vector files") locks that in. So a PR that changes only `cli/src/lib/v1-entry-failure.ts` (for example, dropping a reason from `GRANT_NOT_LIVE_REASONS`) runs only the CLI job. The one assertion that pins `GRANT_NOT_LIVE_REASONS` to `SA_GRANT_REASON` (parity test line 143) is in the root suite, and no CLI test has an equivalent: grep of cli/src/__tests__ for `GRANT_NOT_LIVE_REASONS` finds no match. The drift is caught only on the next unrelated app PR, which turns red for a change it did not make. The same applies to the "a fresh web wrap opens in the CLI" cell for CLI crypto changes. The frozen-vector cells in `cli/src/__tests__/unit/crypto-sa-grant.test.ts` cover the crypto, so the reason list is the part with no CLI-side check.
- Fix: Follow the fixture pattern the audit-anchor vectors use. Have `scripts/generate-sa-grant-vectors.mjs` write `reasons: Object.values(SA_GRANT_REASON)` into `sa-grant-vectors.json`. The CLI suite asserts `[...GRANT_NOT_LIVE_REASONS].sort()` equals `fixture.reasons.sort()`; the root suite asserts the fixture equals `SA_GRANT_REASON`. Each side then fails in its own job. Allow side: the unchanged list still passes both. Red-prove each side separately: drop one reason from the CLI set (CLI job turns red), then add one to `SA_GRANT_REASON` (root job turns red). The alternative is to add the three cli/src/lib files to the `app` filter and widen the ci-filter test's allowlist to match. That keeps the cross-import but makes every CLI-lib PR run the full app suite.

### T2 [Major] The E2E spec dropped the planned rekey → invalidated → refresh → live leg, and the deviation log does not record it
- File: e2e/tests/sa-entry-grant.spec.ts (header at lines 4-5; tests at 77-170); plan docs/archive/review/service-account-entry-grants-plan.md
- Problem: The plan's E2E is: register key → wrong fingerprint → right fingerprint → live → **rekey entry → invalidated → refresh → live** → revoke. The spec goes straight from live (line 139) to revoke (line 159). The refresh dialog's browser path is therefore never exercised end to end. That path covers: the dialog deciding from the browser-computed fingerprint (D19), the re-wrap to the new ItemKey, the POST answering 200 on refresh, and the list going back to live. It is covered only by component tests with a mocked submit and by route-level integration tests that build the refresh body in test code. The only E2E note in the deviation log is "type-checked and linted only … has not run", so this spec runs for the first time in CI.
- Fix: Add two serial tests between "the right fingerprint…" and "revoking…":
  - Rekey the entry, by editing it in a way that mints a new ItemKey, or through the rekey flow on the key-rotation page. Assert the `sa-grant-row` shows the invalidated text (ITEM_KEY_CHANGED copy).
  - Open Refresh. Assert that no fingerprint input is shown (same SA key), confirm, assert exactly one more POST to the grant endpoint, and assert the row returns to Live.
  Allow side: the refresh succeeds without a paste. Deny pairing: the existing wrong-fingerprint cell. Run the spec locally once against the dev server on :3001 before relying on the CI run.

### T3 [Minor] The CLI's ItemKey zeroization in `openGrantedEntryBlob` is untested; removing it leaves the whole CLI suite green
- File: cli/src/lib/crypto-sa-grant.ts (`itemKey.fill(0)` in the `finally`); tests in cli/src/__tests__/unit/crypto-sa-grant.test.ts (only the shared-secret cell at line 202)
- Problem: The R39 class fix claims each zeroization site is test-pinned. On a scratch copy (/tmp/tri-U6xUeF/cli, with `node_modules` symlinked), replacing line 291's `itemKey.fill(0);` with a comment left `npx vitest run src/__tests__` green: 623 passed, 8 skipped. The 8 skips are the real-CLI-process cells, which fail to resolve tsx from the copy. Neither the CLI unit tests, `sa-mode.test.ts`, nor the root parity test asserts that the unwrapped ItemKey is wiped after the blob is opened, or on the throw path for a tampered blob. The wrong-length `fill(0)` at line 228 (web twin: src/lib/crypto/crypto-sa-grant.ts) is likewise unpinned, though that branch is hard to reach.
- Fix: In the CLI crypto test, spy on `crypto.subtle.importKey` for the raw HKDF import that `deriveItemEncryptionKey(itemKey)` makes (the same `spyOnHkdfImports` pattern, filtered to the ItemKey import). Call `openGrantedEntryBlob` with the fixture and assert all of the following:
  - the captured view was non-zero at call time (positive control);
  - the view is all-zero after the call resolves;
  - the view is all-zero after a tampered `encryptedBlob` rejects (the `finally` arm);
  - the plaintext is still returned (allow side).
  Red-prove by removing line 291 alone.

### T4 [Minor] The manual test's E2-2 expected result names a non-existent audit action and cannot show a crash loop after a revoke
- File: docs/archive/review/service-account-entry-grants-manual-test.md
- Problem: E2-2 revokes the grant and then expects "one `SA_ENTRY_GRANT_REFUSED` (or 404) row". There is no `SA_ENTRY_GRANT_REFUSED` action; the action is `SA_ENTRY_GRANT_ACCESS_REFUSED` (src/lib/constants/audit/audit.ts). A revoke also deletes the grant, so the fetch answers 404 and writes no audit row (`[entryId]/route.ts`, pinned by the route test "returns 404 and writes no audit row"). The step can therefore never produce the `_REFUSED` row it expects. The plan's E2 goal ("a crash loop is visible as repeated `_REFUSED` rows", plan:166) needs a grant that still exists but is not live.
- Fix: Change E2-2 to invalidate the grant instead of revoking it, for example by rekeying the entry or registering a different SA key. Expect a non-zero exit, a 409 `SA_GRANT_NOT_LIVE` message, and exactly one `SA_ENTRY_GRANT_ACCESS_REFUSED` row per firing. Optionally add an E2-3 that revokes and expects a 404 message with zero new audit rows.

## Adjacent Findings
- F10 [Minor] (Functionality → Security): the personal-vault path of `run` / `env` lets a decrypted-text `SyntaxError` reach stderr. Routed to the fix list with the other Round 1 findings.

## Quality Warnings
None. The local LLM was unavailable (HTTP 400), so merge-findings did not run; the findings were deduplicated by hand. S1 and F4 share a root cause (where a refresh's fingerprint comes from) and are resolved together.

## Seed Finding Disposition
Seed unavailable — no dispositions to record (all three experts).

## Recurring Issue Check
### Functionality expert
- R1: checked — reuse of itemKeyIdsMatch, unwrapItemKeyFromWrap, logAuditInTx, enqueueAuditInTx, withNoStore confirmed. The run/env branch duplication is noted in F10.
- R2: checked — reasons and statuses come from SA_GRANT_REASON/STATUS; the CLI copy is pinned by sa-grant-parity (D-log R2).
- R3: checked — the C10 issuable-scope switch reaches the schema, both access-request schemas, both UI lists and approve; the zeroization class was covered in the self-check.
- R4: checked — no new dispatch; the webhook subscription effect is F1.
- R5: checked — C5 and C3 writes and their audits share one tx; the revoke now locks the entry first.
- R6: checked — grants cascade on SA, entry and team delete; the SA→team SetNull path is moot because grants cascade with the team.
- R7: checked — no selectors or routes renamed; the new spec only (E2E edits by the orchestrator ignored as instructed).
- R8: findings F6, F7.
- R9: checked — v1 fetch uses enqueueAuditInTx in the reading tx; no fire-and-forget on the grant paths.
- R10: checked — sa-grant-status imports team-key-resolution, not team-item-key (client-safe), and no cycle was observed.
- R11: finding F1.
- R12: checked — the seven actions are in AUDIT_ACTION, VALUES, groups and the AuditLog i18n.
- R13: N/A — no dispatch loop.
- R14: checked — passwd_app gets SELECT/INSERT/UPDATE/DELETE and TRUNCATE/REFERENCES/TRIGGER are revoked; no worker role is granted access.
- R15: checked — no env-specific values; the repair uses a zero-UUID tenant placeholder under bypass.
- R16: checked — the CLI keychain backend is darwin-only by design (E1/E2 manual).
- R17: checked — all new routes use withRequestLog, parseBody, handleAuthError and the limiters.
- R18: checked — route-policy, stepup and fail-closed manifests are updated in the diff.
- R19: checked — route tests mock new helpers (spot-checked imports only).
- R20: N/A.
- R21: N/A (no sub-agent in this review).
- R22: checked — v1-auth discriminated union; the four existing callers read only the shared fields.
- R23: checked — the grant dialog resets the paste on SA change; the computed fingerprint is keyed to the selected key.
- R24: checked — the ADD CHECK on new all-NULL columns is reasoned in destructive-migration-baseline (D2).
- R25: checked — write-read consistency: invalidated_reason enum ↔ SaGrantFacts union; the ecdh fingerprint hex CHECK matches the lowercase saPublicKeyFingerprint output, and the POST lowercases.
- R26: checked — the confirm button disabled state is accompanied by mismatch/match text.
- R27: N/A.
- R28: N/A.
- R29: checked — every cited file:line was re-opened (audit.ts/950-955, route.ts/291-294, v1-entry-failure.ts, secret-store.ts, run.ts, env.ts, secrets-config.ts).
- R30: N/A.
- R31: checked — key clear, revoke and keygen --replace each have an explicit confirmation or flag.
- R32: N/A — no new long-running process.
- R33: checked — ci.yml app filter has the fixture path and is pinned by a test.
- R34: F10 (pre-existing in a changed file) raised rather than deferred.
- R35: checked — the manual test doc exists (service-account-entry-grants-manual-test.md).
- R36: checked — no suppressions observed in the reviewed files.
- R37: checked — user strings avoid internal tokens (the CLI names reason codes only).
- R38: checked — invalidation is persistent and revived only by a full-guard refresh; paused is transient by design.
- R39: checked — ItemKey zeroed in submitSaGrant and the CLI open (self-check fixed the class).
- R40: checked — the 409 details shape is read by the CLI from `details` (D9).
- R41: F8 (declared copy absent); C10 removes unbacked scopes.
- R42: checked — the item_key_id writer member set is enumerated in the plan and covered by the trigger, not by the writers.
- R43: N/A.
- R44: N/A.
- R45: N/A.
- R46: checked — the self-check widened Rule D of check-cli-shell-safety.
- R47: N/A.
- R48: findings F2, F4.
- R49: checked — the plan declares the fingerprint tripwire class and the Keychain non-isolation.
- R50: N/A for this perspective.
- R51: checked — the C5 decision is made on the locked rows the write uses.
- R52: checked — key PUT extends lockFootholdWriter reach (D15).
- R53: N/A.
- R54: checked — the triggers save and restore app.bypass_* transaction-locally.
- R55: N/A.
- R56: N/A.
- R57: checked — all lists order by (createdAt, id); the SA list orders by (name, id).

### Security expert

- R1 (shared utility reimplementation): OK. `deriveEcdhAesKey` was generalised from `deriveTeamWrappingKey` (src/lib/crypto/crypto-team.ts). The routes use the existing helpers: withTenantRls, withTeamTenantRls, lockFootholdWriter, requireRecentCurrentAuthMethod, withNoStore, enqueueAuditInTx. The CLI twin is a declared twin with shared vectors.
- R2 (hardcoded constants): OK. HKDF info, wrap version and scopes are constants. The CLI `GRANT_NOT_LIVE_REASONS` mirror is pinned by the sa-grant-parity test.
- R3 (incomplete pattern propagation): see S3 (allowSharing). The v1 routes apply enforceAccessRestriction and the limiter like the existing v1 routes.
- R4 (event dispatch gaps): N/A. No webhook dispatch was added. Audit actions are registered in the team group.
- R5 (transaction wrapping): OK. Grant create/refresh/revoke and key register/clear each run in one transaction with an in-transaction audit write.
- R6 (cascade delete orphans): OK. FKs cascade from SA, entry and team. created_by is RESTRICT, matching the existing SA pattern.
- R7 (E2E selector breakage): N/A to security.
- R8 (UI pattern inconsistency): N/A to security.
- R9 (fire-and-forget transaction boundary): OK. The fetch audit uses enqueueAuditInTx in the reading transaction, and a failure means 5xx with no body.
- R10 (circular module dependency): OK. sa-grant-status imports team-key-resolution, not team-item-key, on purpose.
- R11 (display group vs subscription group): N/A.
- R12 (enum/action group coverage): OK. Seven AuditAction values in the migration, the constants and i18n.
- R13 (re-entrant dispatch loop): OK. The invalidation UPDATE re-enters the guard, which takes its early pure-invalidation return.
- R14 (DB role grant completeness): OK. passwd_app only; TRUNCATE/REFERENCES/TRIGGER revoked; manifest updated.
- R15 (hardcoded environment values in migrations): OK. The role is guarded with IF EXISTS.
- R16 (dev/CI parity): N/A.
- R17 (helper adoption coverage): see S3. Otherwise OK.
- R18 (allowlist/safelist sync): OK. route-policy, stepup-route-paths, raw-sql and fail-closed manifests updated.
- R19 (test mock alignment): out of scope (test perspective).
- R20 (multi-statement preservation in mechanical edits): OK. The deriveEcdhAesKey call sites keep HKDF_TEAM_WRAP_INFO.
- R21 (subagent completion vs verification): N/A (no subagent edits reviewed).
- R22 (perspective inversion for established helpers): OK.
- R23 (mid-stroke input mutation): N/A.
- R24 (additive + strict constraint in one migration): OK. A new table, with nullable columns plus CHECKs on new columns only.
- R25 (persist/hydrate symmetry): OK. Canonical JWK stored; fingerprint recomputed from it.
- R26 (disabled-state UI cue): N/A.
- R27 (numeric range in user strings): N/A.
- R28 (toggle label grammar): N/A.
- R29 (citation accuracy): every file:line above was re-opened (grep -n); the attack in S1 was walked against the guard's arms as written in the migration.
- R30 (Markdown autolink footguns): N/A.
- R31 (destructive operations without confirmation): OK. Key clear and revoke use step-up and confirmation dialogs.
- R32 (runtime artifact boot smoke): N/A.
- R33 (CI config duplicates): N/A.
- R34 (pre-existing bug deferred): none raised. Noted outside the changed files: `checkTeamAccessRestriction` (src/lib/team/team-policy.ts) has no non-test caller, so it is not raised here.
- R35 (manual test plan): present (docs/archive/review/service-account-entry-grants-manual-test.md).
- R36 (suppression as a fix): none seen.
- R37 (internal jargon in user strings): not assessed (UI scope).
- R38 (state machine): OK. "invalidated" needs a refresh, judged in full; "paused" is derived, not persisted.
- R39 (zeroization): OK. ItemKey copies zeroed in wrap, unwrap and the CLI; the ECDH sharedBits zeroed after import. The private key as a JS string is an inherent limit, and the plan documents it.
- R40 (serialization shape vs strict consumer): OK. 409 details sit under `details`, and the CLI reads them there.
- R41 (declared capability without a backing path): OK. Unbacked SA scopes were removed from issuance, and JIT approval drops them and refuses an empty result.
- R42 (class-membership derivation): the grant as a departure foothold was decided in the plan and recorded in foothold-member-set.test.ts. Not re-raised.
- R43 (fix-induced boundary widening): OK. SA create now checks the team's tenant (a tightening).
- R44 (gate exit status via a lossy channel): N/A.
- R45 (gate scaling): N/A.
- R46 (scope-blind binding resolution): N/A.
- R47 (surface-form adjudication): OK. The JWK is parsed and canonicalised and the point is validated by importKey; keychain service names are allowlisted by regex and the keychain line carries hex only.
- R48 (parallel adjudicators): S1 (bulk refresh adjudicates "same key" from the column, the dialog from the computed fingerprint).
- R49 (claim stronger than the implementation): S1 (the DB-only-attacker coverage claim).
- R50 (verification preconditions): N/A.
- R51 (decision bound to a name): OK. File secrets are opened with O_NOFOLLOW and judged by fstat on the descriptor.
- R52 (control reach extended without re-audit): OK. lockFootholdWriter was added to key PUT; DELETE exemption is recorded (D15).
- R53 (numeric gate threshold): N/A.
- R54 (suspension through ambient context state): OK. The guard and both triggers save, set and restore bypass_* transaction-locally; between set and restore, the guard only reads, and the invalidation triggers only UPDATE grants by NEW.id.
- R55 (in-band sentinel): OK.
- R56 (progress-marker heal direction): N/A.
- R57 (ordering key without a total order): OK. Lists order by (createdAt, id).
- RS1 (timing-safe comparison): N/A. Fingerprints are public values; no secret is compared.
- RS2 (rate limiters on new routes): OK. All new routes are limited; the v1 limiter is keyed per SA, before lookup.
- RS3 (input validation at boundaries): OK. Strict Zod schemas, UUID params, hex lengths, a 1 KiB JWK cap and a wrap-version allowlist.
- RS4 (personal data in committed artifacts): none seen.
- RS5 (externally supplied security parameter): OK. wrapVersion is allowlisted server-side and in the CLI; the CLI refuses aadVersion ≠ 1 and itemKeyVersion < 1.
- RS6 (escape-character ordering): N/A.

### Testing expert
- R1: Checked. Integration tests reuse `session-request.ts` (seedSession/requestWithSession), `failing-audit.ts` (extracted withFailingAudit), race-helpers, and `helpers.ts`. The local `jsonRequest` is test-local and acceptable. No issue.
- R2: Checked. Reason strings are pinned by `sa-grant-parity.test.ts`; CI reach gap → T1.
- R3: Checked. Zeroization propagated across web/CLI/extension; one CLI site unpinned → T3.
- R4: N/A.
- R5: Checked. Lock-order and FOR UPDATE / FOR SHARE cells exist in route tests and integration races. No issue.
- R6: Checked. The cascade cell is present (service-account-entry-grants.integration.test.ts). No issue.
- R7: Checked. E2E selectors use unique `${ts}` names, testids and role-plus-name; no phantom matches found. No issue.
- R8: N/A (testing scope).
- R9: N/A.
- R10: N/A.
- R11: N/A.
- R12: Checked. `SA_GRANT_FIXTURE_MATRIX` drives the adjudicator, route and v1-fetch tables. No issue.
- R13: N/A.
- R14: Checked. The grant-evidence/db-grants manifests are updated; verified by the integration runner (not run here).
- R15: N/A.
- R16: Checked. The parity test is not reached in the CLI-only CI path → T1.
- R17: Checked. No issue.
- R18: Checked. The app path filter is updated for the vectors; source files not included → T1.
- R19: Checked. Mock shapes match the route selects (resumableGrantCount findMany select vs mock rows; `$queryRaw` dispatch by SQL text in the public-key test is paired with SQL-shape assertions). No issue.
- R20: N/A.
- R21: N/A.
- R22: N/A.
- R23: N/A.
- R24: N/A (testing scope).
- R25: N/A.
- R26: Checked. Disabled-confirm cells exist in the dialog and E2E. No issue.
- R27: N/A.
- R28: N/A.
- R29: Checked. Plan and deviation citations spot-checked. The manual test cites a non-existent action → T4. D17 and D15 claims match the tests read.
- R30: N/A.
- R31: N/A.
- R32: N/A.
- R33: Checked. The ci.yml filter has no duplicate config. No issue.
- R34: Checked. No deferred pre-existing test defects found.
- R35: Checked. A manual test plan is present; E2-2 is defective → T4.
- R36: Checked. No skip/only/suppression in the new tests (the `skipIf(darwin)` is a platform split). No issue.
- R37: N/A.
- R38: N/A.
- R39: Checked → T3.
- R40: Checked. The 409 `details.reason` shape is covered on both server (route test) and CLI (sa-mode). No issue.
- R41: N/A.
- R42: Checked. The bulk-refresh selector matrix enumerates the exclusion classes. No issue.
- R43: N/A.
- R44: N/A.
- R45: N/A.
- R46: Checked. The check-cli-shell-safety self-test covers argv passed through a helper parameter. No issue.
- R47: N/A.
- R48: Checked. The single-adjudicator test (`src/__tests__/api/sa-grant-adjudicator.test.ts`) runs four routes over one matrix. No issue.
- R49: Checked → T3. The zeroization claim is stronger than what the tests pin.
- R50: Checked. The E2E has not run locally (deviation log) → part of T2.
- R51: N/A.
- R52: N/A.
- R53: N/A.
- R54: N/A.
- R55: N/A.
- R56: N/A.
- R57: N/A.
- RT1: Checked. The fake `security` binary rejects a non-`-U` add over an existing item, so the `-U` cells are real; Prisma mocks match the selects. No issue.
- RT2: Checked. The secret-store seam (`platform`, `securityBin`) and the injected store/readStdin keep things testable. No issue.
- RT3: Checked. Shared fixtures live in `sa-grant-fixtures.ts` and `sa-grant-vectors.json`. No issue.
- RT4: Checked. Race cells have uncontended controls (integration :581, :994). No issue.
- RT5: Checked. Integration tests call the production route handlers. No issue.
- RT6: Checked → T3. `openGrantedEntryBlob`'s wipe is unpinned.
- RT7: Checked. T3 was proven by a surviving mutant. The other red-proofs in the deviation log are plausible from reading the tests; not re-executed.
- RT8: Checked. Denial cells assert that no lookup, no audit and no write happen (`expectNothingTouched`), not only the status. No issue.
- RT9: Checked. Web↔CLI twin parity goes through the fixture plus the cross-import; CI reach → T1.
- RT10: Checked. Allow cells are paired (SA with scope → 200; right fingerprint → POST; positive controls on audit failure). No issue.
- RT11: Checked. CLI tests use mkdtemp plus `afterEach` rmSync and a fake-security cleanup. E2E leaves its team and SA (the CI DB is per run). Minor; not raised.


## Environment Verification Report
- E2E `e2e/tests/sa-entry-grant.spec.ts` (+ `teams.spec.ts`): **verified-local** — `npx playwright test --config e2e/playwright.config.ts --project=chromium e2e/tests/sa-entry-grant.spec.ts e2e/tests/teams.spec.ts` against a dev server on a scratch worktree and the `passwd_sso_e2e` database: 11 passed, including the new re-key → needs refresh → refresh (paste) → live legs. The global teardown's `audit_outbox` PENDING refusal is pre-existing and runs after the tests (no outbox worker on the E2E database; CI uses a fresh database per run).
- Real-DB integration (`service-account-entry-grants`, `service-account-grant-routes`, `service-account-tenant-fk`): **verified-local** — `npm run test:integration -- service-account`: 3 files, 80 tests passed on a per-run scratch database.
- Manual E1/E2 (macOS Keychain, launchd on z1mn): blocked-deferred in round 1; **run on 2026-12-17, all steps pass** (see Manual verification below and the results table in `service-account-entry-grants-manual-test.md`).

## Resolution Status

### Round 1

#### S1 [Major] No-paste refresh trusted DB-stored fingerprints — Fixed
- Action: removed every no-paste path. `submitSaGrant` now requires `pastedFingerprint: string` and computes no wrap unless it equals the fingerprint the browser computes from the key it wraps to. The refresh dialog always asks for the paste; the old-vs-new key comparison only picks the explanatory copy. Bulk refresh groups the offered `ITEM_KEY_CHANGED` rows by service account and asks for one paste per SA (all of an SA's grants share its key); `refreshNeedsFingerprintPaste` / `selectBulkRefreshGrants` were replaced by `selectBulkRefreshGroups`, which only decides what is offered. Plan Technical approach ("Trust in the recipient key"), UI and test sections updated so the control-class claim matches the code.
- Alternatives searched: a team-key MAC over the grant's recipient fingerprint (lets a genuine re-key skip the paste) — rejected for this PR: a new HKDF domain, a schema column and a migration for a convenience, while one paste per SA keeps bulk refresh usable.
- Modified files: `src/lib/team/sa-grant-client.ts`, `src/lib/team/sa-grant-ui.ts`, `src/components/team/security/sa-grant-dialog.tsx`, `src/components/team/security/team-sa-grants-card.tsx`, `messages/{en,ja}/Team.json`, plan.
- Tests (red-proved on scratch copies, control first): `sa-grant-client.test.ts` "computes no wrap when nothing was pasted…" (mutant: comparison disabled); `sa-grant-dialog.test.tsx` "demands the fingerprint even when the SA key is the one the grant names" (mutant: paste skipped when the key is unchanged); `team-sa-grants-card.test.tsx` "refreshes nothing until the host fingerprint is pasted…" (mutant: gate removed).

#### F4 [Minor] Two sources decided whether a refresh needs the paste — Fixed with S1
- Action: there is no "needs a paste" verdict any more; both paths go through `submitSaGrant`'s single comparison.

#### F1 [Major] SA grant actions in the membership group `group:team` — Fixed
- Action: new team-scope group `AUDIT_ACTION_GROUP.MACHINE_ACCESS = "group:machineAccess"` holding the five `SA_ENTRY_GRANT_*` actions; removed from `group:team`. Labels in the team webhook card and team audit-log filter, `groupMachineAccess` in `messages/{en,ja}/AuditLog.json`, its own section and group row in `docs/operations/audit-log-reference.md` (team scope now 11 groups), plan C9 wording.
- Test: `audit.test.ts` "delivers %s through group:machineAccess only, not to group:team subscribers" — each action is in the machineAccess webhook/filter group and absent from `group:team`; red-proved by putting `SA_ENTRY_GRANT_ACCESS` back into `group:team`.

#### F2 [Minor] Grant POST answered `live` without the adjudicator and accepted a trashed entry — Fixed (option b)
- Action: the locked entry read now selects `deleted_at`; the response `status` is `classifySaGrant` over the written grant and the locked entry/account facts, so a grant on a trashed entry answers `paused`. A grant on a trashed entry stays allowed (it resumes on restore, as every other paused grant does).
- Tests: route test "answers the adjudicator's paused status for a grant on a trashed entry" (red-proved by passing `deletedAt: null`) and "reads deleted_at in the locked entry read"; the real-DB route suite exercises the new SELECT.

#### F3 [Minor] CLI told the operator to refresh a paused grant — Fixed
- Action: `describeSaGrantFetchFailure` branches on `details.status`: `paused` names the remedy (restore the entry / reactivate the SA); `invalidated` keeps the refresh text.
- Tests: `sa-mode.test.ts` one cell per paused reason, plus the invalidated cell now asserts the refresh text; red-proved by disabling the paused branch.

#### F5 [Minor] Relative `file:` refs resolved against the cwd — Fixed
- Action: `loadSecretsConfig` resolves a relative `file:` `tokenRef` / `keyRef` against the config file's directory; absolute `file:` and `keychain:` refs are unchanged. Manual test E2-1 notes it.
- Tests: `secrets-config.test.ts` — the same config loaded from `/` and from the tmp dir names the same files; absolute/keychain refs unchanged. Red-proved by returning the ref unchanged.

#### F6 [Minor] Machine-access panel styling — Fixed
- Action: container `space-y-3 rounded-lg border bg-muted/20 p-4`, muted `h-3.5` header icon and rows `rounded-lg border bg-muted/30 p-2`, matching the attachment and history sections of the same detail.

#### F7 [Minor] Live-grants notice palette — Fixed
- Action: `border-amber-200 … dark:border-amber-800 … p-3`.

#### F8 [Minor] Entry-restore copy missing — Fixed
- Action: the team trash (both layouts) and the team bulk-restore confirmation say that restoring an entry resumes serving it to the service accounts it was granted to (`Trash.restoreResumesGrants`, en/ja). Restore has no confirmation by design (INV-C9.2), so the copy sits on the trash view.
- Test: `entry-list-view.test.tsx` — shown in the team trash, absent from the personal trash; red-proved by removing both render sites.

#### F9 [Minor] Mapping `team` not normalised — Fixed
- Action: `team` is trimmed and stored like `entry` / `field`; the CLI compares served `teamId` case-insensitively.
- Test: `sa-mode.test.ts` "accepts a configured team that differs only in case and surrounding whitespace"; red-proved by dropping the trim.

#### F10 [Minor] Decrypted-text `SyntaxError` reached stderr — Fixed across the class
- Action: member set derived from the property (decrypted plaintext → `JSON.parse` → any surface), not from the two reported lines: `grep -n "JSON.parse" cli/src/commands/*.ts cli/src/lib/*.ts` and reading each. Surfacing members: `run.ts`, `env.ts` (top-level prints `err.message`), `agent.ts` (warns with `err.message`), `agent-decrypt.ts` (returns `err.message` to the socket client). Non-surfacing members (`export.ts`, `get.ts`, `list.ts`, `totp.ts` swallow) and `sa-secrets.ts` were moved too, so every decrypted parse goes through one helper, `parseDecryptedJson` (`cli/src/lib/crypto.ts`), which throws a fixed message naming only the entry.
- Tests: helper unit cell plus one cell each for `run`, `env` and `agent` asserting the plaintext marker never appears; red-proved by letting the `SyntaxError` through the helper (4 cells red).

#### S2 [Minor] CLI did not bind the served entry to the requested one — Fixed
- Action: `createSaBlobFetcher` refuses a response whose `entry.id` differs (case-insensitively) from the mapping's `entry` before unwrapping. The AAD keeps using the served id, which equals the requested one past the check.
- Tests: `sa-mode.test.ts` "refuses a response that serves another entry…" (red-proved by disabling the check) and "accepts the served entry when the configured id differs only in case".

#### S3 [Minor] Grant creation ignores `allowSharing` — Accepted
- **Anti-Deferral check**: acceptable risk.
- **Justification**:
  - Worst case: a team ADMIN grants an entry to a team-bound service account while the team OWNER has set `allowSharing=false`; the plaintext reaches that host.
  - Likelihood: low — the same `TEAM_UPDATE` permission that grants can also turn `allowSharing` back on, so the policy does not bound this actor; the grant additionally needs step-up, the host's fingerprint pasted from the host, and is audited (`SA_ENTRY_GRANT_CREATE`, now in its own subscribable group).
  - Cost to fix: about 10 lines, but it changes what an existing policy means: `allowSharing` is labelled and documented as "Allow share link creation" (`messages/en/TeamPolicy.json`) — links to unauthenticated recipients. Enforcing it on grants to a tenant-registered principal silently widens the policy for every team that has it off. A dedicated `allowMachineAccess` policy is a product decision outside this review.
- **Orchestrator sign-off**: acceptable-risk exception satisfied with the three values above; no code change.

#### T1 [Major] CLI-only change skipped the root reason pin — Fixed
- Action: `scripts/generate-sa-grant-vectors.mjs` writes `reasons` (sorted `SA_GRANT_REASON` values) into the vector fixture and verifies it (a plain run rewrites only that member). The CLI suite pins `GRANT_NOT_LIVE_REASONS` to `fixture.reasons`; the root parity test pins the fixture to `SA_GRANT_REASON`. Each side now fails in its own job.
- Tests: red-proved separately — dropping a reason from the CLI set turns the CLI cell red; adding a reason to `SA_GRANT_REASON` turns the root cell red.

#### T2 [Major] E2E skipped the re-key → refresh → live leg — Fixed
- Action: two serial tests between "live" and "revoke": the grant's re-key invalidation is written as the `item_key_id` trigger writes it (`invalidateSaGrantsForItemKeyChange`, e2e DB helper), the row then shows "needs refresh" with the re-keyed reason; Refresh asks for the host fingerprint (S1), the confirm stays disabled until the paste, one more POST is sent, and the row is live again. Driving the rotation and re-key UI itself is left to its own specs; the production re-key route → trigger → invalidation path is covered by the real-DB suite.
- Verified locally (see Environment Verification Report).

#### T3 [Minor] CLI ItemKey zeroization untested — Fixed, and a residue closed
- Action: writing the test showed `deriveItemEncryptionKey` imported a `toArrayBuffer` **copy** of the ItemKey, which the `finally` never zeroed. It now passes the view itself (the web twin's `toArrayBuffer` is already a cast).
- Tests: `crypto-sa-grant.test.ts` "openGrantedEntryBlob key material hygiene" — the imported view is non-zero at use and all-zero after success and after a tampered blob rejects; the plaintext is still returned. Red-proved twice: removing `itemKey.fill(0)` and restoring the copy each turn both cells red.

#### T4 [Minor] Manual test E2-2 named a non-existent action — Fixed
- Action: E2-2 invalidates the grant (re-key or a different SA key) instead of revoking it and expects one `SA_ENTRY_GRANT_ACCESS_REFUSED` row per firing; new E2-3 revokes and expects a 404 message with no audit row.

#### Verification (round 1)
- `npx eslint .`, `npx vitest run` (1323 files, 28988 passed), `npx next build`, `cd cli && npx vitest run` (646 passed), `npm run test:integration -- service-account` (80 passed), the E2E run above, the citation gate and `check-pre-pr.sh run` (100 passed). The first pre-PR run failed once on `extension/src/__tests__/content/autofill-react.test.tsx` ("keeps the password with the custom fields filled": a `vi.waitFor` at its 1 s default timed out at 1.5 s under the gate's load); the file is untouched by this branch, passed 3/3 alone and in the rerun.

## Round 2

### Changes from Previous Round
Incremental review of `review(1)` (commit 8934b9c23): the always-required refresh paste, per-SA bulk refresh, `group:machineAccess`, the `paused` POST answer, `parseDecryptedJson`, the CLI entry/team binding and the vector `reasons` pin. All Round 1 findings verified resolved by their own experts; S3's acceptance re-checked by security and still holds (no widening from the Round 1 fixes).

### Functionality Findings
- **N1 [Major]** The tenant audit-log card's group label map had no entry for `group:machineAccess`, so the new group rendered its raw key. Three components each held a hand-written copy of the group → label map. **Fixed across the class**: one `AUDIT_ACTION_GROUP_LABEL: Record<AuditActionGroupValue, string>` in `src/lib/constants/audit/audit.ts` replaces all three copies (team webhook card, tenant webhook card, tenant audit-log card), so a group without a label does not compile. `audit-i18n-coverage.test.ts` asserts every label key exists in en/ja and that the map covers every group; red-proved by misspelling the machine-access key.
- **N2 [Minor]** The bulk refresh button read "Refresh 1 grants". **Fixed**: ICU plural in `Team.saGrantBulkRefresh` (en; ja has no plural form).
- **N3 [Minor]** A service account whose registered key does not parse showed "the pasted fingerprint does not match" under the bulk paste, blaming the operator's paste. **Fixed**: the card records a failed fingerprint computation as `null` and shows `saGrantInvalidKey` for that group; the button stays disabled. Test "names an unparseable registered key instead of blaming the paste"; red-proved by removing the branch.

### Security Findings
- **S4 [Major]** Every page that showed a stored fingerprint (the grant row, the refresh dialog's key-changed text, the SA key panel) showed all 64 hex, so the value the paste check accepts could be copied from the page instead of from the host — the S1 control reduced to a copy-paste. **Fixed**: `displayFingerprint` (`src/lib/team/sa-grant-ui.ts`) shortens to the first and last 8 hex at all three sites; the pasted-JWK fingerprint at registration stays full, because that is the compare-by-eye value the admin checks against the host there. Tests assert the short form is shown and the full value is absent; red-proved at each of the three sites. Plan C7 records the rule.

### Testing Findings
- **T5 [Major]** No test drives `agent-decrypt`'s non-JSON path, the one `parseDecryptedJson` site whose message reaches a client (the socket); reverting it to `JSON.parse` left the CLI suite green. **Fixed**: `agent-decrypt-ipc.test.ts` "answers a decrypted entry that is not JSON without echoing any of its text" encrypts a non-JSON plaintext with a real key and asserts the exact response; red-proved by the revert.
- **T6 [Major]** The bulk card's "never renders the fingerprint" and wrong-paste checks ran after a 30 ms sleep with nothing proving the fingerprint had been computed; a mutant that renders it after a 60 ms delay stayed green. **Fixed**: the sleep is gone; the right paste enabling the button is the positive control, then the body text is checked and the wrong paste must disable it again. Red-proved against the delayed-render mutant.
- **T7 [Minor]** A `sa-grant-client` test name claimed a refresh context its setup does not create. **Fixed**: renamed "computes no wrap and sends nothing when the paste is empty".
- **T8 [Minor]** A new `env.test.ts` cell sat under another test's comment. **Fixed**: moved above it.

### Recurring Issue Check (round 2)
- Functionality: R2 → N1 (hand-listed copies of a const map); R8 checked; R11 checked (machineAccess subscribable in both webhook cards through the shared map).
- Security: R3 → S4 (the paste control's propagation to every display surface); value-reemission sweep: no other page renders a stored fingerprint in full. The audit views render no grant or key metadata (only delegation rows have a detail view); the full value does reach audit downloads, webhook payloads and API JSON, and anyone holding the public key can compute it. The paste check removes the copy-from-the-page shortcut on the screen where a grant is made; it does not, and is not meant to, stop an admin who deliberately exports or computes the value (plan, Technical approach: "Known bypass: an admin who copies the fingerprint from somewhere other than the host").
- Testing: RT7 → T5, T6; RT1/RT5/RT10/RT11, R7, R17, R33, R50 checked with no further finding.

### Verification (round 2)
Red-proofs (scratch copies, control first): T5-cli, T6-card, S4-panel, S4-dialog, S4-pubkey, N3-card, N1-label — all control green, mutant red.

## Round 3

### Changes from Previous Round
Incremental review of `review(2)` (commit 81fa229f5), all three perspectives.

### Functionality Findings
- **F11 [Minor]** N2 fixed the plural of one string; three other new en strings on this branch had the same defect: `saGrantBulkDone` ("Refreshed 1 of 1 grants"), `saGrantLiveNotice` and `saGrantLiveNoticeRemoval` ("1 live machine-access grants", "invalidate them"). **Fixed across the class**: the member set is every new en string on the branch with a count placeholder (`git diff main -- messages/en`, placeholders without `plural`) — exactly these three; each now uses ICU plural, including the pronouns that refer to the count. Rendered for 1 and 2 with `intl-messageformat`. ja has no plural form.

### Security Findings
No findings. The S4 sweep confirmed stored fingerprints render at exactly the three sites, all shortened. A wording nit in plan C7 ("no page holds a value the paste accepts" was stronger than the registration carve-out) was corrected.

### Testing Findings
No findings. S4, T5, T6 and N3 tests each have a positive control; T7/T8 accurate.

### Recurring Issue Check (round 3)
- Functionality: R2/R3 → F11 (the N2 class had three more members); N1 map equivalence and N3 states checked.
- Security: R3 value-reemission re-checked; no new surface.
- Testing: RT1, RT5, RT7, RT10, RT11 checked.

## Round 4 (closing check)
The `review(3)` diff is three en message strings and review-doc wording. Checked by the orchestrator instead of a fourth agent round: each string rendered with `intl-messageformat` for counts 1 and 2 reads correctly; ja strings use `{count} 件` and need no plural form; full `vitest`, `eslint`, `next build` and the citation gate pass. No findings — review complete.

### Outstanding (not a review finding)
None — manual checks E1/E2 were run afterwards (next section).

## Manual verification (E1/E2 on z1mn)

All E1/E2 steps pass on macOS 26.6.2; results per step are in `service-account-entry-grants-manual-test.md`.

### M1 [Minor] The keychain backend gave no usable reason when the session cannot reach the login keychain — Fixed
- Observed: from a plain ssh session, `security` answers errSecInteractionNotAllowed for the login keychain — a write prints it and exits 36, a read prints nothing and exits 36. The CLI reported "security find-generic-password failed (exit 36)" for `run` and "The macOS security tool reported an error; nothing was stored." for `sa keygen`, so an operator testing an unattended setup over ssh had no hint that the same command works from the GUI session or a LaunchAgent. Behaviour was already fail-closed (nothing stored, nothing printed).
- Fix: exit 36 on read or write is a named `KEYCHAIN_NOT_INTERACTIVE` error whose message names the cause and the three ways forward (the logged-in session / a LaunchAgent, `security unlock-keychain`, a `file:` ref). The fake `security` gains a `noninteractive` mode reproducing the observed exits; two cells (write stores nothing, read) red-proved by removing each branch. Re-run on z1mn over ssh: both commands print the new message; the GUI-session paths are unchanged.
- The manual test's E1-5 now runs from the logged-in session and expects this refusal from ssh.
