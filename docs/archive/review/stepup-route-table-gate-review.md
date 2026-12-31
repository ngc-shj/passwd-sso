# Plan Review: stepup-route-table-gate

Date: 2026-12-31

## Round 1 (initial review)

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| F1, S4, T3 (limit) | Major | The accepted `if` condition was undefined; `mcp/authorize/consent` narrows it so the 403 passes the checked `if` | Condition is `X` or `X && ...`; limit stated under "Not claimed" (C2) |
| F2, S1 | Major | The Deferred criterion was applied to `directory-sync` run only | One rule applied to all 128 methods; 10 Deferred rows (C4) |
| S2 | Major (prose) | "A lost call goes unnoticed" is false: `check-step-up-client-coverage.sh` catches it | Objective corrected; division of work between the gates stated |
| T1 | Major | One fixture per code leaves most refusal branches unproven | One fixture per branch, listed (C6) |
| T2, F5 | Major | Zero routes, missing input and list errors had no code | `NO_ROUTES`, `INPUT_MISSING`, `LIST_FORMAT` (C1, C3) |
| T3 | Major | Accepted shapes not pinned | Listed as passing fixtures (C6) |
| F3 | Minor | `export { x as _x }` not stated as accepted | Stated (C2) |
| F4 | Minor (prose) | Two rows of the #1141 table inaccurate | Corrected |
| S3 | Minor | A state-changing GET is never asked for a classification | Stated under "Not claimed" (C3) |
| T4 | Minor | Nothing pins the CI wiring | Test on the `queue_step` line (C6) |
| T5 | Minor | Which findings appear together was undefined | One defect, one finding (C3) |
| T6 | Minor | Commented-out call had no fixture; plain import not exempted | Both added (C2, C6) |

Recurring Issue Check, round 1. Functionality: R29 (F4), R42 (F2), R47 (F1, F3), R49 (F1) fired; R1, R3, R17,
R18, R33, R44, R45, R46, R48, R50 checked clean; rest not applicable. Security: R3/R42 (S1, S3), R29 (S2), R49
(S3, S4) fired; R1, R18, R33, R36, R44, R46, R47, R48, R50, R55 clean; rest and RS1-RS7 not applicable. Testing:
RT7 (T1, T2, T4, T5, T6), RT10 (T3) fired; R33, R42, R44, R45, R47, RT2, RT5, RT6, RT11 clean; rest not applicable.

## Round 2 (changes: all round 1 resolutions)

| ID | Severity | Kind | Finding | Resolution |
|---|---|---|---|---|
| F6 | Major | design | `operator-tokens/[id]` DELETE has a recorded no-step-up decision, so it is not open (corrects F2) | Moved to the list with the citation |
| F7, S5 | Minor | design | Near misses of the C4 rule left out without a reason | Rule and near misses spelled out; `access-requests` POST deferred as a precursor |
| S6 | Minor | prose | The rule omitted "accepts a browser session" | Added |
| T7 | Minor | design | Input findings cascade | Input findings stop the run before classification |
| T8 | Minor | design | Branch list not exhaustive | Added |
| T9, F9 | Minor | design | The shared parser drops repeats silently; "malformed row" undefined | Detected in the script; defined in C1 |
| T10, F8, S7 | Minor | prose | Acceptance 1 asked for a method where the finding gives file:line | Reworded |

Recurring Issue Check, round 2. Functionality: R29, R42 (F6, F7) fired, R1 touched (F9). Security: R3/R42 (S5),
R49 (S6) fired. Testing: RT7 (T7, T8), R29 (T9, T10) fired. All others clean or not applicable, as in round 1.

## Round 3 (closing check)

| ID | Severity | Kind | Finding | Resolution |
|---|---|---|---|---|
| F10 | Minor | prose | The "safe-side" comment on `reset-vault/[resetId]/revoke` is about role hierarchy, not step-up | Moved to Deferred |
| S8 | Minor | design | `emergency-access/[id]/request` POST meets the rule but was listed | Moved to Deferred |

Testing: no findings. No Critical or Major finding is open, and nothing is carried forward. The plan is locked.
R29 (F10) and R42 (S8) fired; all other rules as in round 2.
