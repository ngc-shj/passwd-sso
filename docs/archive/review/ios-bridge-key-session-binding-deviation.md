# Coding Deviation Log: ios-bridge-key-session-binding

| # | Where | Plan says | Implemented | Reason |
|---|---|---|---|---|
| D1 | `HostTokenStore.deleteAll` | C7: the CAS and the unconditional `saveTokens` share the static lock | `deleteAll` takes the same lock | Without it a CAS can pass its compare, lose the race to a sign-out's `deleteAll`, and then write the old session back — the exact case AC7's "then `deleteAll`" cell describes. |
| D2 | `LocalVaultMaterial` access level | Signature shown without access modifiers | `public struct`, `public init`, `public static func production()`, `public func wipe()`; `removeIfPresent` internal | `AuthCoordinator.init` and `AutoLockService.init` are `public` and take it (with a `.production()` default), which requires a public type and factory. |
| D3 | `ServerURLSetupViewModel.init` | C8 names "an injected `onVaultContextEnded`"; only the view's init is pinned as default-free | The view model's hook has no default either | Same Func-F1 reasoning as the view; the two existing tests pass `{}` (fixture-only). |
| D4 | `BackgroundSyncRunner.attempt` | C6: the nil-context decision moves into `attempt` | Added a generic overload `attempt(passkeyRequirement:context:sync:)` that returns `(false, false)` for nil and otherwise delegates to the existing `attempt` | Keeps the existing signature, so the four existing `BackgroundSyncAttemptTests` cells stay untouched; the runner calls the overload. |
| D5 | `MobileAPIClient` | C7: "loads the refresh token it presents, keeps that value, and passes it to `persist`" | Public `refreshToken()` kept (its test caller unchanged); new private `rotateTokens(presenting:)`; `doRefreshAndPersist` loads once and passes the value to `rotateTokens` and `persist(_:replacingRefresh:)` | Smallest change that threads the presented value without changing the public API. |
| D6 | `LockStateReducerTests.swift` | Listed under fixture-only changes | Not changed | It never constructs `AutoLockService` or any other changed symbol (R19 grep). |
| D7 | Forbidden pattern `"rollback-flag.json"` | No literal outside `RollbackFlagWriter.swift` | Applied to every added line; the pre-existing literals in `RollbackFlagDrainTests.swift` / `RollbackFlagWriterTests.swift` are left | They predate this branch and pin the on-disk name independently of the constant (a renamed constant would otherwise pass silently). Orchestrator may switch them to the constant if the gate should be tree-wide. |
| D8 | `AuthCoordinatorTests.swift` existing cells | Fixture-only | They pass `onSessionStarting: {}` but keep the default `.production()` material and default `PasskeyRequirementStore` | Fixture-only rule; none of them reaches the wipe (key-loader cells never sign in, trust cells fail before the exchange). New tests inject every store. |
| D9 | `docs/architecture/client-reauth-timing.md` | Not in the Files list | One table row corrected | The "Sign in again" row described the old Face ID-after-re-sign-in behaviour. |
| D10 | `AutoLockService` stored properties | C3 keeps the init parameters | `bridgeKeyStore`, `wrappedKeyStore`, `teamDirectoryStore`, `cacheURL` are no longer stored | They are only used to build the default material; `signOut` goes through `LocalVaultMaterial` only. |
| D11 | `LocalVaultMaterial.removeIfPresent` | "a missing file is success, any other error is thrown" | `fileExists` check then `removeItem` | Matches the existing idiom (`clearAll`, `TeamDirectoryStore.clear`) and avoids depending on which `CocoaError` code `removeItem` reports for a missing path. |
| D12 | `AutoLockServiceTests.makeService` | Fixture-only | Gained `onVaultContextEnded: @escaping @MainActor () -> Void = {}` | Lets the AC5 cells observe the hook without duplicating the helper; existing callers unchanged. |
| D13 | Verification host (E1) | `xcodebuild test` on z1mn-island or `ios-ci` | Run on the developer Mac (Xcode, iPhone 17 Pro simulator) with the CI command (`xcodegen generate` → `xcodebuild -project ios/PasswdSSO.xcodeproj -scheme PasswdSSOApp -configuration Debug test`): 943 tests, 0 failures, no Swift 6 strict-concurrency diagnostics. `ios-ci` re-runs it on the PR. | The Mac has Xcode; the result is the same command on the same project. |
| D14 | Red proofs (C5, AC1, AC5, AC7) | Run on a scratch copy | Run on four scratch copies of `ios/` (real source untouched); each mutation turned its tests red. Results in the review log, section "Phase 2 — verification". | As planned; recorded for traceability. |
| D15 | AC9 repo gate (`npx vitest run`, `npx next build`) | Both pass | `next build` passes with `AUTH_CLAIM_BINDING=strict` exported for the run: the local `.env` configures two SSO providers without that setting, and the provider-config check refuses it. `vitest` fails 19 tests in 6 files under `scripts/__tests__/` (backup-db `pg_restore`, check-e2e-selectors, check-raw-sql-usage, check-worker-bundle-smoke, module-specifier, pre-pr-rls-whitelist). | The diff touches only `ios/` and `docs/` (`git diff --name-only origin/main...HEAD`), so neither result depends on it; both are this host's environment. CI's web jobs are the authority for the repo gate. |

## Phase 2 self-R-check dispositions

### Func-R39 Major / Test-F1 Minor — an in-flight top-up or a locked-state QuickType registration can leave X's metadata past the sign-in — Out of scope (different feature)
- **Anti-Deferral check**: out of scope (different feature), tracked by plan SC7 (user decision 2026-12-05).
- **Justification**:
  - The persisted re-writes (cache, team directory, wrapped team keys) by a task that captured the context before `end()` are the plan's declared residual (b): they are encrypted under X's material, which the wipe destroyed, so Y cannot read them and nothing is disclosed; SC5 records why a generation fence was not adopted.
  - The QuickType half is the locked-state re-registration that SC7 assigns to `fix/ios-locked-state-invariants`, the next branch, implemented in this same session right after this PR. Its registration post-check removes identities registered while locked, and every path into sign-in has the vault locked.
  - Manual-test A1 and (c) now say that the QuickType half belongs to SC7, so a device run does not record it as this branch's failure.
  - TODO(ios-locked-state-invariants): QuickType identities registered by a locked-state top-up survive a re-sign-in until Y's first sync.
- **Orchestrator sign-off**: the out-of-scope exception holds — the plan names the owner (SC7), and the user approved the split.

### Func-R29 Minor — plan C7 gave the wrong reason for the replay behaviour — Fixed
The plan line now says that joined callers share the error and that the coordinator replays only successes.

### Test-F2 Minor — the AC8 rollback-flag assertion was vacuous — Fixed
`testServerChange_wipesMaterialAndEndsContext` and `testNoPreviousConfig_materialPresent_isWiped` now seed the rollback flag with the real writer before the wipe.

## Phase 3 round 1 additions (not in the plan)

| # | Where | Plan says | Implemented | Reason |
|---|---|---|---|---|
| D16 | `AppGroupContainer` | The flag path is `cacheFileURL().deletingLastPathComponent()` + file name | Unchanged for the wipe, but `vaultDirectoryURL()` / `vaultDirectory(in:)` / `cacheFileURL(in:)` added, and the writer, drain, wrapped-key store and team-directory store derive `vault/` through them | Test-F2: one derivation, so the wipe and the writers cannot drift apart. |
| D17 | `TeamDirectoryStore` | Not in the Files list | Internal `init(baseDirectory:)`, mirroring `AppGroupWrappedKeyStore` | Test-F4: lets a wipe test reach the real `clear()`. |
| D18 | `FaviconLoader`, `PasswdSSOAppApp` favicon hook, `AutoLockService` default | `end()` clears favicons via the injected hook | Both call `FaviconLoader.clearSessionCache()`: the live loader's caches, or the disk cache alone when no loader exists; `faviconCacheDirectory()` derives from `vaultDirectoryURL()` | Func-F1 / round-2 Func-F1–F2: before the first unlock of a launch, `shared` is nil, and the plan's claim did not hold. |
| D19 | `SignInCoordinatorSourceScanTests` | Forbidden pattern checked by review grep | Also an XCTest source gate | Test-F1: makes the single-factory rule a CI gate. |
