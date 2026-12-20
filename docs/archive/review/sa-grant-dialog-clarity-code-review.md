# Code Review: sa-grant-dialog-clarity
Date: 2026-12-20
Review round: 1

## Changes from Previous Round
Initial review. No plan file: this is a small UI fix, reviewed with Phase 3 only, as the owner asked. Ollama seeds were available for all three perspectives.

## Functionality Findings
No findings.
- Seed "Grant button disabled while loading has no description": rejected. The loading state is transient and pre-existing, and it ends in either the loaded state or the visible load-failure message.

## Security Findings
No findings.
- **Role gate:** the panel shows only to holders of `TEAM_UPDATE`. That matches the team service-accounts list endpoint and the sa-grants route, and both return only the team's own service accounts.
- **Nothing newly exposed:** the IDs shown are identifiers, not secrets. The only list change is client-side filtering.
- **Server authority:** the server still refuses an inactive SA, one with no key, or a stale fingerprint.
- **Link gate:** it uses `isTeamAdminRole`, the same check as the admin layout.

## Testing Findings
- **T1 Minor:** the INACTIVE-before-NO_PUBLIC_KEY precedence in `saGrantIneligibleReason` was unpinned.
- **T2 Minor:** the panel's non-admin link gate has no test on the deny side.

Seed dispositions:
- The panel-level gate seed became T2.
- The "selected state not observed directly" seed was rejected: the disabled assertion and a positive control cover it.
- The leftover `saGrantNoEligible` reference seed was rejected: it appears only in an archived plan.
- The ID-block distinctness seed was rejected: m7 swaps the IDs and is caught.

## Adjacent Findings
None.

## Quality Warnings
None.

## Recurring Issue Check
- **Functionality:**
  - R26: the disabled radio and the disabled button each have a visible reason.
  - The panel fails closed on a load error.
  - en and ja message keys match.
  - The link gate matches the page it links to.
  - No E2E selector is affected: the radios' accessible names are unchanged.
- **Security:**
  - R3: the ID row is in both the active and the inactive layouts.
  - R25: the panel gate, the endpoint and the layout agree.
  - No RS trigger.
- **Testing:**
  - RT1: mock shapes match the real select.
  - RT3: tests use the shared constants.
  - RT5: the real helper is used.
  - RT6: every new export has a test.
  - RT7: mutants m1 to m10 each fail their test, with a green control run.
  - RT8: every denial path asserts that nothing was written.
  - RT10: T1 was the only axis left uncovered.

## Environment Verification Report
N/A. No environment constraints were declared.

## Resolution Status
- **T1:** resolved by adding the case "reports an inactive account without a key as inactive". Red-proof: with the INACTIVE and NO_PUBLIC_KEY checks swapped in a scratch copy, the run went 1 failed, 19 passed, and the failure was the new case. The unmutated control passed 20 of 20.
- **T2:** rejected as unreachable. Only OWNER and ADMIN hold `TEAM_UPDATE` (`src/lib/auth/access/team-permissions.ts`), so no role reaches the panel without also passing `isTeamAdminRole`. The ternary is defensive code with no deny-side input.

## Tightening-only skip — Round 1
Findings applied directly (no Round 2 review):
- [T1] [Minor] missing precedence case — `src/lib/team/sa-grant-ui.test.ts` — applied verbatim.

Justification: the change adds one test case. It is inside the reviewed diff, changes no production behaviour, and touches no security boundary.
