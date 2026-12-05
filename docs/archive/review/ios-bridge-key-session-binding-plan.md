# Plan: ios-bridge-key-session-binding

## Project context

- **Type:** `mixed`. This changes the iOS host app and the AutoFill extension. The server does not change.
- **Test infrastructure:** `unit + integration` on the server, and `unit tests` (XCTest) for iOS. CI is `+CI/CD`: the `ios-ci` job runs `xcodebuild test` on `macos-latest` for `ios/**`.
- **Verification environment constraints:**
  - **E1:** The Linux dev host has no Swift toolchain. iOS builds and XCTest runs happen on the ssh host `z1mn-island` (rsync `ios/` + `extension/test/fixtures/` into a scratch dir), or in CI `ios-ci`.
  - **E2:** XCTest cannot exercise the real `.biometryCurrentSet` Keychain ACL or `ASWebAuthenticationSession`. The fakes go through `KeychainAccessor`, which ignores the ACL. Biometric unlock after a real re-sign-in can only be checked on a physical device, against the self-hosted server.
  - **E3:** Testing an account switch needs two accounts on one server. The dev deployment has them.

## Objective

On-device vault-unlock material produced under one sign-in must never coexist with the tokens of a later sign-in. That material is both persisted (bridge key, wrapped keys, cache, rollback flag, upload token) and held in memory (the app shell's vault context). There are two defects with the same root cause.

1. **Unbounded lifetime.**
   - `BridgeKeyStore` / `WrappedVaultKey` have no expiry. `issuedAt` is written but never checked by `unlockWithBiometrics`.
   - Only `AutoLockService.signOut` deletes this material. A re-sign-in after token-family death, admin revocation, or a passphrase change / key rotation / admin reset elsewhere (all go through `invalidateUserSessions`) reaches the vault with Face ID alone. The user observed this on 2026-12-05.
   - No other client persists the vault key across sessions: the web keeps it in memory, the extension in `chrome.storage.session`.
2. **Account switch.**
   - "Sign in again" and launch `.needsSignIn` reach the ephemeral sign-in sheet without `signOut`, so account X's persisted material ends up next to account Y's tokens.
   - The app shell's in-memory vault context (key, cache key, sync service, token refresher in `@State`, plus `BackgroundSyncContext`) is never cleared (S1/F1). The next `ForegroundRefresh` therefore runs X's context with Y's tokens.
   - Presence verification (`AUTH_HASH_MISMATCH`) is detached and does not stop this (S6).
   - Expected harm, derived from the code: Y's entries fail to decrypt, and new entries are encrypted under X's key and uploaded into Y's account. Manual test M0 on the base build confirms or refutes this.

## Requirements

- **R1.** A successful interactive sign-in invalidates all material from before it, both persisted and in-memory. The first vault unlock after any sign-in therefore needs the passphrase.
- **R2.** A sign-in that fails *before the token exchange succeeds* keeps the persisted material. This covers cancel, web-auth failure, state mismatch, `passkeyRequired`, and exchange failure. Relaunching the app restores offline Face ID unlock of the bounded cache, because the sign-in screen has no back control (F5). Once the exchange has succeeded, a failed wipe may have destroyed material on purpose; that is fail-closed (F6).
- **R3.** Ordering: end the in-memory context, then wipe the persisted material, then save the new tokens. A crash between any two steps never leaves old material next to new tokens.
- **R4.** Fail closed: a wipe failure fails the sign-in with `AuthError.storeFailed`, and the previous tokens stay unchanged.
- **R5.** **Lock is unchanged.** On lock, the bridge key is kept and the in-memory context stays alive, so the locked-state cache top-up (ForegroundRefresh and the BGTask) keeps AutoFill fresh. Biometric re-unlock still works within a live session.
  - This was a user decision on 2026-12-05 (option A).
  - Keeping the context in memory during lock is within one session, so it is not this defect class.
  - The architecture doc currently says lock drops the in-memory key. That statement is wrong and is corrected (S7, Func-N1).
- **R6.** No server change and no change to the encryption format.

## Technical approach

Two shared primitives, both called from one place per event:
- `LocalVaultMaterial.wipe()` for persisted material (C1).
- `VaultSessionContext.end()` for in-memory material (C6).

The events are sign-in (C2), sign-out (C3), and a server URL change (C8).

**Invariant:** material produced before a sign-in never coexists with that sign-in's tokens.

**Declared residuals:**
- **(a) Material survives until the next successful sign-in, not until session death.**
  - On a device that never signs in again, the wrapped key stays Face ID-recoverable.
  - The data it can open is bounded by cache freshness: rejected when issued more than 1 h ago *and* last refreshed more than 24 h ago (`EntryCacheFile.swift`). After that, biometric unlock fails closed at sync.
- **(b) Tasks that captured the old context before C6 ran keep their local copies** (the `.active` Task, a running BGTask, the AutoFill extension's cache writer).
  - Every request such a task makes reads the shared `HostTokenStore` and signs with the same device DPoP key. So once `completeSignIn` has saved Y's tokens, the task **authenticates as Y for the rest of its run**. A refresh it triggers presents Y's own refresh token, so C7's compare-and-set succeeds. C7 only stops a pair rotated in a *different* session from being persisted (Sec-P1, Func-F2, Sec-Q3). The task's own lifetime is what bounds this.
  - The possible effects:
    - remint stages Y's upload token;
    - drain posts a flag HMAC'd under X into Y's account (a spurious tamper report);
    - sync fetches Y's ciphertext and writes it into a cache encrypted under X, which Y's later bridge key cannot read;
    - X's counter is carried into Y's metadata.
  - None of these discloses anything. No stale task uploads entries, and Y's entries stay encrypted under Y's key throughout. The effects are integrity or availability only: a forced resync and a spurious rollback report.
  - This needs the **whole task** (sequential team fetches, remint, drain) to still be running when the OAuth ceremony completes. These tasks take seconds; the ceremony takes an interactive passkey or IdP round-trip.
  - Not hardened. The review log has the quantified acceptance (SC5).
- **(c) A rollback flag that has not been reported is deleted by the wipe** (Func-N7). It can only be verified under the old vault key, which is gone.

**Alternatives rejected:**
- An `issuedAt` max-age check plus a token-user vs. material-user comparison. That is two predicates, and the server would need to return `user_id`.
- Wiping on token death. The client has no reliable event for it.

### Member set (R42)

Each member is listed with the contract that covers it.

- **New-session token writers** (`rtk proxy grep -rn "saveTokens(" ios | grep -v /PasswdSSOTests/`):
  - `AuthCoordinator`: covered by C2.
  - `MobileAPIClient.persist` (refresh rotation): uses compare-and-set, C7.
- **In-memory context:** the six `PasswdSSOAppApp` `@State` holders and `BackgroundSyncContext`. These move into `VaultSessionContext` (C6).
- **Persisted material (C1)** — every step is fail-closed (Test-N6):
  - bridge key (v2 key, v2 meta, legacy item)
  - wrapped vault key, team keys, ECDH key, authHash (`clearAll`)
  - team directory
  - AutoFill upload token
  - entry cache file
  - rollback-flag file
- **Favicon cache:** not key material. It is cleared on the MainActor by `VaultSessionContext.end()` and by `signOut` (Func-N8).
- **Identity switch without sign-in:** a server URL change (C8).
- **Paths into sign-in:** `.setup`, `.serverIdentityChanged`, `.needsSignIn`, "Sign in again", `.loggedOut(.idleTimeout)`. All of them go through `startSignIn`. Only `AuthCoordinator` calls `exchangeBridgeCode`. The extension has no sign-in path and does not read `HostTokenStore`.

## Contracts

### C1 — `LocalVaultMaterial.wipe` (persisted material)

- **Signature** (app target, `Sendable`):
  ```
  struct LocalVaultMaterial {
    init(bridgeKeyStore: BridgeKeyStore,
         wrappedKeyStore: any WrappedKeyStore,
         teamDirectoryStore: any TeamDirectoryStoring,
         uploadTokenStore: UploadTokenStore,
         cacheFileURL: @escaping @Sendable () throws -> URL,
         removeFile: @escaping @Sendable (URL) throws -> Void)
    static func production() -> LocalVaultMaterial
    func wipe() throws
  }
  ```
  - The init has no default arguments.
  - The rollback-flag file is `cacheFileURL().deletingLastPathComponent()` plus `AppGroupRollbackFlagWriter.fileName`.
    - That name becomes a public static constant on the concrete writer (`RollbackFlagWriter` is a protocol; Func-F4).
    - The writer, `RollbackFlagDrain`, and the wiper all use it (Test-N7).
  - `removeFile` is the per-path seam for the cache and flag steps (Test-P1).
    - `production()` passes the named internal function `LocalVaultMaterial.removeIfPresent(_:)`: a missing file is success, any other error is thrown.
    - AC1's default fixture passes that same function. It is wrapped only in the cells that inject a failure for a single path (Test-Q1).
  - `production()` resolves `AppGroupContainer.cacheFileURL()` and has no `/dev/null` fallback. If the container cannot be resolved, `wipe()` throws.
- **Order:**
  1. bridge key: key, then meta, then legacy
  2. `wrappedKeyStore.clearAll()`
  3. team directory
  4. upload token
  5. cache file
  6. rollback-flag file

  Every step is attempted. The first error is rethrown at the end. Missing items count as success.
- **`AppGroupWrappedKeyStore.clearAll`** also attempts every file before it rethrows. It gains an internal `init(baseDirectory:)` so tests can exercise the production type (T5).
- **Control class:** a lifecycle invalidation hook. Its coverage is the member set above. Only "wipe error ⇒ no token write" is fail-closed (C2, C8). The adjudication authority is the Keychain / FileManager status. This is app-enforced.
- **Invariant:** after `wipe()` returns, `BridgeKeyStore.readDirect()` throws `notFound`.

### C2 — `completeSignIn`: end context → exchange → wipe → save

- `AuthCoordinator` gains three injected collaborators:
  - `localVaultMaterial: LocalVaultMaterial` (default `.production()`)
  - `passkeyRequirement: PasskeyRequirementStore` (default real; Func-N4)
  - `onSessionStarting: @escaping @Sendable @MainActor () async -> Void` — **no default** (Func-F1). Tests pass a closure explicitly.
- RootView builds every sign-in coordinator through one factory, `makeSignInCoordinator(config:)`, which passes `.production()` and `vaultSessionContext.end`. That replaces the five direct `AuthCoordinator(serverConfig:` constructions at `RootView.swift` :90, :108, :155, :181, :229 (Func-F1).
- **`SessionRestorer.live`** (`SessionRestorer.swift:114`) builds a coordinator only to load the persisted signer, and never calls `startSignIn`.
  - It passes an explicit `onSessionStarting: {}`, with a comment that states this. That makes it a recorded exception (Sec-Q2, Func-G2).
  - It also passes `.production()` material, which is unused because that coordinator never signs in.
- **Production construction sites** (`rtk proxy grep -rn "AuthCoordinator(" ios/PasswdSSOApp`): `makeSignInCoordinator` and `SessionRestorer.live`.
- `startSignIn` awaits `onSessionStarting()` as its **first statement**, before the trust probe.
- The post-callback tail is `func completeSignIn(callbackURL: URL, expectedState: String, exchange: @Sendable (String) async throws -> TokenExchangeResponse) async throws -> TokenPair`. It:
  1. parses the callback;
  2. awaits `exchange`;
  3. calls `localVaultMaterial.wipe()`. A failure becomes `AuthError.storeFailed` and no token is written;
  4. calls `tokenStore.saveTokens`.
- RootView passes `vaultSessionContext.end` as `onSessionStarting`.
- **Trade-off (Sec-P3, Func-F3):** every screen that leads to sign-in has the vault locked. But under R5 the locked context feeds the AutoFill top-up. A sign-in that is cancelled, offline, or fails the trust check therefore stops the top-up and clears favicons until the next unlock. This is accepted; it is the safe direction, and manual test (d) covers it.
- **Consumer walkthrough:**
  - `SignInView` reads `TokenPair` (shape unchanged).
  - `RootView.makeSignInView.onSignedIn` clears `biometricErrorText` (F3) and moves to `.signedIn`.
  - `vaultLockedScreen` then sees `biometricUnlockAvailable() == false` and shows the passphrase form only.
  - AutoFill, `HostSyncService`, the BGTask, and `ForegroundRefresh` find no bridge key or context. They fall back to their existing "locked" / no-op paths until `onVaultReady`.

### C3 — `signOut` reuses C1 and C6

- `AutoLockService.init` keeps its existing parameters and gains one defaulted parameter and one required parameter (Test-Q3):
  - `localVaultMaterial: LocalVaultMaterial? = nil`. When nil, the material is built from the given stores and `{ cacheURL }`. RootView passes `.production()` (Func-N3/Test-N3/T10).
  - `onVaultContextEnded: @escaping @MainActor () -> Void`, with **no default** (Func-F1). The existing test fixtures pass `{}`, which is a fixture-only change. RootView's single construction site (`handleVaultUnlocked`) passes `vaultSessionContext.end`.
- **`signOut` steps, in order:**
  1. `try? localVaultMaterial.wipe()`
  2. `onVaultContextEnded()`
  3. `lock()`
  4. `tokenStore.deleteAll()`
  5. `faviconCacheClearing()`
  6. `passkeyRequirement.clear()`
  7. state transition

  Sign-out stays best-effort, because it must always reach `.loggedOut`.
- `lock()` does **not** call `onVaultContextEnded` (R5).
- The existing tests keep their assertions. Their fixtures inject fake team-directory and upload-token stores (T4). The cache assertion in `testSignOutDeletesEverything` still targets the injected `cacheURL`.

### C4 — First unlock after sign-in is passphrase-only

After `completeSignIn`:
- `biometricUnlockAvailable()` is false.
- `unlockWithBiometrics` throws `.biometricUnavailable`.
- The next passphrase unlock re-creates the material.

### C5 — Regression proof

- A test drives `completeSignIn` from a seeded X state (bridge key, wrapped key with `userId = "user-X"`, old tokens) and asserts C4.
- Red proof on a scratch copy: delete the single `wipe()` call. The test must then fail with `user-X` recovered.
- Hypothesis 2 is decided by M0.

### C6 — `VaultSessionContext` (in-memory material)

- **Type:** `@MainActor final class VaultSessionContext`. It holds what the six `@State` holders hold today.
- **Init:** `init(backgroundSyncContext: BackgroundSyncContext, faviconCacheClearing: @escaping @MainActor () -> Void)`. The favicon clear is injected (Test-P2).
- **Methods:**
  - `set(...)`: called from `onVaultReady`. It also updates `BackgroundSyncContext`.
  - `snapshot() -> Snapshot?`: the `.active` handler reads this instead of the `@State` holders. Its behaviour is otherwise unchanged.
  - `end()`: nils everything, calls `backgroundSyncContext.clear()`, and calls `faviconCacheClearing()`.
- **Locked-state behaviour is unchanged on this branch (SC7):** the remint and the QuickType re-registration while locked stay as they are.
- `BackgroundSyncContext` gains `clear()`.
- **Called on:** sign-out (through C3's hook), sign-in start (C2), and a server change (C8). **Not** on lock (R5).
- **BGTask nil context (Func-N2, Test-P2):** the nil-context decision moves into the testable static `attempt`/`Attempt` pattern in `BackgroundSyncTask.swift`. A nil context returns `Attempt(success: false, reschedule: false)`, and the runner honours that flag. `onVaultReady` already schedules.

### C7 — Compare-and-set on refresh-rotation persist

- `HostTokenStore.saveTokens(access:refresh:expiresAt:replacingRefresh:) -> Bool` compares and writes under a **static** process-wide lock. The unconditional `saveTokens` takes the same lock. Writes keep the existing refresh → expiry → access order.
- `MobileAPIClient` loads the refresh token it presents, keeps that value, and passes it to `persist`.
- **Lost swap** (the stored refresh token is changed or nil): nothing is written and `MobileAPIError.authenticationRequired` is thrown. Callers joined to the same in-flight refresh receive the same error; the coordinator caches and replays only successes, so the failure is never replayed (Func-N6, Sec-N2).
  - Within one family a lost swap cannot happen, because the process-wide single-flight already serializes refreshes.
  - A lost swap therefore means a sign-out or a new sign-in replaced the session, and the stale caller must not adopt it.

### C8 — A server URL change ends the context and wipes, fail-closed

- `ServerURLSetupViewModel` gains:
  - an injected `localVaultMaterial` (default `.production()`; tests inject fakes, Test-N2)
  - an injected `onVaultContextEnded`
- `persist` becomes `@MainActor`.
- `ServerURLSetupView`'s init takes the hook with **no default** (Func-F1). RootView's two construction sites pass `vaultSessionContext.end`.
- **"Differs" includes an unreadable previous config** (`nil != url`), which matches today's token discard. Keychain material can outlive lost defaults (Test-P3).
- When the URL differs, in order:
  1. `onVaultContextEnded()`
  2. `localVaultMaterial.wipe()`
  3. `discardPreviousServerTokens()`
  4. `saveServerConfig`

  A failure in step 2 or step 3 aborts `persist`, which keeps the old config.

### Forbidden patterns

- pattern: `try? localVaultMaterial.wipe()` / `try? self.localVaultMaterial.wipe()` in `AuthCoordinator.swift` or `ServerURLSetupView.swift` — reason: R4.
- pattern: `bridgeKeyStore.delete()` outside `LocalVaultMaterial.swift`, `PasswdSSOTests/`, `Debug/` — reason: a single wipe primitive.
- pattern: `/dev/null` in `LocalVaultMaterial.swift` — reason: T7.
- pattern: `"rollback-flag.json"` literal outside `RollbackFlagWriter.swift` — reason: one constant for writer, drain and wiper.
- pattern: `AuthCoordinator(` or `AuthCoordinator.init(` anywhere under `ios/PasswdSSOApp/` except `makeSignInCoordinator` in `RootView.swift` and `SessionRestorer.live` — reason: Func-F1/G2, Sec-Q2/R2. Only one place passes the sign-in hook and material. This uses the same spelling as the member-set enumeration.
- Ordering is checked by reading the code and by the acceptance criteria, not by grep.

### Acceptance criteria

- **AC1 (C1)** — op-logging `KeychainAccessor` fake with per-service delete failures, the production `AppGroupWrappedKeyStore(baseDirectory:)`, and a temp vault directory. The rollback flag is seeded with the real `AppGroupRollbackFlagWriter`.
  - Every item is gone, asserted per item.
  - The delete order matches C1.
  - For a failure injected at each step, one step at a time: every **other** step's item is gone, and the first error is rethrown. Keychain steps fail through the fake, the wrapped-file step through an undeletable file in `clearAll`, and the cache and flag steps through the injected `removeFile` failing for that one path (Test-P1).
  - Red proof: an early return after the cache step must fail this assertion.
  - An unresolvable cache URL throws.
  - `removeIfPresent`, tested directly: a missing path returns without throwing; an existing file is removed (Test-Q1).
  - The all-empty state succeeds.
  - `clearAll` with one undeletable file still removes the other files, then rethrows.
- **AC2 (C2)** — `completeSignIn` with an injected `exchange`:
  - (a) the wipe runs before the save;
  - (b) with old tokens seeded and the failure injected at the **last** step (the rollback flag): `storeFailed`, and `loadAccess()` still returns the old token. This proves the whole wipe precedes the save (Test-N5);
  - (c) on a fresh install the sign-in succeeds and the new token is stored;
  - (d) `onSessionStarting` ran before `completeSignIn`. Asserted through the trust-failure path, where the closure ran and the material remains.
- **AC3 (R2)** — stateMismatch, passkeyRequired (with the injected requirement store), and exchange failure: each surfaces its error and the material remains.
- **AC4 (C4/C5)** — as specified in C4 and C5, including the red proof.
- **AC5 (C3)**
  - The existing sign-out tests pass, with fixture changes only.
  - A failing wipe still reaches `.loggedOut` and deletes the tokens.
  - `onVaultContextEnded` fires on `signOut` and on idle-timeout logout, and **not** on `lock()` or on an idle lock.
  - Red proof: remove the hook call.
- **AC6 (C6)**
  - After `end()`:
    - `snapshot()` is nil;
    - every `BackgroundSyncContext` accessor is nil;
    - the injected favicon spy ran.
  - `set` followed by `snapshot` returns the values that were set.
  - `attempt` with a nil context returns `reschedule == false`; a sync failure keeps today's value.
- **AC7 (C7)**
  - At the store: a matching swap writes; a changed or nil stored refresh token writes nothing and returns false.
  - Two `HostTokenStore` instances over one fake.
  - At the client, with a URLProtocol stub whose refresh handler rewrites the store (Y's pair, then `deleteAll`) before responding: `authenticationRequired` is thrown and the stored tokens equal Y's pair, or are absent.
  - Allow side: `testEnsureValidSession_expiredToken_refreshesAndPersists` stays green, and the safe write order is pinned for the compare-and-set variant.
  - True concurrency is safe by construction under the lock. That cell is unclaimed rather than covered by a flaky race test.
  - Red proof: force the compare to return true.
- **AC8 (C8)**
  - With a fake material on a URL change: the material is gone and the hook fired.
  - On a wipe failure: the old URL is still saved and the old tokens are still present.
  - First setup with no previous config and empty material succeeds.
  - No previous config but material present: the material is wiped (Test-P3).
  - Re-verifying the same URL does not wipe.
  - `ServerURLSetupViewModelTests` becomes `@MainActor`. This is a fixture-only change (Test-P4).
- **Fixture-only changes forced by the required hooks** (Test-Q4), with no assertion changes:
  - `AuthCoordinatorTests.swift`
  - `AutoLockServiceTests.swift`
  - `LockStateReducerTests.swift`
  - `PasskeyRequirementTests.swift`
  - `ServerURLSetupViewModelTests.swift`
- **AC9** — the full `xcodebuild test` passes on z1mn-island and `ios-ci`. `npx vitest run` and `npx next build` pass as the repo gate.

## Testing strategy

- **XCTest (E1):**
  - New fixtures: an op-logging `KeychainAccessor` fake with injectable delete failures, a temp-directory `AppGroupWrappedKeyStore`, and a temp vault directory.
  - Every new test injects every store, so nothing touches the real simulator Keychain or App Group.
  - Red proofs run on a scratch copy and are recorded in the review log.
- **Manual device tests (E2/E3)**, recorded in `ios-bridge-key-session-binding-manual-test.md`:
  - **M0, on the base build:**
    1. "Sign in again" as Y.
    2. Unlock with Face ID.
    3. Create an entry.
    4. Check on the web whether Y can decrypt it.
  - **After the fix:**
    - (a) Lock, then Face ID, unlocks; AutoFill still works while locked, beyond the cache top-up interval (R5).
    - (b) "Sign in again" as the same account asks for the passphrase, with no stale banner. Face ID works again afterwards.
    - (c) A different account asks for the passphrase and then shows Y's vault.
    - (d) Cancel or exchange failure, then relaunch: offline Face ID still works.
    - (e) Right after a re-sign-in, AutoFill asks to unlock in the app.
    - (f) After a sign-in, after a sign-out, and after a server change, bringing the app to the foreground triggers no sync or remint in the server log until a passphrase unlock (Sec-N3).
    - (g) After a server URL change, AutoFill no longer fills from the old server.
    - (h) Admin session revoke, a passphrase change on the web, and an admin vault reset each end in a passphrase prompt.
  - These are `blocked-deferred` until run on the device. The biometric ACL and the web-auth sheet have no XCTest equivalent.

## Considerations & constraints

- **UX:** every re-sign-in now asks for the passphrase once. A re-sign-in is needed whenever the token family ends:
  - at the idle cap (presence + idle, 7 days by default)
  - at the absolute cap (at most 30 days)
  - on server-side invalidation

  Lock behaviour is unchanged (R5).
- **Docs:** `docs/architecture/ios-app.md`:
  - Add a lifecycle row for sign-in (wipe + context end) and one for a server change.
  - Correct the Lock row: the in-memory context is kept so the cache top-up can run.
  - Correct the in-code comments that state the false lock invariant: `AutoLockService.swift` `lock()` ("Drop vault_key from memory") and `RootView.swift` `.locked` ("Lock drops the vault key + bridge key") (Sec-R1).
  - Correct the BGTask "15-min top-up" comment to say it runs while a vault context exists.
- **Files:**
  - `ios/PasswdSSOApp/Auth/AuthCoordinator.swift`
  - `ios/PasswdSSOApp/Vault/AutoLockService.swift`
  - new `ios/PasswdSSOApp/Vault/LocalVaultMaterial.swift`
  - new `ios/PasswdSSOApp/Vault/VaultSessionContext.swift`
  - `ios/Shared/Storage/WrappedKeyStore.swift`
  - `ios/Shared/Storage/HostTokenStore.swift`
  - `ios/Shared/AutoFill/RollbackFlagWriter.swift`
  - `ios/PasswdSSOApp/Vault/RollbackFlagDrain.swift`
  - `ios/PasswdSSOApp/Network/MobileAPIClient.swift`
  - `ios/PasswdSSOApp/Background/BackgroundSyncTask.swift`
  - `ios/PasswdSSOApp/PasswdSSOAppApp.swift`
  - `ios/PasswdSSOApp/Views/RootView.swift`
  - `ios/PasswdSSOApp/Views/ServerURLSetupView.swift`
  - `ios/PasswdSSOApp/Auth/SessionRestorer.swift`
  - tests under `ios/PasswdSSOTests/`
  - `docs/architecture/ios-app.md`

### Scope contract

- **SC1** — A tenant setting "require the passphrase every N days": rejected. The token family's caps already bound it.
- **SC2** — A server `user_id` in the token response: rejected. It is not needed with the wipe at sign-in.
- **SC3** — Repairing entries corrupted by a past account switch: decided by M0. If M0 confirms the harm, measure whether such entries exist first.
- **SC4** — `AUTH_HASH_MISMATCH` as a wipe-and-lock trigger (S6): not adopted. See the review log.
- **SC5** — A session-generation counter, or `hostInstallUUID` compare-and-set, against in-flight stale writers (Sec-N1, Func-N5): not adopted. The window is declared as residual (b). See the review log.
- **SC6** — Ending the in-memory context on lock: not adopted, by user decision (R5).
- **SC7** — Locked-state invariants. Owner: the **next branch**, started right after this one (user decision 2026-12-05). Not left as a parked issue.
  - **What it covers:** the locked app's top-up path must not leave a spendable write token or OS-visible identities while locked. That means:
    - the foreground remint re-staging the AutoFill upload token, including the idle-timeout race where `lock()` fires on the next timer tick (Func-G1);
    - `refreshCredentialIdentities` re-registering QuickType identities from the foreground and BGTask top-ups (Sec-Q1).
  - **Why it is split out:** this is a same-session defect class in existing code, not the cross-session coexistence this branch fixes. The round-3 attempt to gate it inside this branch introduced the round-4 Majors (Func-G1, Sec-Q1), so this branch had been scoped to the wrong class. The next branch designs it as one class: decide at the write point versus run the idle-lock decision before refresh.

## User operation scenarios

1. **Daily use, default lock.** Face ID and AutoFill work all month. When the family ends: "Sign in again", passkey Face ID, then the passphrase, then Face ID resumes.
2. **The tenant requires logout on timeout.** Unchanged: the passphrase is required after every sign-in.
3. **Shared device, second employee.** "Sign in again" as their own account asks for *their* passphrase. The first employee's material and context are gone.
4. **Offline on a plane, token dead.** Face ID unlock of the cache works within freshness. The sign-in attempt fails and wipes nothing. Relaunching restores the unlock screen.
5. **Admin revokes the session, or the passphrase changes / key rotates on the web.** The next API call fails, the user re-signs in, and the passphrase is required.
6. **Server URL change.** The old material and context are gone before the new config is saved.

## Go/No-Go Gate

| ID  | Subject                                                       | Status  |
|-----|---------------------------------------------------------------|---------|
| C1  | `LocalVaultMaterial.wipe` ordered, all-attempt, fail-loud     | locked  |
| C2  | `completeSignIn`: end context → exchange → wipe → save        | locked  |
| C3  | `signOut` reuses C1/C6; lock unchanged                        | locked  |
| C4  | First unlock after sign-in is passphrase-only                 | locked  |
| C5  | Regression test + scratch red proof; M0 decides hypothesis    | locked  |
| C6  | `VaultSessionContext.end` on sign-out / sign-in / server change | locked  |
| C7  | CAS refresh persist; lost swap ⇒ `authenticationRequired`     | locked  |
| C8  | Server URL change: end + wipe fail-closed before save         | locked  |

## Implementation Checklist

Production (Shared target):
- `ios/Shared/AutoFill/RollbackFlagWriter.swift` — `AppGroupRollbackFlagWriter.fileName` public constant; writer uses it for the flag and its `.tmp`.
- `ios/Shared/Storage/WrappedKeyStore.swift` — `AppGroupWrappedKeyStore.init(baseDirectory:)` (internal); path helpers resolve `vaultDirectory()`; `clearAll` attempts every file, rethrows the first error.
- `ios/Shared/Storage/HostTokenStore.swift` — static process-wide `writeLock`; `saveTokens(access:refresh:expiresAt:replacingRefresh:) -> Bool` (CAS); unconditional `saveTokens` and `deleteAll` under the same lock; shared `writeTokens` keeps refresh → expiry → access.

Production (PasswdSSOApp target):
- new `ios/PasswdSSOApp/Vault/LocalVaultMaterial.swift` — C1: `init` (no defaults), `production()`, `removeIfPresent(_:)`, `wipe()` (bridge key → `clearAll` → team directory → upload token → cache → rollback flag; all attempted, first error rethrown).
- new `ios/PasswdSSOApp/Vault/VaultSessionContext.swift` — C6: `@MainActor` holder; `set` / `snapshot` / `end` (nils, `BackgroundSyncContext.clear()`, injected favicon clear).
- `ios/PasswdSSOApp/Auth/AuthCoordinator.swift` — C2: injected `localVaultMaterial` (default `.production()`), `passkeyRequirement`, required `onSessionStarting`; `startSignIn` awaits the hook first; new `completeSignIn(callbackURL:expectedState:exchange:)` = parse → exchange → wipe (failure → `storeFailed`) → save.
- `ios/PasswdSSOApp/Auth/SessionRestorer.swift` — `live` passes `.production()` and an explicit no-op `onSessionStarting` with the recorded-exception comment.
- `ios/PasswdSSOApp/Vault/AutoLockService.swift` — C3: `localVaultMaterial: LocalVaultMaterial? = nil` + required `onVaultContextEnded`; `signOut` = `try? wipe()` → hook → `lock()` → `deleteAll` → favicons → passkey clear → state; `lock()` does not call the hook; lock comment corrected.
- `ios/PasswdSSOApp/Views/ServerURLSetupView.swift` — C8: view model takes `localVaultMaterial` (default `.production()`) and required `onVaultContextEnded`; `persist` is `@MainActor` and on a differing URL runs hook → wipe → discard → save; the view's init takes the hook with no default.
- `ios/PasswdSSOApp/Views/RootView.swift` — `vaultSessionContext` property; `makeSignInCoordinator(config:)` replaces the five direct constructions; `endVaultSession` for the two `ServerURLSetupView` sites; `onSignedIn` clears `biometricErrorText`; `AutoLockService` gets `.production()` + `vaultSessionContext.end`; `.locked` comment corrected.
- `ios/PasswdSSOApp/PasswdSSOAppApp.swift` — the six `@State` holders replaced by `VaultSessionContext` (built in `init` over the `BackgroundSyncContext`); `onVaultReady` calls `set`; `.active` reads `snapshot()`; background comment corrected.
- `ios/PasswdSSOApp/Background/BackgroundSyncTask.swift` — `BackgroundSyncContext.clear()`; generic `attempt(passkeyRequirement:context:sync:)` returns `(false, false)` for a nil context and the runner uses it (no more unconditional reschedule); "15-min top-up" doc comment corrected.
- `ios/PasswdSSOApp/Network/MobileAPIClient.swift` — C7: `rotateTokens(presenting:)`; `doRefreshAndPersist` loads the refresh token once, presents it, and `persist(_:replacingRefresh:)` throws `authenticationRequired` on a lost swap.
- `ios/PasswdSSOApp/Vault/RollbackFlagDrain.swift` — uses `AppGroupRollbackFlagWriter.fileName`.

Tests (`ios/PasswdSSOTests/`):
- new `Helpers/VaultMaterialFixture.swift` — `OpLog`, `OpLoggingKeychain` (op log + per-service delete failures), `FakeTeamDirectoryStore`, `OpLoggingWrappedKeyStore`, `HookCallCounter`, `WipeStep`, `VaultMaterialFixture` (temp vault, production `AppGroupWrappedKeyStore(baseDirectory:)`, per-path failing `removeFile`, undeletable wrapped file), `seedRollbackFlag(in:)` (real writer), `makeIsolatedPasskeyDefaults()`.
- new `LocalVaultMaterialTests.swift` — AC1 (per-item, order, per-step failure ×6, two failures, unresolvable cache URL, `removeIfPresent`, all-empty) + `AppGroupWrappedKeyStoreClearAllTests`.
- new `AuthCoordinatorSignInWipeTests.swift` — AC2 (a)–(d), AC3 (state mismatch, passkey required, exchange failure), AC4/C5.
- new `VaultSessionContextTests.swift` — AC6 (`set`/`snapshot`, `BackgroundSyncContext` update, `end`) + `BackgroundSyncNilContextTests`.
- new `TokenCompareAndSetTests.swift` — AC7 store cells (match, changed, nil, two instances, write order) + client cells (new sign-in / sign-out mid-refresh).
- `AutoLockServiceTests.swift` — fixture-only (fake team directory + upload token stores, `onVaultContextEnded: {}`, `makeService` hook parameter) + AC5 cells.
- `ServerURLSetupViewModelTests.swift` — `@MainActor`, fixture material + `{}` hook in the two existing cells; AC8 cells.
- `AuthCoordinatorTests.swift`, `PasskeyRequirementTests.swift` — fixture-only (required hooks; fake team directory / upload token stores in the sign-out lifecycle cell).

Docs: `docs/architecture/ios-app.md` (Lock row corrected; Sign in and Server URL change rows; Sign out row; file map), `docs/architecture/client-reauth-timing.md` (re-sign-in now ends in a passphrase unlock).

Shared utilities reused: `BridgeKeyStore.delete()`, `WrappedKeyStore.clearAll()`, `TeamDirectoryStoring.clear()`, `UploadTokenStore.clear()`, `AppGroupContainer.cacheFileURL()`, `TokenRefreshCoordinator` (unchanged single-flight; failures not cached), `KeychainAccessor` (test fakes), `BackgroundSyncRunner.attempt` (the nil-context overload delegates to it), existing test helpers `MockKeychain`, `FakeKeychain`, `TempDirWrappedKeyStore`, `MockURLProtocol`, `FakeSigner`, `StubPresentationContext`.

Patterns followed: injected stores with production defaults (as `AutoLockService` / `ServerURLSetupViewModel` already did); best-effort `try?` only on the sign-out path; fail-closed `throw` on sign-in and server change; write order refresh → expiry → access; `@unchecked Sendable` + `NSLock` for test fakes; no real Keychain / App Group in new tests.
