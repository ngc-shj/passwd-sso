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
