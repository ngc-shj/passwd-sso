# Code Review: stepup-route-table-gate

Date: 2026-12-31. Three experts per round (functionality, security, testing). Adversary: none.
Corpus: `src/app/api/**/route.ts` (237 files) and the doc.

## Round 1 (initial review)

No defect in the gate's logic. The testing review removed each of the 72 real step-up calls, and separately broke
each `if`, on a copy of the tree: 144 of 144 caught, one finding each. The findings are about what the list and doc say.

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| CS1, CF1 | Major (R29) | The emergency-access rows read as if the owner confirms by hand; the owner's unlocked client confirms on its own | `POST` and `confirm` rows reworded; the `directory-sync/[id]/run` row now says a run also adds and reactivates members |
| CS2, CF1 | Major (R42) | `emergency-access/[id]/accept` and `vault/setup` register the public key that another person's client then wraps a key to, on the session alone, yet were listed as settled | Both moved to Deferred |
| CS3 | Major (R29) | "The previous version is kept in history" presented an overwrite as recoverable; history keeps 20 versions and never the overview | Reasons reworded; the doc's NOT-gated text states the limit |
| CS4 | Minor (R3) | `DELETE /api/sessions` also revokes extension and iOS tokens, while `user/mcp-tokens` DELETE is Deferred | Moved to Deferred |
| CS5 | Minor | The failure message did not mention the Deferred table | Added |
| CS6 | Minor (R49) | The numbered classes omitted kinds of route the gated tables already hold | Classes 1 and 6 extended to match the rows; emergency access named as undecided |
| CF2 | Minor (R29) | Share links and sends sat under "doc: NOT gated", which does not name them | Own section |
| CF3 | Minor (R29) | Plan C1 said `(gated`, the code requires `routes (gated` | Plan corrected |
| CF4 | Minor (R29) | `travel-mode/enable` only sets a flag; hiding is client-side | Reworded |
| CT1 | Minor (RT7) | No test that an exempt entry covers every mutating method | Fixture extended |
| CT2 | Minor (RT7) | `DOC_FORMAT` line numbers not asserted | Asserted |

Result of the moves: 15 new Deferred rows, 113 list entries.

Seeds rejected: conditional returns and `&&` narrowing (limit stated in the gate header; no instance beyond
`mcp/authorize/consent`), whole-file exempt entries (stated in the file's header), `NO_ROUTES` order (as in C3),
`PUT,DELETE` without a space and `if ((e))` (refused with a message; no instance).

### Recurring Issue Check

- Functionality: R29, R42, R3 fired (CF1-CF4). R1, R17, R18, R33, R44-R50, R52 clean. Others not applicable.
- Security: R29, R42, R3, R49 fired (CS1-CS4, CS6). R1, R17, R18, R33, R36, R44, R46-R48, R50, R55, RS4 clean. Others not applicable.
- Testing: RT7 fired (CT1, CT2). R16, R18, R19, R29, R33, R42, R44, R45, R50, RT2, RT3, RT5, RT6, RT8-RT11 clean. Others not applicable.

### Environment Verification Report

N/A: no environment constraints declared in Phase 1.

## Round 2

Round 1 findings: all resolved. Functionality and testing: no findings.

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| CS7 | Minor (R3, R49, new) | "Emergency access is in no class yet" (from the CS6 fix) would send a new emergency-access mutation to the settled list under the list's own rule | The doc now counts it as classes 1 and 2, with gating undecided |

Recurring Issue Check: R3 and R49 fired (CS7); R29, R42, RT7, RT10 rechecked, clean; others as in round 1.

## Round 3 (confirming CS7)

No findings. All findings of rounds 1 and 2 are resolved; none is carried forward.
