# Plan Review: sa-create-team-binding
Date: 2026-12-19
Review round: 1

## Changes from Previous Round
Initial review.

## Functionality Findings
- **F1 [Major, design]** `GET /api/teams` lists only the admin's own memberships. A tenant admin is usually a member only of the teams they created, so with the binding create-only, a team missing from the picker could only be fixed by recreating the SA through the raw API.
  - Resolution: a new tenant-wide `GET /api/tenant/teams` (C4), gated by `SERVICE_ACCOUNT_MANAGE`.
- **F2 [Major, prose, R29]** The plan said a tenant-wide list would be new exposure. OWNER/ADMIN already read tenant team names through `GET /api/tenant/audit-logs` (`team { id, name }` on TEAM-scope rows) and `teams/ownerless`. Merged with Security S1.
  - Resolution: the rationale is rewritten, the claim is removed, and SC1 is deleted.
- **F3 [Minor, design]** A team-list load failure was swallowed and looked like "no teams" before an irreversible create.
  - Resolution: FR2a, C1 `saTeamsLoadFailed` notice.
- **F4 [Minor, prose]** The audit-card precedent does not filter `isCrossTenant`, and the server answers such a team with 400.
  - Resolution: the precedent is no longer cited for filtering, and the audit card's filter is fixed as an adjacent defect.

## Security Findings
- **S1 [Major, prose, R29]** Same as F2: the rejection rationale for a tenant-wide team list was false.
  - Resolution: see F2.
- Checked with no change needed:
  - binding grants nothing beyond `#1115`'s trust model, since a grant still needs a key-holding team OWNER/ADMIN and an out-of-band fingerprint check;
  - the GET team name is read under tenant RLS;
  - the `__none__` sentinel never reaches the server, and `teamId` is UUID-validated;
  - no R43 widening.

## Testing Findings
- **T1 [Major, design, RT5]** `e2e/tests/sa-entry-grant.spec.ts` creates the SA via `api.post`, which is the path the defect escaped through.
  - Resolution: the E2E creates the SA from the dialog. An integration test covers C2/C4 under real RLS.
- **T2 [Major, design, RT1/RT7]** The next-intl mock drops `name`, so the badge test cannot detect a dropped name, and the inactive branch was untested.
  - Resolution: the mock interpolates `name`, and the inactive-section case is added.
- **T3 [Minor, design, RT10]** The 404 mapping was tested only with a team chosen.
  - Resolution: a paired no-team 404 → `saCreateFailed` case.
- **T4 [Minor, prose, RT7]** The red-proof set did not name its mutants, and the reset was untested.
  - Resolution: the mutants are listed in Testing strategy, and a reset test is added.

## Adjacent Findings
- Functionality F4: `tenant-audit-log-card.tsx` offers cross-tenant teams that the server rejects with 400. Folded into this plan.

## Quality Warnings
None.

## Recurring Issue Check
### Functionality expert
- R29: fires (F2). R42: applied — the true member set of bindable teams is every team of the tenant; the UI subset was F1. R3: OK. R37: OK. R49: OK. R55: OK. All other R1-R57: N/A (no dispatch, transaction, migration, role, config or state-machine change).

### Security expert
- R29: fires (S1). R37: OK. R43: OK, no widening. R49: OK. R55: OK. All other R1-R57: N/A.
- RS2: N/A at round 1 (no new route then; C4's no-limiter rationale is added in round 2). RS3: OK. RS1, RS4-RS6: N/A.

### Testing expert
- R3: related to T2. R7: OK, no phantom match. R19: OK. R29: OK. R35: OK. R40: OK. R42: OK. R55: OK. All others: N/A.
- RT1: T2. RT2: OK. RT3: OK. RT5: T1. RT6: N/A. RT7: T2, T4. RT8: N/A. RT9: N/A. RT10: T3. RT11: OK. RT4: N/A.

---

# Round 2
Date: 2026-12-19

## Changes from Previous Round
- The team source moved to a new tenant-wide `GET /api/tenant/teams` (C4).
- A team-list load failure now shows a notice.
- The E2E, integration and red-proof plan were added.

## Functionality Findings
- **N1 [Major, prose, R29]** The no-limiter derivation was false: `operator-tokens` and `audit-logs/download` limit GET, and `grep -ci limiter` also counted `*LimitError` classes. Merged with Security S2.
  - Resolution: the rationale now names both limited GETs and why C4 differs, and the command is dropped.
- **N2 [Minor, design, R42]** The audit card's team filter has the same own-memberships gap.
  - Resolution: the audit card now reads C4, and C4 is authorized by `SERVICE_ACCOUNT_MANAGE` or `AUDIT_LOG_VIEW`.
- **N3 [Minor, design]** Team names are not unique per tenant, and the choice is irreversible.
  - Resolution: C4 returns `slug`, and the picker labels options `name (slug)`.

## Security Findings
- **S1:** resolved.
- **S2 [Minor, prose, R29/RS2]:** same as N1.
- [Adjacent] `route-policy-matrix.md` is generated.
  - Resolution: the plan says to regenerate it with `scripts/generate-security-matrices.ts`.
- Checked with no change needed: authz role set, tenant scoping, route registration gates, R43 (negligible), C2, the audit-card change.

## Testing Findings
- **T1-T4:** resolved.
- **T5 [Major, design, RT7]** The C4 tenant-filter mutant is masked by FORCE RLS at integration level.
  - Resolution: each layer is red-proved at unit level with a recording `withTenantRls` mock; the integration mutants are the ones RLS does not mask.
- **T6 [Major, design, RT1/R50]** The integration test must assert that RLS applies to the route's connection.
  - Resolution: `assertRlsApplies(prisma)` and a `ctx.su` positive control.
- **T7 [Minor, design, RT7]** The audit-card test had no mechanism to observe the options, and the existing empty-teams case was decorative.
  - Resolution: visibility-gate assertions on the filter's own label.
- **T8 [Minor, prose]** The E2E details: spec header, row-scoped badge, label-based pick, and the fact that the E2E cannot tell C4 from `/api/teams`.
  - Resolution: written into Testing strategy.
- **T9 [Minor, design, RT10]** The load-failure notice had no absent-on-success case, and the fixture must be keyed on the C4 path.
  - Resolution: added.

## Recurring Issue Check
### Functionality expert
- R29: fires (N1). R42: fires (N2). R37, R49, R55: OK. Others: N/A.
### Security expert
- R29/RS2: fire (S2). R42: OK. R43: OK (negligible). R54: OK (no new bypass). RS3: OK. Others: N/A.
### Testing expert
- R7: T8. R19: T9. R29: T5. R50: T6. RT1: T6. RT7: T5, T7. RT10: T9. RT2, RT3, RT5, RT6, RT8, RT11: OK. Others: N/A.

---

# Round 3
Date: 2026-12-19

## Functionality Findings
- N1-N3: resolved.
- **P1 [Minor, prose]** C1's `teams` type omitted `slug`.
  - Resolution: the type now has `slug`, and C1 acceptance says options are labelled `name (slug)`.
- **P2 [Minor, prose]** The ordering was stated two ways.
  - Resolution: "ordered by name, then slug" in both places.
- **P3 [Minor, design]** The audit card labelled teams by name only.
  - Resolution: it uses the same `name (slug)` label.

## Security Findings
No findings. S2 is resolved. The OR-authorization adds no holder, since OWNER/ADMIN hold both permissions, and `slug` is already exposed through `ownerless`.

## Testing Findings
- T5, T6, T8, T9: resolved. T7: resolved, with a dependency on T10.
- **T10 [Minor, design, RT7]** The audit-card fixture was not keyed on the URL, so the revert-to-`/api/teams` mutant would survive.
  - Resolution: the fixture is keyed on the C4 path.
- **T11 [Minor, prose, RT1]** The OR-arm mutants need a per-permission `hasTenantPermission` stub.
  - Resolution: written into Testing strategy.
- **T12 [Minor, prose, R7]** The E2E option name is now `name (slug)`.
  - Resolution: exact match with the spec's slug.

## Recurring Issue Check (round 3)
- Functionality: R55 fires (P1); others OK/N/A.
- Security: all OK/N/A; RS2 OK.
- Testing: R7 (T12), R19 (T10), RT1 (T11), RT7 (T10); R57 is now OK because of the total order; others OK/N/A.

## Saturation assessment
Round 3 left no open Critical/Major finding. P3 and T10 were design-labelled Minors, which fails saturation condition 3, so a round 4 incremental check runs.

---

# Round 4
Date: 2026-12-19

- Functionality: No findings. P1-P3 resolved.
- Security: No findings.
- Testing: T10-T12 resolved.
  - **T13 [Minor, design, RT7]:** the audit-card `name (slug)` option assertion had no mechanism. Radix renders no closed options in jsdom, and a native mock exposes the scope select's `scopeTeam` item, which makes the visibility assertion vacuous.
  - Resolution: a native-select mock with a per-select handle (the trigger's accessible name), with all assertions made through it. The audit-card drop-slug and always-render mutants were added.
- Saturation: T13 is design-labelled, so round 5 runs. It goes to the testing expert only, because the round-4 change touches only the Testing strategy and both other experts returned No findings on the unchanged contracts.

---

# Round 5 (testing only)
Date: 2026-12-19

- **T14 [Minor, design, RT2]** The audit card's selects have no label association, so the planned handle did not exist.
  - Resolution: the audit card gains `Label htmlFor` and a trigger `id`. The plan's Technical approach records this production change.
- **T15 [Minor, prose]** The absence bullet contradicted the handle-only rule.
  - Resolution: reworded to `queryByRole("combobox", { name })`.

## Saturation call
- Round 5's findings are a test-harness affordance (T14) and wording (T15).
- Rounds 3-5 each found Minor issues introduced by the previous round's own Testing-strategy text, against no contract. Functionality and Security returned No findings on the contracts in round 4.
- Every open finding is applied in the plan, and no Critical or Major has been open since round 2.
- The remaining question, whether the jsdom mechanics work as written, is only reachable by building the tests (saturation condition 4b). It is carried into Phase 2 and settled there by the named red-proof mutants.
- Strictly, condition 3 is not met: T14 is design-labelled. The plan phase is closed on the stopping rule for self-seeding rounds, and this call is surfaced to the user.
