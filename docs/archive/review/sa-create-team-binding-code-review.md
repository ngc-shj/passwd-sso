# Code Review: sa-create-team-binding
Date: 2026-12-19
Review round: 1

## Changes from Previous Round
Initial review (on top of the clean Phase 2 self-check).

## Functionality Findings
- **F1 [Minor]** `service-account-card.tsx` badge: it showed the bound team's name only, so same-named teams stayed ambiguous after binding. It also did not truncate a long name, which squeezed the SA name to zero width.
- **F2 [Minor]** `e2e/tests/sa-entry-grant.spec.ts`: the SA row was located by Tailwind classes.
- **F3 [Minor]** `use-tenant-team-options.ts`: teams loaded once per mount. A team created elsewhere was not offered, and a deleted team stayed selected after `saTeamNotFound`.
- Seed dispositions:
  - partial-array guard: rejected, because the only producer's select is fixed and all three columns are non-null;
  - CSS row locator: adopted as F2;
  - informational seed: rejected.

## Security Findings
No findings. The checks covered:
- authn/authz on C4 (MEMBER gets 403);
- tenant isolation (RLS plus explicit filter);
- no widening, since the POST already decided the binding set;
- the manifest and matrix;
- the client shape guard;
- that the audit-card filter is still validated server-side by `validateTenantAuditTeam`.

## Testing Findings
- **T1 [Minor, RT1/R8]** The SA card's select mock hard-coded `aria-label="saTeam"`, so the Label `htmlFor` to trigger `id` association was untested in unit tests. The audit-card mock already takes the trigger's id.
- Seed dispositions: all four rejected.
  - Null-team integration: Prisma behaviour, already covered by the unit badge test.
  - E2E text match: scoped and red-proved; superseded by F2's role locator.
  - The other two: informational.

## Adjacent Findings
None.

## Quality Warnings
None.

## Recurring Issue Check
### Functionality expert
- R7: OK (no phantom match; brittleness is F2). R8: F1. R25: read side is F1. R57: OK (total order). R1-R3, R17-R19, R26, R29, R34, R36, R37, R40-R42, R49: OK. Others: N/A.

### Security expert
- R1-R3, R5, R10, R14, R17, R18, R22, R25, R29, R34, R36, R37, R40-R43, R48, R49, R51, R54, R55, R57: OK. Others: N/A.
- RS2: OK (no limiter, consistent with sibling admin list GETs). RS3: OK. RS4: OK. RS1, RS5, RS6: N/A.

### Testing expert
- R2, R3, R7, R17, R19, R29, R42, R57: OK. R8: T1. Others: N/A.
- RT1: T1. RT2, RT3, RT5, RT6, RT7, RT8, RT10, RT11: OK. RT4, RT9: N/A.

## Environment Verification Report
- E1 (live `:3000` shares the dev DB): the manual path was replaced by the automated E2E against a throwaway `:3002` dev server and the `passwd_sso_e2e` database (`e2e/tests/sa-entry-grant.spec.ts`, 7/7). This is `verified-local`. The manual tailnet test on `:3001` is left to the user.
- Local-only caveat: the E2E teardown cannot delete `audit_outbox` rows the run leaves PENDING, because no outbox worker drains the throwaway database. The leftovers from earlier runs were marked FAILED before each run. This does not affect results.

## Resolution Status
### F1 [Minor] Bound-team badge ambiguous and not truncated
- Action: C2 now selects `team { name, slug }`, and the badge renders `tenantTeamOptionLabel(sa.team)`, the same label as the picker, in both the active and inactive rows. The badge truncates (`min-w-0 max-w-[50%] truncate`).
- Modified file: `src/app/api/tenant/service-accounts/route.ts` (GET select), `src/components/settings/developer/service-account-card.tsx` (both badges), `src/hooks/team/use-tenant-team-options.ts` (label accepts `{ name, slug }`); tests updated in `route.test.ts`, `service-account-card.test.tsx`, `tenant-teams-route.integration.test.ts`.
- Red-proof: the badge-name-only mutant fails the badge test.

### F2 [Minor] E2E row located by styling classes
- Action: the row is located with `getByRole("button", { name: new RegExp(SA_NAME) })`, and the test asserts it contains `${TEAM_NAME} (${TEAM_SLUG})`.
- Modified file: `e2e/tests/sa-entry-grant.spec.ts` (SA creation step). The E2E passed 7/7.

### F3 [Minor] Team list not refreshed
- Action: the hook exposes `reload()`. The card calls it when the create dialog opens, and after a 404 with a team chosen; it also clears that choice.
- Modified file: `src/hooks/team/use-tenant-team-options.ts`, `src/components/settings/developer/service-account-card.tsx`.
- Tests: reload refetches and clears an earlier failure (hook); open triggers one reload; a 404 clears the choice and reloads (card).
- Red-proof: the no-reload-on-open, no-404-clear, no-404-reload and apply-no-clear mutants each fail.

### T1 [Minor] Select mock bypassed the label association
- Action: the SA card's select mock takes its trigger's `id`, like the audit-card mock.
- Modified file: `src/components/settings/developer/service-account-card.test.tsx`.
- Red-proof: dropping `id="sa-create-team"` fails 4 tests.

---

# Round 2
Date: 2026-12-19

## Changes from Previous Round
Commit `e8ea37fb6` resolved F1-F3 and T1. All three experts verified this.

## Functionality Findings
- F1, F2, F3: resolved.
- **N1 [Minor, new]** `truncate` on the inline-flex Badge clipped the label without an ellipsis, so the distinguishing slug was lost and there was no title to recover it. The `min-w-0` had no effect.
- **N2 [Minor, new]** Clearing the choice to "no team" after a 404 let an immediate retry create an unbound account. A binding cannot be added afterwards.
- **N3 [Minor, new]** Overlapping mount and reload fetches applied in arrival order, so a stale answer could overwrite a newer one.

## Security Findings
No findings. Checked: no R43 widening; the slug in the SA list is not new exposure; reload-on-open is user-initiated and bounded.

## Testing Findings
- T1: resolved.
- **T2 [Minor, new, RT10]** A failed reload after a success kept the stale list, and no test pinned that branch.

## Recurring Issue Check
- Functionality: R8 (N1), R26 (N2), R38 (N3); others OK/N/A.
- Security: R25, R40, R43, R48, R51, R55, RS2, RS3 OK; others N/A.
- Testing: RT10 (T2); R38 noted; others OK/N/A.

## Resolution Status (round 2, commit `81ecb588d`)
### N1 [Minor] Badge clipped without an ellipsis
- Action: the label is wrapped in `<span className="truncate">`, the badge carries `title` with the full label, and the badge keeps `max-w-[50%]`. The inert `min-w-0` is dropped.
- Modified file: `src/components/settings/developer/service-account-card.tsx` (both badges).
- Not unit-testable, because it is CSS-only; the text content is unchanged and the E2E `toContainText` still passes.

### N2 [Minor] A retry after a 404 created an unbound account
- Action: after a 404 the choice becomes `TEAM_UNCHOSEN` (`""`, so the Select shows its placeholder). Create is disabled until a choice is made, and choosing "No team" is then a deliberate act.
- Modified file: `src/components/settings/developer/service-account-card.tsx`.
- Test: the retry is blocked; choosing "No team" enables Create and sends no `teamId`.
- Red-proof: the no-unchosen-disable and reset-to-none mutants each fail 2 tests.

### N3 [Minor] Overlapping loads applied in arrival order
- Action: a load counter in a ref; only the latest load's answer applies.
- Modified file: `src/hooks/team/use-tenant-team-options.ts`.
- Test: an older mount answer arriving after a newer reload does not overwrite it.
- Red-proof: the no-latest-guard mutant fails.

### T2 [Minor] Failed reload kept the stale list
- Action: decided that a failed load drops the list. Offering teams that may have been deleted is what reloading is meant to stop. The load-failed notice explains the empty list.
- Modified file: `src/hooks/team/use-tenant-team-options.ts`.
- Test: success followed by a failed reload gives `loadFailed` true and empty teams. The existing failure-then-success test is the allow side.
- Red-proof: the keep-on-failure mutant fails.

---

# Round 3
Date: 2026-12-19

- Functionality: No findings. N1-N3 resolved.
- Security: No findings. One defense-in-depth note: `handleCreate` itself did not refuse the unchosen state, so a future submit path could bypass the disabled button.
- Testing: T2 resolved.
  - **T3 [Minor, RT2/R29]** N1's `title` is a DOM attribute and so unit-testable, but it was untested, because the Badge mock dropped `title`. The round-2 note "not unit-testable" was overstated: only the CSS classes are not unit-testable.

## Tightening-only skip — Round 3
Findings applied directly (no Round 4 review):
- [T3] [Minor] The bound-team badge `title` was untested.
  - Location: `service-account-card.test.tsx` (Badge mock and the bound-team test).
  - Applied verbatim: the mock forwards `title`, and the test asserts `Ops (ops)` on the active badge and `Payments (payments)` on the inactive one.
  - Red-proof: no-title-active and no-title-inactive each fail one test.
- [Security note] [Minor] `service-account-card.tsx` `handleCreate` now returns early on `TEAM_UNCHOSEN`.
  - This adds no observable behaviour, because the button is already disabled in that state.

Justification:
- Both items fall within round 2's fix range: the N1 badge and the N2 unchosen state.
- Both are inline: one is test-only, and the other is a redundant guard behind an already-disabled control.
- Neither touches a security boundary: the server still validates `teamId`, and nothing in auth, RLS or permissions changed.

## Final verification (commit `d35efc9b3`)
- `npm run pre-pr`: 99/99 passed. It covers lint, vitest, `next build`, the static gates, and the CLI and extension builds.
- `npm run test:integration -- tenant-teams-route`: 3/3. The last server-side change (C2 `slug`) is in round 1.
- E2E `sa-entry-grant.spec.ts`: 7/7 on the round-2 commit. Round 3 changed only a unit test and a guard behind a disabled button.
