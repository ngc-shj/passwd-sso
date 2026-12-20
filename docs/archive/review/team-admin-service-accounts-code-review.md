# Code Review: team-admin-service-accounts
Date: 2026-12-20
Review round: 1

## Changes from Previous Round
Initial review. It runs on top of the Phase 2 self-check. The self-check's findings were fixed in the commit that keeps the first revocation of a service-account token, and they are recorded in the deviation log's `## Phase 2 self-check`. The Ollama seeds and the pre-screen were unavailable (HTTP 400, the diff was too large), so all three experts reviewed the full diff.

## Functionality Findings
- **F1 Major.** `src/components/settings/developer/service-account-card.tsx`, `handleEdit`, team branch.
  - "Changed" is computed from the trimmed output, not from what the user entered.
  - An SA with a stored name or description that is not trimmed (`" x "`, `""`) therefore sends `name`/`description` on a toggle-only deactivation.
  - The request is classified EDIT, so with the policy off it answers 403, and the containment action FR6/D4 guarantees is unreachable.
- **F2 Major.** Same handler, tenant branch.
  - `isActive` is sent on every save, so any edit of a TEAM-deactivated SA restamps it `TENANT`. The team can then no longer reactivate it.
  - The tenant list does not return `deactivatedVia`, so the tenant admin cannot see the state they are changing.
- **F3 Minor.** `managementEnabled` defaults to `true`. While the manage GET is pending, or after it fails, the team page shows the full management UI.
- **F4 Minor.** The tenant SA routes lack the uuid check that was added to the team routes, so a non-uuid id answers 500 instead of 404. This is the same finding as S-F5.
- **F5 Minor.** A concurrent tenant DELETE throws an unmapped P2025, which answers 500.
- **F6 Minor.** An empty PUT body is accepted, classified as a policy-gated EDIT, and audited.
- **F7 Minor.** The new policy switch label is not Title Case, unlike the switches next to it (R28).

## Security Findings
No Critical or Major findings. Authorization reach (D3, C3 re-checks), scoping (I1), the revocation CAS, the `deactivated_via` lattice, trigger hygiene, the departure mark and the adjudicator were all verified.

- **S-F1 Minor.** Tokens whose creator lost the authority before deploy are refused by C4 but never revoked, so re-promoting the creator revives them. This contradicts D6.
- **S-F2 Minor.** The team `[saId]` GET and `[saId]/tokens` GET have no rate limit, and the C5 table does not cover them.
- **S-F3 Minor.** `sa_token.creator_unauthorized` is logged at warn on every request, with no throttle.
- **S-F4 Minor.** Retention GC erodes the D1 tenant footprint about 8 days after the last JIT use. C5 accepts this erosion but states no time horizon.
- **S-F5 Minor.** The tenant routes lack the uuid check. This is the same finding as F4.

## Testing Findings
- **T1 Major.** The site floors of `check-sa-scope-where.mjs` (2, against a live count of 24) and `check-sa-token-revoke-reason.mjs` (4, against 6) are far below what they count. Losing a whole scan target still passes (R50/R53).
- **T2 Minor.** The red-proofs the plan names have no record in the deviation log: the I1 `teamId` leg, each C3 re-check on its own, the departure mark's per-user and first-user handling, and the backfill predicate.
- **T3 Minor.** The FR4 integration cell does not assert that the refused `access-request:create` POST wrote no row.
- **T4 Minor.** The D2 key-pending integration cell only shows a null key staying null, and does not cover a key DELETE on the real DB.

## Adjacent Findings
- **F8 Minor (Functionality → Testing).** The new team `service-accounts/layout.tsx` has no layout test, unlike its sibling `webhooks/layout.tsx`.
- **Testing → Security.** S-8 is the departure mark left set after a JS-level throw. It is already recorded with an Anti-Deferral entry.

## Quality Warnings
None. Every finding names a file, a scenario and a fix.

## Recurring Issue Check
### Functionality expert
- R3: one miss, F4. The departure mark covers all three departure writes, and the team webhook groups are derived.
- R5: both manual revokers use the CAS. F5 covers the lost-race 500 on tenant delete.
- R7: the new aria-labels cannot phantom-match the E2E SA names. No nav-count assertion breaks.
- R8/R26: the disabled controls keep their shadcn disabled styling, and the reason is stated.
- R28: F7.
- R11/R12: the team audit page and the personal hook are now derived from the group constants.
- R17: `activeTokenCount` is used at all three slot sites, and the grant POST uses `lockServiceAccount`.
- R24: the reason-fill and normalizing triggers keep the rollout safe.
- R48: `saTokenCreatorVerdicts` is the single adjudicator.
- R58: no new lock-order issue beyond S-7.

### Security expert
- R3: the CAS covers all four revokers, and the creator-authority check covers both token lists and the validator. F4/S-F5 is the only gap.
- R5: team audits run in the transaction after a won CAS. Tenant audits stay asynchronous after commit.
- R12: the team `SERVICE_ACCOUNT` group covers all 7 actions.
- R14: `passwd_app` has EXECUTE on the role functions. No worker reaches a trigger it cannot run.
- R24: the triggers normalize instead of refusing, and the guard is created after the backfill.
- R29: the cited migrations, gates and lock-order text were checked.
- R42: the writers of `tenant_members` and `team_members` were re-derived. Each one is trigger-covered or runs under the mark.
- R48: there is one adjudicator, and `hasTenantFootprint` is shared.
- R54: the trigger bypass is restored. S-8 is already recorded.
- R58: no inversion. The tenant cap key is shared by 7 paths (informational).
- RS1: the fingerprint equality is on public data (triaged in Phase 2).
- RS2: S-F2.
- RS3: the team schemas are `.strict()`. See also S-F5.
- RS7: clean.

### Testing expert
- R19: the validator mocks are typed against the real signature and select type.
- R29: S-1, S-4/S-5, S-7 and D-B5-3 were verified. The unrecorded red-proofs are T2.
- R33: the gates are wired into the pre-pr static section, which CI runs. The self-tests are in the vitest include.
- R50/R53: T1.
- RT1: the mock shapes match the real rows.
- RT4: the race cells assert the wait position or blocked PID before the outcome.
- RT5: the integration cells use the real locks, triggers and routes.
- RT6: every new export has a test in the diff.
- RT7: self-tests exist. T1 is the floor strength, T2 the records.
- RT8: T3 is the one gap.
- RT10: the detector reports 0, and the allow pairs are present.
- RT11: per-cell tenant cleanup, and the E2E policy is restored.

## Environment Verification Report
- **E2E `e2e/tests/team-sa-management.spec.ts`:** blocked-deferred (D-B5-7). Ports :3000 and :3001 are occupied, and the E2E DB is unmigrated. The first run will be the CI `e2e` job, and a green run there is a merge condition.
- **Manual authenticated team-page check:** blocked-deferred (D-B4, D-B1-5). The shared dev DB does not have the B1 migration, so it waits for the post-merge deploy. Steps are in `team-admin-service-accounts-manual-test.md`.

## Resolution Status
Round 1: the fixes are in the commit after this review. Each item is detailed in the deviation log's `## Phase 3 round 1`.

**Resolved**
- F1, F2, F3, F4/S-F5, F5, F6, F7
- F8: the case went into `section-layouts.test.tsx`, where the sibling layouts are tested.
- T1: exact per-target counts, with one-below and one-above self-test fixtures.
- T2: the red-proof records are filled in, and the missing red-proofs were re-run.
- T3, T4
- S-F1: a one-time revocation backfill in the unapplied migration.
- S-F2: the three team reads share one 60/min budget.

**Recorded, not fixed**
- S-F3, with an Anti-Deferral entry.
- S-F4, accepted under C5, with the time horizon now stated.

**Carried into round 2**
- The integration red-proofs for S-1 (CAS) and S-7 (deadlock inversion) need re-running. They used the scratch `load`-hook config, which Vitest's on-disk module cache can defeat.
- The unit red-proofs from that method were re-run with `fsModuleCache: false`, and they still go red.

---

# Round 2

Date: 2026-12-20. This round reviews the round-1 fix commit incrementally.

## Changes from Previous Round
All round-1 fixes were verified correct, and no fix widened a boundary (R43). The integration red-proofs for S-1 (CAS) and S-7 (deadlock inversion) were re-run under a config with no module cache. Both went red against their mutants, and the unmutated controls stayed green before and after.

## Functionality Findings
- **N1 Minor.** The access-request `[id]`, approve and deny routes answered 500 for a non-uuid id.
- **N2 Minor.** After F2, the D5 TEAM→TENANT move is reachable only through the API. Recorded, not fixed: no unrequested UI is added.
- **N3 Minor.** A 429 or other failure on the team token list showed as "No tokens".
- **N4 Minor.** The tenant PUT and POST responses dropped `deactivatedVia`, which the tenant GETs return.

## Security Findings
- **S2-1 Minor.** Nothing serialised the D6 backfill against a demotion during the deploy window. Such a demotion could escape both the backfill and the C9 tenant trigger.

## Testing Findings
- **T5 Major.** The D6 backfill's tenant-match predicate was unpinned: a mutant without it passed.
- **T6 Minor.** The backfill's `revoked_at IS NULL` predicate was unpinned.
- **T7 Minor.** The F3 loading cell had negative assertions only.
- **T8 Minor.** An assertion that nothing was sent was decorative.
- **T9 Minor.** The non-uuid GET cells did not pin that the read limiter goes unspent.

## Recurring Issue Check
- **Functionality:** R3 (N1), R43 (N2, N3), and write-read consistency (N4).
- **Security:** RLS bypass scope, SQL/TS adjudicator drift (the backfill's revoked set is a subset of the C4 refusals), fail-open vs fail-closed (the read limiter is fail-open like its siblings), and audit on no-op paths are all clean. S2-1 is the one finding.
- **Testing:** vacuous negatives (T7, T8) and predicate member-set completeness (T5, T6). Mock shapes are consistent, and the module-cache replay issue is settled.

## Resolution Status
Round 2 is resolved in the commit after this review. Each item is detailed in the deviation log's `## Phase 3 round 2`.
- Resolved: N1, N3, N4, S2-1, T5, T6, T7, T8, T9.
- Recorded only: N2.
- The N1 sweep found routes this branch does not touch that use dynamic id params without a uuid check: tenant operator, SCIM and MCP tokens, webhooks, breakglass, members and their sub-routes, and team webhooks, folders, tags, members, invitations and passwords. They are outside this branch's scope and were left unchanged.

---

# Round 3

Date: 2026-12-20. Incremental review of the round-2 fix commit.

## Findings
- Functionality: No findings. Two pre-existing card issues were noted in a changed file:
  - `fetchTokens` runs inside the `setExpandedSa` updater;
  - concurrent token fetches for one SA can apply out of order.
- Security: No findings.
  - The S2-1 lock closes the deploy window, and no other C9 trigger has one.
  - The N1 checks keep the authz order.
  - N4 exposes only an enum the GETs already return.
- Testing:
  - T10 Minor: the inactive-branch and team-scope token-load-failure arms are untested.
  - T11 Minor: the jit-workflow `REQUEST_ID` equals `ACTOR.tenantId`.

## Resolution Status
Resolved in the commit after this review (deviation log `## Phase 3 round 3`): T10, T11, and both pre-existing card issues. The fetch now runs from the event handler, and each SA has a request sequence so only the latest response applies. Each new cell went red against its mutant, with green controls before and after.

---

# Round 4

Date: 2026-12-20. This round reviewed the round-3 fix commit incrementally.

## Findings
- Functionality: No findings.
- Security: No findings. One pre-existing note: re-expanding an SA whose token list is cached does not refetch the list. The list is refreshed on the next mint or revoke.
- Testing: No findings. The red-proofs and their controls in the rp10 logs were spot-checked.

## Termination
All three experts returned No findings, so the review loop ends after round 4.

The final static pre-pr run gave 91 passed and 1 failed. The failure is "rls-cross-tenant SQL parse" (D-B1-5), which runs against the shared dev DB, where this migration has not been applied.

The E2E spec and the authenticated manual check are still blocked-deferred, as described in the round-1 Environment Verification Report. CI's e2e job is their first run, and a green result there is a merge condition.
