# Coding Deviation Log: service-account-entry-grants

## Carried-forward plan findings (Phase 2 Step 2-1 disposition)

Provenance checked: F5-01, T5-1 and T5-2 appear in `service-account-entry-grants-review.md` Round 5.

- **F5-01** — disposition: fix in this phase (C8 keygen refusal + `--replace`, paired tests on both backends).
- **T5-1** — disposition: fix in this phase (silently-dropped-write CLI test with its own mutation).
- **T5-2** — disposition: fix in this phase (three approve-route cells with per-clause mutations).

## Batch 1 (C1, C2, C10)

- **D1 (C1)** — N5 repair is a `DO` block with a CTE `UPDATE … RETURNING` that raises a NOTICE carrying the count and ids, not a standalone `UPDATE … RETURNING`. Reason: `check-migration-rls-dml` refuses top-level DML on FORCE-RLS tables, and a bare statement under a NOSUPERUSER migrate role would update 0 rows silently. The repair test reads the ids from the NOTICE.
- **D2 (C1)** — `service_accounts` ADD CHECK uses a reasoned `destructive-migration-baseline.txt` entry instead of NOT VALID + validate: the columns are new and all NULL.
- **D3 (C1)** — extra hex-64 CHECKs on `ecdh_public_key_fingerprint` and `recipient_key_fingerprint` (tightening).
- **D4 (C1)** — trigger red-proofs (drop trigger in a rolled-back transaction on the per-run scratch DB) live in the committed integration suite; the runner is serial.
- **D5 (C1)** — production-driven I4 writer cells (create, legacy upgrade, rekey, history restore, bulk-import), C5 lock races, and the T15 count cell are deferred to the route batch (they need the routes); the guard-level races and SQL-level writer cells are in place.
- **D6 (C2)** — `canonicalEcPublicJwk` is async (`importKey` point check). It refuses `key_ops`/`ext`; callers exporting a WebCrypto JWK strip them first.
- **D7 (C2)** — `scripts/generate-sa-grant-vectors.mjs` registered in `NON_PRODUCTION_SCRIPTS` (fixture generator outside the Program), fixing `check:bypass-rls` / `check:rls-nesting`.
- **D8 (C10)** — no SA scope label strings exist in `messages`; the UI shows raw scope strings, so only a heading string for the issued-scope list was added. New helper `readStringArrayField` in `src/lib/http/read-body-field.ts` (with tests) reads `scopes` from the approve response.
- **Red-proofs run by the orchestrator** (scratch copies + vitest alias, controls first): team-wrap KAT fails when `HKDF_TEAM_WRAP_INFO` changes (round-trip tests stay green, confirming the KAT is the only guard); approve route — removing the intersection, the response fields, or the audit metadata each reds two cells.

## Batch 4 (C3, C4, C5, C6 routes)

- **D9 (C6)** — the 409 `SA_GRANT_NOT_LIVE` body carries `status` and `reason` under `details`, not at the top level: the error envelope (`docs/api/error-handling.md`, `MainApiErrorBody`) admits no other top-level field. The doc is amended and the CLI reads `details.reason`.
- **D10 (C5)** — grant create, refresh and revoke audit with `targetType` TeamPasswordEntry and the entry id as `targetId`; metadata `{ grantId, serviceAccountId, fingerprint }`, plus `previousFingerprint` when a refresh changes the key. No new target type.
- **D11 (C5)** — refusal codes the plan did not name: a v0 entry → 409 `ENTRY_UPGRADE_REQUIRED`; an inactive SA → 409 `SA_INACTIVE`; a role lost under the locks → 403 `ACTOR_NOT_PERMITTED`.
- **D12 (C3, C5)** — the grant POST and key PUT bodies are `.strict()`; non-uuid path ids return 404 before any `::uuid` cast.
- **D13 (C3)** — `invalidatedGrantCount` is the count of grants with `invalidated_at` null, taken before and after the key UPDATE under the SA row `FOR UPDATE`. A same-fingerprint PUT returns the existing `registeredAt` with no audit row; DELETE with no key registered is a 200 no-op with no audit row.
- **D14 (C1 I4 cells)** — create and bulk-import only INSERT, so the UPDATE trigger cannot fire: their cells assert a grantable ItemKey is minted and an unrelated grant stays live. A v0 entry cannot hold a grant, so the legacy-upgrade cell goes v1 + grant → restore a v0 history row (invalidates) → PUT upgrade (stays invalidated) → refresh revives it.
- **D15 (C3, orchestrator)** — the key PUT takes `lockFootholdWriter` as its first statement (it decides whose key grants are wrapped to, like the other SA writers); DELETE is registered in `WRITER_EXEMPT` in `foothold-member-set.test.ts` (it only removes a key, which invalidates grants). The route test carries `footholdGateCells` for PUT and a no-gate cell for DELETE. The gate re-reads the request's own session row, so the real-DB key-PUT cell now sends a seeded session's cookie (`session-request.ts`); with `auth()` mocked alone it answered 401.
- **D16 (C3, orchestrator)** — `SERVICE_ACCOUNT_KEY_REGISTER` / `_CLEAR` documented under a new tenant "Service Accounts (`group:serviceAccount`)" section of `audit-log-reference.md`, not the team table.
- **D17 (C3, orchestrator)** — the reactivation confirmation's count (plan C3) had no server source. `GET /api/tenant/service-accounts/[id]` now returns `resumableGrantCount`: the account's grants `classifySaGrant` classifies live with `isActive` forced true (the one adjudicator, not a second predicate). Red-proved: classifying with the account's real `isActive` reds both count cells.

## Batch 5 (C7 web UI)

- **D18 (C7)** — the team-wide grant list shows the SA name and the entry id prefix, not the entry title: titles are in the encrypted overview the server cannot read, and the plan does not require a title.
- **D19 (C7)** — whether a refresh needs a fingerprint paste is decided from the fingerprint the browser computes from the SA's public key, not from the server's `ecdhPublicKeyFingerprint` field (stricter).
- **D20 (C7)** — the grants card is mounted on the existing key-rotation admin page (next to the re-key flow), not a new page; no new route, sidebar entry or nav tests.
- **D21 (C7)** — `SaGrantDialog` is mounted only while open, so each open starts from clean state.
- **D22 (C7)** — `service-account-card.test.tsx` stubs the public-key panel and `key-rotation/page.test.tsx` stubs `TeamSaGrantsCard`; both have their own test files.
- **E2E** — `e2e/tests/sa-entry-grant.spec.ts` is type-checked and linted only; it needs a seeded DB and a dev server and has not run.

## Batch 6 (C8 CLI)

- **D23 (C8)** — keychain `--replace` and `sa token set` write with `security add-generic-password -U`; plain keygen / `create` write without `-U` after the existence probe.
- **D24 (C8)** — `run` strips `PSSO_SA_TOKEN` from the child env; the token itself is read only from `tokenRef`.
- **D25 (C8)** — an optional mapping `team` must equal the `teamId` the server returns for the entry (extra check).
- **D26 (C8)** — the file backend's owner-uid arm has no isolated test: the parent-directory check fires first, and a root-owned parent with a user-owned file needs root.
- **D27 (C8)** — the real `security -i` line length (~650 chars for a private JWK) and a real failing keychain write are left to manual check E1 on macOS.
- **D28** — `cli/.vitest/` (vitest 5 run report) added to `.gitignore`, matching the root and `extension/` entries.
- **C5 lock red-proofs (orchestrator)** — the existing SA-side race parked a key PUT behind a hand-written `FOR SHARE`, so the route's own `FOR SHARE` had no discriminating cell. Added "C5 SA lock" to `service-account-grant-routes.integration.test.ts`: a grant POST parks behind an uncommitted SA key change and must answer 409 with no grant row. Red-proved through a scratch copy of the integration runner and a scratch config loading mutant route copies (control first, 3 passed): dropping `FOR SHARE` on the SA reds only the SA-lock cell; dropping `FOR UPDATE` on the entry reds only the entry-lock cell.

## Step 2-5 self-R-check (three experts) and dispositions

Each fix below was red-proved on scratch copies (control first): the new cell fails with the fix removed.

- **R39 Major (testing, functionality)** — the raw ECDH shared secret was never zeroed after the HKDF import, and `wrapItemKeyForServiceAccount` left its own ItemKey copy unzeroed. Fixed across the class, not only the two reported sites: web `deriveEcdhAesKey` (team wrap + SA grant wrap), `crypto-emergency` `deriveSharedKey`, CLI `unwrapItemKeyAsServiceAccount`, and the extension's private `deriveTeamWrappingKey`; each zeroes in a `finally`. Tests capture the bytes handed to WebCrypto and assert them non-zero at use (positive control) and zero afterwards. Not changed: `secret-store.ts`'s decoded `Buffer`s — the store's contract is string in / string out, the secret already sits in immutable JS strings (`stdout`, the return value) that cannot be wiped, and `sa-secrets` imports the private key non-extractable at once; zeroing the intermediate Buffer would be a gesture, not a control.
- **R49/R46 Major (functionality)** — Rule D of `check-cli-shell-safety` read argv only inline at the `spawn` call or from a same-named declaration anywhere in the file; the real `spawn` receives argv through `runSecurity(args)`, so the forbidden form at the helper's call site was invisible. Rule D now checks every array literal in cli/src wherever written, plus `exec*` command strings; its header declares it a tripwire over literal spellings and lists what it does not see (a variable/constant holding the verb, computed elements, concatenation). New self-tests: forbidden argv through a helper parameter fails; the correct stdin form through the same helper passes. The helper-parameter cell fails against the previous gate.
- **R5 Minor (security)** — grant DELETE read then deleted with no lock, so a revoke racing a refresh made the refresh's update hit P2025 (500), and a second concurrent revoke answered 500 instead of 404. DELETE now takes the entry `FOR UPDATE` first (the POST's lock order); real-DB cell: the revoke parks behind a holder of the entry, then deletes.
- **R5 Minor (functionality)** — the key PUT's `invalidatedGrantCount` (before − after counts) counted a grant a concurrent rekey invalidated between the two reads. The live grants are now locked `FOR UPDATE` before the UPDATE; real-DB cell: a rekey in flight on one of two grants → count 1.
- **R3 Minor (security)** — the v1 grant list let a DB error escape as a generic 500 without `no-store` (C6 N4). It now answers 503 `no-store` with no detail, like the fetch route.
- **R2 Minor (functionality)** — reason strings were hand-listed in the entry panel, the OpenAPI enums and the CLI. The panel's messages are a `Record<SaGrantReason, …>` (a new reason without text does not compile); the OpenAPI enums are built from `SA_GRANT_STATUS` / `SA_GRANT_REASON`; the CLI's `GRANT_NOT_LIVE_REASONS` is pinned to `SA_GRANT_REASON` by `sa-grant-parity.test.ts`.
- **R29 Minor (functionality)** — the two v1 SA operations inherited the global `bearerAuth` ("API key, `api_`"); they now declare a `saTokenAuth` (`sa_`) scheme.

## Phase 3 review round 1

- **D19 superseded (S1)** — no refresh skips the fingerprint paste any more, whether or not the SA key changed: the grant's stored fingerprint and the SA's are both DB rows, so their agreement proves nothing about the host. Bulk refresh asks for one paste per service account.
- **D29 (F2)** — a grant POST on a trashed entry is allowed and answers the adjudicator's `paused`, rather than being refused: it resumes on restore like every other paused grant.
- **D30 (F1)** — `SA_ENTRY_GRANT_*` live in their own team-scope audit group, `group:machineAccess`, not `group:team` (plan C9 reworded).
- **D31 (T2)** — the E2E re-key leg writes the grant's invalidation as the `item_key_id` trigger writes it instead of driving the team-key rotation and re-key UI, which have their own specs; the production re-key route → trigger path is covered by the real-DB suite.
- **D32 (F10)** — the decrypted-JSON parse guard was applied to every CLI parse of decrypted plaintext (one helper, `parseDecryptedJson`), not only to `run` / `env`.
- **E1/E2 manual runs (blocked-deferred)** — constraint E1/E2 in the plan (macOS Keychain and launchd exist only on macOS). Cost justification: the CLI side of both is covered on Linux through the fake `security` executable and the real-process cells; what remains is the real Keychain protocol and a LaunchAgent firing, which need a macOS host with network reach to a server holding the grant. The run is listed in `service-account-entry-grants-manual-test.md`.

## Phase 3 review round 2

- **D33 (S4)** — every stored fingerprint the UI shows is shortened to its first and last 8 hex (`displayFingerprint`); only the fingerprint of a JWK being pasted at registration is shown in full.
- **D34 (N1)** — the group → label map for audit-action groups is one shared `AUDIT_ACTION_GROUP_LABEL` typed over every group, replacing three per-component copies.

## Manual verification (E1/E2)

- **E1/E2 run** — no longer blocked-deferred: run on z1mn on 2026-12-17, all steps pass. The server ran on the Linux host and was reached through an ssh reverse tunnel; the web-side steps were scripted with Playwright. E1-7 used the ssh-session write (errSecInteractionNotAllowed) instead of `security lock-keychain`, which would have locked the owner's real login keychain.
- **D35 (M1)** — the keychain backend names errSecInteractionNotAllowed (`security` exit 36) as `KEYCHAIN_NOT_INTERACTIVE` with an actionable message, on read and on write.
