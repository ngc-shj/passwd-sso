# Plan: ios-locked-state-invariants

Owner of SC7 from `ios-bridge-key-session-binding-plan.md` (user decision 2026-12-05).
Stacked on `fix/ios-bridge-key-session-binding` (uses its `VaultSessionContext`).
Plan v3 (locked) — findings and dispositions are in `ios-locked-state-invariants-review.md`.

## Project context

- Type: `mixed` — native iOS app (Swift 6, `SWIFT_STRICT_CONCURRENCY=complete`), no server change.
- Test infrastructure: `unit tests only` for iOS (XCTest, `xcodebuild test`, CI on macOS runners).
- Verification environment constraints:
  - **V1** — Swift compile and XCTest run only on the macOS host (z1mn-island). This plan is written on the Linux host; Phase 2 runs on z1mn.
  - **V2** — `ASCredentialIdentityStore` and the real shared Keychain group exist only on a device or simulator; unit tests use fakes.
  - **V3** — The idle-timeout race needs the app suspended past the auto-lock interval; only a device run can show it, and not deterministically.

## Objective

While the vault UI is locked, the **host app** must not leave behind:

1. a staged AutoFill upload token (Func-G1), or
2. QuickType credential identities (Sec-Q1).

`lock()` already clears both. The defect is that writers which started before the lock, or which run while locked, write them back afterwards:

- The foreground refresh (`PasswdSSOAppApp`, `.active`) re-mints the upload token and re-registers identities from the locked session, because the session outlives the lock on purpose (C6 of the previous branch).
- The BGTask top-up re-registers identities while locked.
- `VaultViewModel.refreshAfterConfirmedWrite` awaits a sync and then registers; a lock during that await registers after the lock.
- The idle-timeout race: on returning to the foreground after the auto-lock interval, the first `tick()` (≤ 1 s later) locks while the foreground mint or sync is in flight, and the write lands after `lock()`'s clear.

Exception kept on purpose: the AutoFill extension adds the identity of a passkey the user just created, even while the host is locked (SC2).

Threat calibration (security review): the upload token lives 5 min, carries `passwords:write`, and is DPoP-bound to the extension's Secure Enclave key, which is used only after a biometric bridge-key read — a phone holder cannot spend it. Identities are non-secret metadata (host, username, RP id), but they reveal which sites the user has to anyone holding the unlocked phone. Both are defense-in-depth; the fix is sized to that.

## Requirements

- R1. While locked, the host app stages no upload token and registers no identity set, whatever order the lock and an in-flight writer interleave.
- R2. The cache top-up while locked keeps working: the sync runs; only the two writes are refused.
- R3. Unlocked behaviour is unchanged: unlock mints and registers; the foreground refresh and BGTask keep doing so while unlocked; identities are still kept on background (see the `.background` comment in `PasswdSSOAppApp`).
- R4. The gate is tested through the real `AutoLockService` → gate → writer wiring, not only as a pure function (Test-Q2).

## Technical approach

Decide at the write point, against one thread-safe gate object.

- Running the idle-lock decision before the refresh was rejected: it narrows the race at foreground entry but not a manual Lock or a lock during a long sync, so a write-point check is needed anyway, and with it the pre-check adds nothing (SC1).
- The gate is an **object**, not a closure parameter. A closure can be written as `{ true }`, `{ _ in true }`, a captured copy, and so on, and no grep decides them all (T2). An object can only come from one constructor, and that constructor call is a literal a grep decides. Writers take the object, and the only production instance belongs to `VaultSessionContext`.
- The upload-token write is a synchronous Keychain call, so the gate runs it **under its own lock**: `lock()` cannot flip the gate while a save is in progress, and no save starts after the flip. Atomicity is a property of the gate's API, not of each call site (T3).
- The identity write is an async XPC call, so check-then-write cannot be atomic. Instead: check before (skip when locked), write, wait for the write to return, check again; if locked now, `removeAll`. Whatever order the OS applies `lock()`'s own clear and the in-flight replace, a clear is submitted after the replace has returned — ours, or `lock()`'s if the lock came after our re-check.

## Contracts

### C1 — `VaultLockGate`, the single lock-state source for writers

- New `public final class VaultLockGate: @unchecked Sendable` in `Shared` (the identity writer lives there). State: one `Bool` behind an `NSLock`, initially `false` (locked).
  - `func markUnlocked()`, `func markLocked()` — take the lock, set the flag.
  - `func isUnlocked() -> Bool` — take the lock, read.
  - `func performIfUnlocked<T>(_ body: () throws -> T) rethrows -> T?` — take the lock; if unlocked run `body` while still holding it, else return `nil`. Body contract (doc comment on the method): synchronous, short, no gate method calls (`NSLock` is not recursive), no main-actor code. Its one production body is the upload-token Keychain save (F5-func r2).
- `VaultSessionContext` owns the one production instance: `let lockGate = VaultLockGate()` (nonisolated `let`, so the BGTask can read it without hopping to the main actor).
  - `set(...)` calls `lockGate.markUnlocked()` — `set` runs from `onVaultReady`, once per successful unlock (passphrase, Face ID, and the read-only `.useLocalCache` / `.useEmptyCache` paths; not `.failLocked`).
  - `end()` calls `lockGate.markLocked()`.
- `AutoLockService.init` takes a required `lockGate: VaultLockGate`. `lock()` calls `lockGate.markLocked()` **as its first statement**, before the upload-token clear; the elapsed `tick()` reaches it through `lock()`. `signOut` also calls `lockGate.markLocked()` **as its first statement**, before `localVaultMaterial.wipe()` — otherwise a mint in flight could save a token between the wipe and the later `lock()` (F1-sec r2).
- Invariant (type-enforced): `AutoLockService.state` is `public private(set)`, so only `AutoLockService` can move it, and its only `.locked` / `.loggedOut` assignments are in `lock()` and in `signOut` after `lock()` (`grep -n "state = " ios/PasswdSSOApp/Vault/AutoLockService.swift`). The other `appState = .vaultLocked` sites in RootView (lock `onChange`, launch `needsReauth`, unlock `.failLocked`) are never an unlocked → locked transition, and the gate is already `false` on each (T10).
- Construction rule: a `VaultLockGate` is constructed only in `VaultSessionContext.swift` and under `PasswdSSOTests/`. Enforced by a source-scan XCTest (`VaultLockGateSourceScanTests`, same shape as `DemoModeStateTests.testForbiddenPatternsAbsent_inDemoVaultView`) over `ios/PasswdSSOApp`, `ios/Shared` and `ios/PasswdSSOAutofillExtension` for the forbidden patterns below. Against a vacuous green it asserts a floor on the number of files scanned and, as a positive control, that `VaultSessionContext.swift` contains the construction; the `VaultViewModel` exemption matches that one line exactly, not the file (T3-2 r3). It is a surface-form check: it closes the spellings listed, not every conceivable one; the runtime wiring is pinned by the composed tests and red proofs (F2-sec r2, F6-func r2).
- Control class: fail-closed verification gate. Adjudication authority: the gate's flag under its lock. Initial and post-`end()` state is "locked".

### C2 — Upload-token staging is gated at the write

- `AutofillTokenRefresher.init` takes a required `lockGate: VaultLockGate`.
- `refresh()`:
  1. `guard lockGate.isUnlocked()` before minting — no mint request while locked.
  2. After the mint returns, `try lockGate.performIfUnlocked { try uploadTokenStore.save(...) }`. A `nil` result (locked) is logged under a fixed label and returns.
- The unlock-time mint moves into `VaultSessionContext.set(...)`: after `lockGate.markUnlocked()`, `set` starts `Task { await tokenRefresher?.refresh() }` and returns it (`@discardableResult -> Task<Void, Never>?`, so tests can await it). RootView's unlock path no longer calls `refresh()` itself. The "open the gate, then mint" order is then inside one function instead of RootView's call order (T8); it is guaranteed by main-actor serialization — `set` is synchronous on the main actor, so the `Task` cannot start before `set` returns (F-T1 r2). The unlock no longer waits for the mint — it was best-effort already, and the foreground remint runs on the same terms; a concurrent second mint is harmless (the later save wins).
- Member set of upload-token writers — `grep -rn "\.save(token:" ios --include=*.swift | grep -v Tests` → `AutofillTokenRefresher.refresh` only. `UploadTokenStore.saveNonce` (extension) writes the nonce alone; `load`/`loadValid` need token and expiry, so a nonce is not spendable — out of class.
- If `lock()`'s Keychain clear fails (swallowed `try?`, pre-existing), a staged token survives up to its 5-min TTL; not spendable by the phone holder (see threat calibration). No retry added (F3-sec).

### C3 — Identity registration: pre-check plus post-write compensation

- `refreshCredentialIdentities(...)` (Shared) takes a required `lockGate: VaultLockGate`:
  1. `guard lockGate.isUnlocked()` before decrypting.
  2. `await registrar.replace(...)`.
  3. `if !lockGate.isUnlocked() { await registrar.clear() }`.
- Member set of host-app identity writers — `grep -rn "refreshCredentialIdentities(\|registrar.replace\|\.add(passkeys:" ios --include=*.swift | grep -v Tests`:
  - RootView unlock path → `vaultSessionContext.lockGate`.
  - Foreground refresh (`PasswdSSOAppApp`) → `vaultSessionContext.lockGate` (bind `let gate = vaultSessionContext.lockGate` before the closures; do not capture the `App` struct).
  - BGTask: `BackgroundSyncTask.register` and `BackgroundSyncRunner.init` take the gate; App passes `vaultSessionContext.lockGate`. The closure body of `runAsync` moves into a static seam `BackgroundSyncRunner.syncAndRegister(sync: () async throws -> CacheData?, vaultKey:, userId:, cacheKey:, wrappedKeyStore:, lockGate:, registrar:)`; `runAsync` passes `{ try await service.runSync(...).cacheData }`, `AppGroupWrappedKeyStore()` and the production registrar, and `attempt(...)` wraps it. Tests pass a stub sync closure and the ordered fake (F1-func r2). The gate is the live object, never a snapshot, and `BackgroundSyncContext` does not carry it (F1-sec, F2-func).
  - `VaultViewModel.refreshAfterConfirmedWrite` → stored `var lockGate: VaultLockGate?` (default `nil`) plus stored `registrar: CredentialIdentityRegistrar` and `wrappedKeyStore: WrappedKeyStore` (defaults: the production types; tests inject fakes — F-T2 r2); `nil` skips registration (fail-closed; demo mode and `makeEphemeral` stay `nil`, so they never register). `VaultListView` gains a required `lockGate: VaultLockGate` init parameter and assigns it in `.onAppear { viewModel.lockGate = lockGate }` — idempotent (one gate object for the app's lifetime), and `nil` until then fails closed. The stored properties live in the `VaultViewModel` class body (not the extension) and are `@ObservationIgnored`. RootView passes `vaultSessionContext.lockGate` (F1-func, F3-func r2).
  - The extension's `add(passkeys:)` after a passkey registration: out of class, SC2.
- Control class: fail-closed verification gate (pre-check) plus compensation (post-check).
- Residual: identities registered by an in-flight replace that straddles a lock stay until the compensating `removeAll` lands. If the process is suspended between the replace returning and the compensation, they stay while it is suspended and the resumed task's compensation removes them; if it is terminated first, the launch clear in `PasswdSSOAppApp.task` does. The launch clear is the backstop (F2-sec; wording corrected in Phase 3 round 1, Func-F1).

### C4 — Tests

Fakes: an ordered identity-store fake in `PasswdSSOTests/Helpers/` (`ops: [Op]` with `.replace`, `.removeAll`, `.add`), shared by the tests below; the existing file-private `FakeIdentityStore` keeps its counters for the old tests (T4). Lock flips in "mid-flight" tests are driven **by the event**, not by call count: inside `MockURLProtocol.requestHandler` for the mint, inside the fake store's `replace` for identities (T3). They call `gate.markLocked()` directly — both run off the main actor, where `AutoLockService.lock()` cannot be called synchronously; the real `lock()` path is covered by the composed "after `autoLock.lock()`" case (F-T6 r2).

- `VaultLockGateTests`: initial `false`; `markUnlocked`/`markLocked` flip; `performIfUnlocked` runs the body only when unlocked and returns `nil` otherwise; a throwing body releases the lock (a following `markLocked()` returns); a `markLocked()` from another thread does not return while a body holds the lock (body waits on a semaphore the test releases; every wait is bounded; one-sided check — a slow scheduler can only false-pass). The body must not call gate methods: `NSLock` is not recursive (F-T4 r2).
- `VaultSessionContextTests`: `set` opens the gate; `end` closes it; lock → `set` again reopens it; awaiting the `Task` `set` returns leaves a staged token (refresher against `MockURLProtocol`), and so does a second `set` after `markLocked` (T8).
- `AutoLockServiceTests` (each case first calls `markUnlocked()` and asserts `isUnlocked()`, so closing is observable — F-T3 r2): `lock()`, elapsed `tick()` with `.lock` and with `.logout`, and `signOut` each close the gate; in `signOut` the gate is already closed when the wipe runs (the fixture's `removeFile` seam records `gate.isUnlocked()`); `startTimer`, `recordActivity`, and a `tick()` before the interval leave it open (T9).
- `AutofillTokenRefresherTests`:
  - gate locked → no request reaches `MockURLProtocol`, nothing staged;
  - gate unlocked, request handler locks it → request sent, nothing staged;
  - gate unlocked throughout → staged (existing).
- `CredentialIdentityRegistrarTests` (ordered fake):
  - gate locked → ops `[]`;
  - fake `replace` locks the gate → ops `[replace, removeAll]`;
  - unlocked throughout → ops `[replace]`.
- Composed foreground test (T1, Test-Q2): real `VaultSessionContext`, real `AutoLockService(lockGate: context.lockGate)`, real `AutofillTokenRefresher(lockGate: context.lockGate)` against `MockURLProtocol`, ordered fake store; drive `ForegroundRefresh.run(passkeyRequirement: <per-test store over a clean suite>, drain: {}, remint: refresher.refresh, sync: { stub sync; refreshCredentialIdentities(..., lockGate: context.lockGate, registrar: fake) })` — a default `PasskeyRequirementStore()` reads the shared App Group, and a stale refusal there would skip the remint (F1-func r3):
  - after `autoLock.lock()`: sync stub called (R2), no mint request, nothing staged, ops `[]`;
  - unlocked: token staged, ops `[replace]`;
  - lock lands in the mint handler: nothing staged; ops `[]`.
- `BackgroundSyncRunner.syncAndRegister` (T5): locked → sync stub called, ops `[]`; unlocked → ops `[replace]`; closed by `autoLock.lock()` on the same context's gate.
- `VaultViewModel.refreshAfterConfirmedWrite` (T6): with `VaultViewModelTests.makeClientAndSyncService()` and the injected ordered fake registrar; the fixture must return non-nil `report.cacheData` (else the method returns early and `ops == []` passes for the wrong reason), with "list reloaded" as the positive control — `lockGate == nil` → list reloaded, ops `[]`; gate locked → list reloaded, ops `[]`; gate unlocked → ops `[replace]`.
- Red proofs, on a scratch copy only (T7):
  1. remove the `performIfUnlocked` wrapper in `refresh()` (save unconditionally after the mint);
  2. remove the pre-mint `isUnlocked()` guard;
  3. remove the post-write compensation in `refreshCredentialIdentities`;
  4. remove the pre-check in `refreshCredentialIdentities`;
  5. remove `lockGate.markLocked()` from `lock()`;
  6. make `syncAndRegister` skip passing the gate (pass a fresh unlocked gate);
  7. make `VaultSessionContext.set` not call `markUnlocked()`;
  8. in `set`, do not start the mint (the staged-token test goes red);
  9. in `signOut`, move `markLocked()` after `wipe()`;
  10. in `performIfUnlocked`, read the flag under the lock, unlock, then run `body` (the semaphore test goes red);
  11. add `VaultLockGate()` to an unexempted app file (the source scan goes red).
  Each must turn at least one test red.

### Call-site migrations (F5-func, T9)

Required parameters break these existing sites; tests use a gate built in the test (`VaultLockGate()` is allowed under `PasswdSSOTests/`):

- `AutoLockService(`: RootView unlock path; `AutoLockServiceTests` (each constructor); `PasskeyRequirementTests`.
- `AutofillTokenRefresher(`: RootView unlock path; `AutofillTokenRefresherTests`; `VaultSessionContextTests`.
- `VaultSessionContext.set(` with a refresher now starts a mint `Task`: `VaultSessionContextTests.setSession` passes `tokenRefresher: nil` except in the staging tests and `testSetThenSnapshot_returnsTheSetValues` (it asserts a non-nil refresher); those become `async`, install a handler, and await the returned `Task` before the test ends (T3-1 r3) — a stray task would hit the shared static `MockURLProtocol.requestHandler` of a later test (F2-func r2).
- `refreshCredentialIdentities(`: RootView, `PasswdSSOAppApp`, `VaultViewModel`, `BackgroundSyncTask`; `CredentialIdentityRegistrarTests`.
- `BackgroundSyncTask.register(` / `BackgroundSyncRunner(`: `PasswdSSOAppApp.init`.
- `VaultListView(`: RootView.

Phase 2 re-derives this list with `grep -rn "<Type>(" ios --include=*.swift` per type; the compiler is the final check.

### Forbidden patterns

Checked by `VaultLockGateSourceScanTests` (C1) and by the Phase 2-4 / Phase 3 grep:

- pattern: `VaultLockGate\s*(\.init)?\(|:\s*VaultLockGate\s*=\s*\.init` outside `ios/PasswdSSOApp/Vault/VaultSessionContext.swift`, the gate's own declaration file and `ios/PasswdSSOTests/` — reason: a second production gate is a gate nothing closes.
- pattern: `\.markUnlocked\(` outside `VaultSessionContext.swift` and `PasswdSSOTests/` — reason: only a completed unlock may open the gate.
- pattern: `:\s*VaultLockGate\??\s*=` outside the `VaultViewModel` stored-property line — reason: a default argument reopens the class (or, for an optional, silently skips registration at a call site that should register). The `VaultViewModel` stored `VaultLockGate?` property is the one allowed `= nil`.

### Acceptance criteria

- AC1: C4's tests pass; each red proof fails at least one of them.
- AC2: The full `xcodebuild test` suite passes on z1mn under Swift 6 strict concurrency.
- AC3: Manual tests below pass on a device; they are recorded, not gating CI.
- AC4: `docs/architecture/ios-app.md` — the Lock row and the QuickType section say that while locked the host app refuses the re-mint and identity registration, that the cache top-up continues, and that the extension's add-after-passkey-registration is the one exception.

## Testing strategy

Unit tests per C4 carry the weight. Manual tests run on a device (all blocked-deferred to the z1mn/device session per V2/V3; owner: the Phase 2 session, before the PR):

- **M1** — Unlock, Lock manually, background, foreground: no QuickType suggestion in Safari; starting a passkey registration on a site falls through to iCloud Keychain (no upload token).
- **M2** — Auto-lock 1 min, unlock, background 2 min, foreground: the vault locks; afterwards no suggestions. Smoke test only — a pass does not show the race is closed (V3); the unit tests do.
- **M3** — Unlocked: suggestions appear after the foreground refresh; creating a passkey from Safari a few seconds after unlock still uploads (the unlock mint is no longer awaited; it may overlap the first foreground remint, and the later save wins — F4-func r2).
- **M4** — Locked: trigger the BGTask from the debugger (`_simulateLaunchForTaskWithIdentifier`); the extension shows the new entry after Face ID, and no suggestion appears.
- **M5** — Create an entry and tap Lock while the post-save sync is running: no suggestion afterwards.
- **M6** — Unlocked, create or edit an entry: its suggestion appears without a background/foreground cycle (detects a dropped `VaultListView` `.onAppear` gate assignment, which fails closed silently — T3-3 r3).

## Considerations & constraints

- The gate is not session-scoped. A writer that started under one session and is still in flight after lock → sign-out → sign-in → unlock of another account would pass the gate. That needs a full OAuth sign-in plus unlock inside one mint or sync; and the previous branch's sign-in wipe and `end()` already drop that session's material. Accepted; no generation counter (F3-func, F5-sec).
- A stale `AutoLockService` from an earlier unlock calling `lock()` would close the gate during a newer session — fail-closed, and unreachable today (its timer is stopped and its view unmounted).
- The production wiring closures (`PasswdSSOAppApp` foreground, RootView unlock, `runAsync` → `syncAndRegister`) are checked by the compiler (required parameters) and the construction convention, not by a test; the composed tests build equivalent closures (F-T5 r2, accepted).
- `performIfUnlocked` holds an `NSLock` across one Keychain write; `lock()` on the main thread may wait for it (milliseconds).

### Scope contract

- **SC1** — Running the idle-lock decision before the foreground refresh: not adopted (see Technical approach).
- **SC2** — The AutoFill extension's `add(passkeys:)` while the host is locked: not changed. It runs inside a user-present, Face ID-unlocked extension ceremony and adds only the passkey the user just created; the extension cannot see the host's lock state without a new shared flag; the next host unlock, sign-out or launch replaces or clears the set. Documented per AC4.
- **SC3** — Ending the in-memory session on lock: not adopted (previous branch SC6, user decision).

## User operation scenarios

1. Daily use, default lock: lock the phone with the vault unlocked; later return → the vault locks on the first tick; suggestions disappear and stay away until Face ID unlock.
2. Manual Lock, then open Safari: no suggestions; the AutoFill key icon still offers passwd-sso, which asks for Face ID.
3. Locked overnight: the BGTask keeps the AutoFill cache fresh; suggestions return only after the next unlock.
4. Unlocked, create an entry: suggestions include it right away (unchanged).
5. Locked, create a passkey on a site via the extension: that one passkey is offered by the system sheet afterwards (SC2).

## Go/No-Go Gate

| ID  | Subject                                                          | Status  |
|-----|------------------------------------------------------------------|---------|
| C1  | `VaultLockGate` owned by `VaultSessionContext`, closed by `lock()` | locked  |
| C2  | Upload-token save under the gate's lock; no mint while locked; unlock mint inside `set` | locked  |
| C3  | Identity pre-check + post-write compensation at all four writers  | locked  |
| C4  | Tests incl. composed foreground/BGTask/VaultViewModel + 11 red proofs | locked  |

## Implementation Checklist

Re-derived in Phase 2 (step 2-1) with the greps C2/C3 and the call-site section name.

### Member sets

- Upload-token writers (`grep -rn '\.save(token:' ios --include='*.swift' | grep -v Tests`): `ios/PasswdSSOApp/Auth/AutofillTokenRefresher.swift` `refresh()` only — matches C2.
- Identity writers (`grep -rn 'refreshCredentialIdentities(\|registrar.replace\|\.add(passkeys:' ios --include='*.swift' | grep -v Tests`):
  - `ios/PasswdSSOApp/Views/RootView.swift` unlock path (`handleVaultUnlocked`)
  - `ios/PasswdSSOApp/PasswdSSOAppApp.swift` `.active` foreground refresh
  - `ios/PasswdSSOApp/Background/BackgroundSyncTask.swift` `runAsync`
  - `ios/PasswdSSOApp/Views/Vault/VaultViewModel.swift` `refreshAfterConfirmedWrite`
  - `ios/Shared/AutoFill/CredentialIdentityRegistrar.swift` — the definition itself (`registrar.replace` inside `refreshCredentialIdentities`; `store.add` inside `CredentialIdentityRegistrar.add`)
  - `ios/PasswdSSOAutofillExtension/CredentialProviderViewController.swift` `add(passkeys:)` — out of class (SC2)
  - Matches C3.

### Production files to modify

- `ios/Shared/Lock/VaultLockGate.swift` (new) — C1 gate.
- `ios/PasswdSSOApp/Vault/VaultSessionContext.swift` — owns `lockGate`; `set` opens it and returns the mint `Task`; `end` closes it.
- `ios/PasswdSSOApp/Vault/AutoLockService.swift` — required `lockGate:`; `markLocked()` first in `lock()` and `signOut`.
- `ios/PasswdSSOApp/Auth/AutofillTokenRefresher.swift` — required `lockGate:`; pre-mint guard; save inside `performIfUnlocked`.
- `ios/Shared/AutoFill/CredentialIdentityRegistrar.swift` — `refreshCredentialIdentities` takes required `lockGate:`; pre-check, replace, post-check `clear()`.
- `ios/PasswdSSOApp/Background/BackgroundSyncTask.swift` — `register` / `BackgroundSyncRunner.init` take the gate; `syncAndRegister` static seam.
- `ios/PasswdSSOApp/PasswdSSOAppApp.swift` — pass `vaultSessionContext.lockGate` to `register` and to the foreground refresh.
- `ios/PasswdSSOApp/Views/RootView.swift` — `AutoLockService(lockGate:)`, `AutofillTokenRefresher(lockGate:)`, drop the direct `refresh()` (the mint moves into `set`), `refreshCredentialIdentities(lockGate:)`, `VaultListView(lockGate:)`.
- `ios/PasswdSSOApp/Views/Vault/VaultViewModel.swift` — `@ObservationIgnored` stored `lockGate` / `registrar` / `wrappedKeyStore`; gate in `refreshAfterConfirmedWrite`.
- `ios/PasswdSSOApp/Views/Vault/VaultListView.swift` — required `lockGate`, assigned in `.onAppear`.
- `docs/architecture/ios-app.md` — AC4.

### Call sites (`grep -rn '<Type>(' ios --include='*.swift'`)

- `AutoLockService(`: RootView.swift:496; AutoLockServiceTests.swift (7 constructors: makeService + 6 direct); PasskeyRequirementTests.swift:417.
- `AutofillTokenRefresher(`: RootView.swift:557; AutofillTokenRefresherTests.swift:44; VaultSessionContextTests.swift:37.
- `VaultSessionContext.set(`: PasswdSSOAppApp.swift:47 (`onVaultReady`); VaultSessionContextTests.swift `setSession`.
- `refreshCredentialIdentities(`: RootView.swift:565, PasswdSSOAppApp.swift:101, VaultViewModel.swift:357, BackgroundSyncTask.swift:159; CredentialIdentityRegistrarTests.swift:338/557/588.
- `BackgroundSyncTask.register(`: PasswdSSOAppApp.swift:34. `BackgroundSyncRunner(`: BackgroundSyncTask.swift:23 (inside `register`, not in the App).
- `VaultListView(`: RootView.swift:127.

### Shared utilities reused

- Tests: `MockURLProtocol` / `makeSession` / `httpResponse` (MobileAPIClientTests), `FakeSigner`, `FakeKeychain`, `MockKeychain`, `TempDirWrappedKeyStore`, `MockWrappedKeyStore`, `FakeTeamDirectoryStore`, `HookCallCounter`, `VaultMaterialFixture` (`makeMaterial(removeFile:)`), `makeIsolatedPasskeyDefaults`, `VaultViewModelTests.makeClientAndSyncService`, `makeCacheData`.
- Production: `CredentialIdentityRegistrar.clear()` for the compensation; `BackgroundSyncRunner.attempt` unchanged around the new seam.

### Patterns followed

- `NSLock` + `@unchecked Sendable` (as `BackgroundSyncContext`, `LockStateReducer`).
- Source scan in the shape of `DemoModeStateTests` / `SignInCoordinatorSourceScanTests`: `#filePath`, non-swallowing `try`, file-count floor, positive control.
- Event-driven lock flips (mint request handler, fake `replace`), bounded waits only.
