# Code Review: ios-bridge-key-session-binding
Date: 2026-12-05
Review round: 1

## Changes from Previous Round
Initial review. It builds on the Phase 2 self-R-check, whose dispositions are recorded in the deviation log.

Seeds: Ollama was unavailable, so all three experts reviewed the full diff (`git diff origin/main...HEAD`). Local `main` was stale during Phase 2 and has since been fast-forwarded.

## Functionality Findings

### Func-F1 Minor — the favicon disk cache is not cleared when the session ends before any loader exists
- **Where:** `ios/PasswdSSOApp/PasswdSSOAppApp.swift` (the `faviconCacheClearing` hook) and `VaultSessionContext.end()`.
- **Problem:**
  - `FaviconLoader.shared` stays nil until the first unlock of a launch.
  - On a cold launch into sign-in, `needsReauth`, server-identity-changed, or setup, `end()` therefore leaves the previous session's `favicon-cache/` on disk. Those files show which hosts that session had entries for.
  - The plan's member set says `end()` clears the favicon cache.

### Func-F2 Minor — `AutoLockService.init` ignores its store arguments when `localVaultMaterial` is given
- **Where:** `ios/PasswdSSOApp/Vault/AutoLockService.swift` (the init) and the `RootView` call site.
- **Problem:** RootView passes both the stores and `.production()`. The stores and `cacheURL` are unused, and nothing in the code says so.

## Security Findings
No findings.

Observations from the security expert, not raised as findings:
- The server-change path does not clear QuickType identities. Today nothing leaves them registered on that path: they are cleared at launch and on lock, and the locked-state re-registration is SC7. The SC7 branch should cover the server-change entry as well as sign-in.
- `RootView.hostSyncService` is a seventh in-memory holder. It holds no key, and it is overwritten before it is read.

## Testing Findings

### Test-F1 Minor — the single sign-in factory is not an automated gate
`AuthCoordinator` has a default `.production()` material. A future construction site that passes `onSessionStarting: {}` would compile and pass every test while skipping `end()`.

### Test-F2 Minor — the rollback-flag directory is derived in three places
- The writer, the drain, and the wipe each derive the directory themselves.
- The fixture builds its flag path from the wipe's own derivation, so path drift between them could not turn a test red.

### Test-F3 Minor — the failed-bridge-key-delete cell does not check the other two bridge items
When the v2 key delete fails, nothing pins that the v2 meta item and the legacy item are still removed. The legacy item holds the full key material.

### Test-F4 Minor — no wipe test reaches the real `TeamDirectoryStore.clear`
Every wipe test uses a fake team-directory store.

## Adjacent Findings
None.

## Quality Warnings
None.

## Recurring Issue Check

### Functionality expert
- R1–R3: checked, no issue.
- R17, R19, R22, R34, R38, R42, R48: checked, no issue.
- R29 / R39 / R49: Func-F1.
- R35: manual-test artifact present.
- All other rules: N/A.

### Security expert
- R1–R3, R5, R6, R9, R10, R17, R19–R22, R25, R29–R31, R34–R39, R41–R43, R47–R52, R55: checked, no issue.
- RS1 N/A; RS2 N/A; RS3 checked; RS4 checked; RS5 N/A; RS6 N/A.
- All other rules: N/A.

### Testing expert
- R1, R3, R16, R17, R19–R21, R29, R31, R34–R39, R42, R49, R50, R52: checked, no issue.
- R2 / R25 / R48: Test-F2.
- RT1 checked (RT5 shape: Test-F4); RT2 checked; RT3 checked; RT4 N/A; RT6 checked; RT7: four red proofs executed (Test-F1 needs its own); RT8 checked; RT9 N/A; RT10 checked; RT11 checked.
- All other rules: N/A.

## Environment Verification Report

| Path | Status | Evidence |
|---|---|---|
| AC1–AC8 (XCTest) | verified-local | `xcodebuild -project ios/PasswdSSO.xcodeproj -scheme PasswdSSOApp -configuration Debug test` on the iPhone 17 Pro simulator: 948 tests, 0 failures |
| Red proofs 1–4 (Phase 2) and 5–9 (this round) | verified-local | Scratch copies of `ios/`; see the review log and Resolution Status |
| AC9 repo gate | verified-local | pre-PR aggregate: 89/89 pass; `next build` and `vitest` per deviation D15 |
| `ios-ci` | verified-CI pending | Runs on the PR |
| Manual M0, (a)–(h), A1–A3 | blocked-deferred | Plan E2 (the biometric ACL and `ASWebAuthenticationSession` have no XCTest equivalent) and E3 (two accounts on one server). Script: `ios-bridge-key-session-binding-manual-test.md`. They need a physical device, which the plan's Testing strategy names. |

## Resolution Status

### Func-F1 Minor — favicon disk cache survives a session that ends before any loader exists — Fixed
- **Action:** added `FaviconLoader.clearDiskCache()`, a nonisolated static method. `clearCache()` now calls it, and the app's `faviconCacheClearing` hook calls it whenever `shared` is nil.
- **Modified files:** `ios/PasswdSSOApp/Vault/FaviconLoader.swift`, `ios/PasswdSSOApp/PasswdSSOAppApp.swift`.
- **Test:** `FaviconLoaderTests.testClearDiskCacheWithoutALoader_removesDiskDirectory`.
- **Red proof 9:** making `clearDiskCache` a no-op turns this test and `testClearCacheRemovesDiskDirectory` red.

### Func-F2 Minor — `AutoLockService.init` ignores its store arguments when `localVaultMaterial` is given — Fixed
- **Action:** the init's doc comment now says that `bridgeKeyStore`, `wrappedKeyStore`, `teamDirectoryStore` and `cacheURL` are unused when the material is non-nil.
- **Why not the other fix:** dropping `.production()` at the RootView call site would build the material from RootView's `cacheURL`, which falls back to `/dev/null`. Plan C1 forbids that fallback.
- **Modified file:** `ios/PasswdSSOApp/Vault/AutoLockService.swift`.

### Test-F1 Minor — single sign-in factory not gated — Fixed
- **Action:** new `SignInCoordinatorSourceScanTests`. It scans `ios/PasswdSSOApp/**/*.swift`, located through `#filePath` and read with a plain `try`.
  - The `AuthCoordinator(` / `AuthCoordinator.init(` sites must be exactly `RootView.swift` and `SessionRestorer.swift`.
  - Floor: more than 20 files scanned.
  - Positive control: the RootView construction must sit inside `makeSignInCoordinator`.
- **Red proof 5:** a third construction in `AutoLockService.swift` turns the scan red.

### Test-F2 Minor — rollback-flag directory derived in three places — Fixed
- **Action:** added `AppGroupContainer.vaultDirectoryURL()`, plus the internal `vaultDirectory(in:)` / `cacheFileURL(in:)` that it and `cacheFileURL()` share. Every derivation now goes through them:
  - the extension's flag writer
  - the host drain (`RootView`)
  - `AppGroupWrappedKeyStore`
  - `TeamDirectoryStore`
  - `ensureDirectoryExists`
  - the wipe (through `cacheFileURL()`)
  - the fixture
- **Test:** `testWipe_removesTheFlagTheWriterPutInTheSharedVaultDirectory`. The real writer writes into `vaultDirectory(in:)`, and the wipe resolves the flag path through `cacheFileURL(in:)`.
- **Red proof 7:** moving the cache out of the vault directory turns this test red, along with every fixture-seeded cell.

### Test-F3 Minor — failed bridge-key delete leaves the sibling items unchecked — Fixed
- **Action:** `testWipe_bridgeKeyDeleteFails_otherStepsRunAndErrorRethrown` now asserts that the v2 meta item and the legacy item are gone.
- **Red proof 6:** making `BridgeKeyStore.delete` stop at the first failure turns this test red.

### Test-F4 Minor — real `TeamDirectoryStore.clear` never exercised — Fixed
- **Action:** `TeamDirectoryStore` gained an internal `init(baseDirectory:)`, the same seam `AppGroupWrappedKeyStore` has. `testWipe_realTeamDirectoryStore_removesItsFile` saves through the real store and wipes it.
- **Red proof 8:** making `clear()` a no-op turns this test red.

### Verification after the fixes
- Full suite: 948 tests, 0 failures. That is 943 plus the five new tests.
- One run before this failed only because the simulator refused to launch the app ("Application failed preflight checks"). The rerun after `simctl shutdown all` was green.

# Review round 2
Date: 2026-12-05

## Changes from Previous Round
Round-1 fixes (commit `7b223048c`) were re-reviewed. Security: no findings and no boundary widened (R43). Functionality: 2 new Minor findings. Testing: 4 new Minor findings. Every round-1 fix was confirmed correct.

## Findings and resolution

| ID | Severity | Problem | Resolution |
|---|---|---|---|
| Func-R2-F1 | Minor | `FaviconLoader.faviconCacheDirectory()` still builds `<container>/vault` by hand | Fixed: it now derives from `AppGroupContainer.vaultDirectoryURL()` and keeps the temp-dir fallback. |
| Func-R2-F2 | Minor | `AutoLockService`'s default `faviconCacheClearing` lacked the no-loader disk fallback, so two policies existed | Fixed: `FaviconLoader.clearSessionCache()` is now the one session-end clear; the app hook and the `AutoLockService` default both call it. |
| Test-R2-1 | Minor | Nothing pinned the no-loader branch of the hook | Fixed: the branch lives in `clearSessionCache(loader:diskDirectory:)`, and `testClearSessionCacheWithoutALoader_removesDiskDirectory` drives it with `loader: nil`. The app hook is a one-call wiring site, which per plan Considerations is checked by the compiler and review, not a test. Red proof 10: dropping the disk clear in the nil branch turns it red. |
| Test-R2-2 | Minor | The new favicon test wrote into the real App Group container | Fixed: the test uses a per-test temp directory through the `diskDirectory:` / `clearDiskCache(at:)` seam, cleaned up by `defer`. The pre-existing `testClearCacheRemovesDiskDirectory` is unchanged. |
| Test-R2-3 | Minor | The flag-path test was redundant with the fixture defaults, and its comment was stale | Fixed: replaced by `testVaultDirectoryIsTheCacheFilesParent`. It compares `vaultDirectory(in:)` with `cacheFileURL(in:).deletingLastPathComponent()`, and does the same for the production `vaultDirectoryURL()` / `cacheFileURL()` when the container resolves. Red proof 7 (re-run) turns it red. |
| Test-R2-4 | Minor | The positive control did not pin that the factory passes `context.end()` | Fixed: the control now asserts that the factory body contains the `context.end()` hook and `.production()`. Red proof 11: blanking the hook turns it red. |

Verification: full suite 948 tests, 0 failures.

# Review round 3
Date: 2026-12-05

## Changes from Previous Round
The round-2 fixes (commit `76965239b`) were re-reviewed.
- **Functionality:** no findings. The favicon path is byte-identical in both the entitled case and the fallback case, and actor isolation is sound.
- **Security:** no findings. The clear never leaves `favicon-cache/`, no production caller passes the test seams, and no boundary was widened.
- **Testing:** 1 Minor finding and 1 Adjacent finding.

## Findings and resolution

| ID | Severity | Problem | Resolution |
|---|---|---|---|
| Test-R3-1 | Minor | The loader branch of `clearSessionCache` was untested, and `diskDirectory` was ignored there without saying so | Fixed. The `FaviconLoader` test init accepts an optional `urlCache` (production init unchanged). `testClearSessionCacheWithALoader_removesItsMemoryEntries` seeds an in-memory cache on a real loader and asserts the session clear empties it. The doc comment now says `diskDirectory` applies only when there is no loader. Red proof 13 turns this test red: the loader branch clears only the disk. |
| Test-R3-ADJ-1 | Minor (pre-existing, changed file) | `testClearCacheRemovesMemoryEntries` never called `FaviconLoader`, so the test was vacuous | Fixed. It now injects the seeded cache into a real loader and calls `loader.clearCache()`. Red proof 12 turns both memory tests red: `clearCache` stops calling `removeAllCachedResponses()`. |

**Accepted: the default argument `loader: FaviconLoader? = shared` is not driven by a test.**
- **Anti-Deferral check:** acceptable risk.
- **Worst case:** a future edit changes the default to `nil`. Session end then skips the in-memory favicon cache, which holds images for hosts of the ended session, until the process exits; the disk half is still cleared.
- **Likelihood:** low. The default is one token, and the sign-out path reaches it twice (the hook and the `AutoLockService` default).
- **Cost to fix:** high relative to the risk. Pinning it means configuring the process-wide `shared` singleton in a test, whose production init builds a disk `URLCache` in the App Group, so other `FaviconLoader` tests would depend on test order.
- **Orchestrator sign-off:** the acceptable-risk exception is satisfied.

## Tightening-only skip — Round 3
Findings applied directly, with no round-4 review:
- [Test-R3-1] [Minor] loader-branch test, test-init `urlCache` seam, doc comment — `ios/PasswdSSOApp/Vault/FaviconLoader.swift`, `ios/PasswdSSOTests/FaviconLoaderTests.swift`
- [Test-R3-ADJ-1] [Minor] the vacuous memory test now drives the real loader — `ios/PasswdSSOTests/FaviconLoaderTests.swift`

Justification:
- Every finding is within the round-2 fix scope (`FaviconLoader`).
- Production behaviour is unchanged: the diff adds an optional parameter to the test initializer and edits a doc comment.
- No security-boundary predicate is touched.
- Red proofs 12 and 13 show the new assertions can fail.

Verification: full suite, 949 tests, 0 failures.

## Termination
- All three experts returned no findings on round 3 apart from the Test-R3 items applied above.
- No Critical or Major finding was raised in any round.
- Code review complete.
