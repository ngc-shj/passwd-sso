# Coding Deviation Log: ios-locked-state-invariants

| # | Where | Plan says | Implemented | Reason |
|---|---|---|---|---|
| D1 | `AutoLockService.init` | Required `lockGate:` | Placed after `localVaultMaterial:` and before the trailing `onVaultContextEnded:` | Keeps the required closure last. Position only. |
| D2 | Red proof 8 | "in `set`, do not start the mint" | `set` returns an empty `Task {}` instead of the minting task | The staged-token assertion then fails on its own, rather than only an `XCTUnwrap` on a nil task. |
| D3 | Red proof 6 | `syncAndRegister` gets a fresh unlocked gate | Done as an inline `VaultLockGate()` + `.markUnlocked()` | The source scan also turns red on that spelling; the behavioural tests fail independently. |
| D4 | Composed foreground and `syncAndRegister` tests | No file named | New `LockedStateWritersTests.swift` | Both share one harness: a real context, `AutoLockService` and refresher. |
| D5 | Test isolation | No real App Group in new tests | Every new test passes an isolated `PasskeyRequirementStore` to `MobileAPIClient` and `AutoLockService`. `VaultViewModelTests.makeClientAndSyncService` gained an optional `passkeyRequirement:` whose default keeps the old behaviour | A 2xx response and `signOut` both clear that store. Older tests are unchanged. |
| D6 | `VaultSessionContextTests` mint client | — | The test client's `jwk` is EC-shaped instead of `[:]` | With an empty JWK the mint request never ran, so nothing was staged. |
| D7 | `syncAndRegister` test stub | — | The stub sync closure is `{ @Sendable in … }` | Swift 6 rejects sending a non-Sendable closure from the `@MainActor` test. The production signature is unchanged. |
| D8 | Call-site list | "`BackgroundSyncTask.register(` / `BackgroundSyncRunner(`: `PasswdSSOAppApp.init`" | `BackgroundSyncRunner(` is built inside `BackgroundSyncTask.register` (`BackgroundSyncTask.swift`); the App calls only `register` | Plan prose imprecision; both sites were migrated. |
| D9 | Verification host (V1) | z1mn-island | Run on the developer Mac (Xcode, iPhone 17 Pro simulator) with the `ios-ci` command | The Mac has Xcode; same command, same project. |
| D10 | Base | Stacked on `fix/ios-bridge-key-session-binding` at plan time | Merged that branch's final state (its Phase 3 fixes) before implementing | The plan uses its `VaultSessionContext`; the Phase 3 fixes touched `FaviconLoader` / `AutoLockService`. |
| D11 | Manual tests | M1–M6 | M1–M7: M7 checks that the unlock path registers identities by itself | Phase 3 Test-F1: M3's background/foreground cycle hides a broken unlock-path registration. |
| D12 | `VaultLockGateSourceScanTests` | Forbids extra `VaultLockGate(` / `.markUnlocked(` / defaulted gates | Also forbids a second `VaultSessionContext(` outside `PasswdSSOAppApp.swift` | Phase 3 Test-F2: each context owns a fresh gate. |
