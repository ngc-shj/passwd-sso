# Code Review: stepup-deferred-decisions

Three reviewers per round (functionality, security, testing). Round 1 reviewed the
branch after the Phase 2 self-check, whose fixes are in the deviation log.

## Round 1

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| S1 | Major | `POST /api/emergency-access/[id]/request` was left ungated, but once the wait ends nothing else is asked before the grantee's session receives the owner's ciphertext, and the same session returns what a passphrase guess can be tested on. | Gated, before its limiter; the grantee card replays it. Eight methods are now gated and eight are not. |
| F1 | Major | The vault-setup replay skipped the length and confirmation checks, and the inputs stayed editable while setup ran, so a vault could be created under a passphrase the user never confirmed. | The check moved into the replayed function; both inputs are disabled while setup runs. |
| F2 | Minor | Escape closed the passkey dialog during the ceremony without stopping the action (predates the branch). | `PasskeyReauthDialog` ignores the close while the ceremony runs, which covers callers outside the hook too. |
| S2 | Minor | The doc called a permanent emergency-access revoke and an unusable confirm undoable; neither is when the owner cannot unlock their vault, and a confirm ends a pending request silently. | Doc states both. The decisions stand: the holder gains no access, and an ungated reject ends the request as well. |
| S3 | Minor | Cancelling a vault reset can block the next one for a day. | Doc states it. |
| S4 | Minor | "Sign out everywhere" also revokes extension and phone tokens; an unusable attachment key stops key rotation. | Doc states both. The ungated upload has the second effect too, so gating migrate would not prevent it. |

Testing: no findings; 13 further mutants turned tests red. Two survived and were not
raised: swapped `dryRun` and `force` in the sync replay (the only caller sends both as
false), and the invitation gate placed after the duplicate-member checks (still after the
permission check and before every write).

## Round 2

Functionality and testing: no findings; eight more mutants turned tests red.

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| S5 | Minor | The migrate reason said the ungated upload can also lose an existing attachment; the delete can, the upload cannot. | Sentence corrected. |

## Tightening-only skip — Round 2

S5 was applied without a third round: one documentation sentence inside the Round 1 fix,
with no change to code or to any decision.

## Environment

- Full pre-PR checks passed on the Round 1 fix commit.

- Integration tests importing a changed handler ran on a scratch database: pass.
- E2E: run locally at `b03d044ff` against a production build and a throwaway database, with the
  extension project's build skipped. The two changed specs pass (9 tests). The full suite: 216 passed,
  2 failed, 2 skipped, 1 did not run. `session-passkey-gate` failed on a Sentry request the local DSN
  caused and passes with Sentry unset. `rekey-body-limit` refuses any server Playwright did not start
  itself, so its two tests run only in CI.
