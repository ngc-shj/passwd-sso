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
