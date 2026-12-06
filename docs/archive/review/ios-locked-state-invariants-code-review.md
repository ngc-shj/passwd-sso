# Code Review: ios-locked-state-invariants
Date: 2026-12-05
Review round: 1

## Changes from Previous Round
Initial review. It builds on the Phase 2 self-R-check (review log, "Self-R-check").

Ollama was unavailable, so all three experts reviewed the full diff `aa730022f...HEAD` (this branch only; `aa730022f` is the tip of `fix/ios-bridge-key-session-binding`).

## Functionality Findings

### Func-F1 Minor — the suspension residual is attributed to the wrong mechanism (R29)
Three places say that a replace straddling a lock stays until the launch clear "if the process is suspended": `VaultLockGate.swift`, `ios-app.md` and plan C3.

A suspended process keeps its in-flight Task, so on resume the compensation itself removes the identities. The launch clear is the backstop only if the process is terminated.

Verified with no finding:
- `set` opens the gate before it starts the mint.
- `.failLocked` never reaches `set`.
- Only `VaultListView`'s view-model registers; demo stays nil.
- The BGTask gets the live gate.
- Every unlocked→locked transition closes the gate.
- Nothing else opens it.
- The writer member sets match C2/C3.
- `performIfUnlocked` cannot deadlock.

## Security Findings
No findings.

Verified:
- No path opens the gate without a completed unlock.
- No upload-token or identity writer bypasses the gate (re-derived from primitives).
- `lock()` and `signOut` close the race for an in-flight mint.
- Holding the `NSLock` across the Keychain save cannot deadlock.
- The server-change and sign-in entries now cover QuickType through the same gate, which closes the observation carried over from `ios-bridge-key-session-binding`.

## Testing Findings

### Test-F1 Minor — the unlock-path registration depends on call order, and no case would catch a reorder
`refreshCredentialIdentities` in the unlock path relies on `onVaultReady` → `set` → `markUnlocked()` running first. A reorder fails closed silently. M3's background/foreground cycle would hide it, because the foreground refresh re-registers.

### Test-F2 Minor — the source scan misses a second `VaultSessionContext(`
Each context owns a fresh gate. A second production context would be a second gate that `AutoLockService` never closes.

Verified with no finding:
- Every handler is reset after its test.
- Parallel testing is off.
- Mint tasks are awaited.
- Waits are bounded, and the timing test can only fail in one direction.
- Lock flips are driven by events.
- Each red proof fails for its stated reason.
- The scan's file floor has headroom (80 against 105).
- The untested production wiring closures are the accepted F-T5.

## Adjacent Findings
None.

## Quality Warnings
None.

## Recurring Issue Check
- **Functionality:** R29 → Func-F1. Checked OK: R1–R3, R10, R17, R19–R22, R25, R34, R35, R38, R39, R41–R43, R47–R50. Others N/A.
- **Security:** checked OK: R1, R3, R9, R17, R29, R38, R39, R42, R47 (accepted surface-form), R48, R49. RS1–RS6 N/A. Others N/A.
- **Testing:** R35 → Test-F1; R47 → Test-F2. Checked OK: R1–R3, R10, R17, R19–R21, R29, R34, R36, R38, R39, R41, R42, R48–R51, R53, R55, RT1–RT11. Others N/A.

## Environment Verification Report

| Path | Status | Evidence |
|---|---|---|
| C4 unit tests, AC1, AC2 | verified-local | `xcodebuild … -configuration Debug test` on the iPhone 17 Pro simulator: 981 tests, 0 failures. Red proofs 1–11 and 12 are in the review log. |
| `ios-ci` | verified-CI pending | Runs on the PR. |
| M1–M7, A1–A2 | blocked-deferred | Plan V2 (`ASCredentialIdentityStore` and the real shared Keychain exist only on a device) and V3 (the idle race needs a suspended app). The script is `ios-locked-state-invariants-manual-test.md`; the plan's Testing strategy names the device session as owner. |

## Resolution Status

### Func-F1 Minor — Fixed
`VaultLockGate.swift`, `docs/architecture/ios-app.md` and plan C3 now say the same thing. The identities stay registered while the process is suspended. The resumed task's compensation removes them, or the launch clear does if the process is terminated first.

### Test-F1 Minor — Fixed
Added manual case **M7**:
1. Launch and unlock.
2. Switch straight to Safari.
3. Suggestions appear.

Only the unlock-path registration can produce them, because `.background` keeps identities and no foreground refresh ran. M7 pairs with M1's locked expectation. Deviation D11.

### Test-F2 Minor — Fixed
`VaultLockGateSourceScanTests`:
- forbids `VaultSessionContext(` / `.init(` outside `PasswdSSOAppApp.swift`;
- adds a positive control that exactly one construction exists.

Red proof 12: a second construction in `RootView.swift` turns `testForbiddenPatternsAbsent` red.

### Tightening-only skip — Round 1
Findings applied directly, with no round-2 review:
- [Func-F1] [Minor] residual wording — `ios/Shared/Lock/VaultLockGate.swift`, `docs/architecture/ios-app.md`, plan C3 — doc comments and prose only.
- [Test-F1] [Minor] manual case M7 — `ios-locked-state-invariants-manual-test.md` — doc only.
- [Test-F2] [Minor] scan pattern and positive control — `ios/PasswdSSOTests/VaultLockGateSourceScanTests.swift` — test only, red-proven.

Justification:
- No production code changed in this round.
- Each finding is Minor.
- The production boundary predicates (the gate, `lock()`, the writers) are untouched.
- The security expert returned no findings on them.

Verification after the fixes: 981 tests, 0 failures.

## Termination
Code review complete. There were no Critical or Major findings, and every Minor finding was resolved.
