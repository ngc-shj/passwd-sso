# Plan Review: add-age-key-paste

Date: 2026-12-14
Review rounds: 6 (Round 1 full; Rounds 2–6 incremental)

## Changes from Previous Round

Round 6 fixes: `written` filter made compatible-only (functionality F1); ja test wiring specified (testing F1); compatible JSON `passphrase` set to null (security F1); wording of the CLI guard and the passwd-sso invariant (security F2/F3, functionality F2); fixture and team-export test named (testing F3/F4); forbidden patterns enforced by the guard test (testing F5).

## Decisions taken during review

- Compatible JSON carries no SSH key material (`privateKey`, `passphrase` → null). Decided by the user (Round 5 question). `passphrase` added in Round 6 for the same reason.
- Compatible export excludes age entries by `keyType` only. The web containment helper was removed; containment is used only in the CLI guard.
- SC5 (sign-authorize cannot refuse age entries) and SC7 (share copies carry the key) are accepted, recorded in the plan.

## Saturation

Saturation call, with the rule that fired: rounds completed ≥ 2; no Critical or Major open. Round 6 raised two Major findings (functionality F1, testing F1). Both were wording and wiring defects in the plan text, fixed in the plan. They were not re-verified by a reviewer after the fix. No finding was against the design. Minor findings were resolved or recorded as SC entries.

## Recurring Issue Check (summary)

- R29: derived figures checked (74-character length = 15 + 1 + 52 + 6; 32-byte scalar)
- R34: export `e.password` bug is in this PR (fixed, not deferred)
- R40: consumer walkthrough for the blob and overview shapes (C3)
- R42: CLI guard member set is `loadSshKeys`; sign-authorize consumer checked (SC5)
- R47/R48: one routing predicate (`isAgeSecretKeyText`) for the form
- R49: CLI guard is claimed only as the sole barrier the plan relies on
- R52: export change widens reach to the team export; covered by C6 tests
- RS3: C1 bounds (74 characters, no internal whitespace, strict padding)
- RS4: fixtures are throwaway test keys (VE1)
- RT7/RT8: C4 prove-red and compatible-vs-passwd-sso paired allow/deny cases

## Result

Plan converged for Phase 1. Plan: [add-age-key-paste-plan.md](add-age-key-paste-plan.md)

## Phase 3 corrections to this record

The Phase 3 code review was rerun on a stronger model. It found the following problems with this plan review. Details are in the deviation log and code review.

- The saturation call was premature. The two Round-6 Majors were never re-verified. Plan C2 (reset on every failed parse) and C5 (rewriting the shared i18n keys) both caused defects that Phase 3 fixed (D12, D13).
- The R47/R48 line above is incomplete. There is one routing predicate in the form, but the export and the CLI each decide "is this age?" differently. This is now recorded as SC9.
- The review did not check which key form `age-keygen` generates by default. That is the post-quantum form, which the plan rejected (D11).
