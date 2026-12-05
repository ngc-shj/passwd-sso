# Plan Review: ios-locked-state-invariants

## Round 1 — 2026-12-05

### Changes from Previous Round
Initial review of plan v1.

### Findings and dispositions

Convergent findings (two experts, same root cause): F1-sec = F2-func = T5 (BGTask gate ignores lock); F5-sec = F3-func (gate not session-scoped); F3-sec = F6-func (`onLocked` position).

| ID | Severity | Type | Summary | Disposition (plan v2) |
|----|----------|------|---------|-----------------------|
| F1-sec / F2-func | Major | design | BGTask gate "set by `set`, cleared by `clear()`" stays open through a lock (`clear` runs only from `end`) | Fixed: the gate is one live `VaultLockGate` object; the BGTask takes it directly, `BackgroundSyncContext` does not carry it (C1, C3) |
| T5 | Critical | design | BGTask gate and `runAsync` untested | Fixed: `syncAndRegister` static seam + tests (C3, C4) |
| F1-func | Major | design | `VaultViewModel` is `@State VaultViewModel()`; no path to inject a required gate | Fixed: stored optional `lockGate`, `nil` fails closed; `VaultListView` required init param (C3) |
| T1 | Major | design | Test-Q2 unmet: no test connects the gate to the writers | Fixed: composed foreground test with real context/AutoLockService/refresher (C4) |
| T2 | Major | design | Closure gates + literal `{ true }` forbidden patterns are bypassable by other spellings | Fixed by changing mechanism: the gate is an object with one constructor; forbidden patterns key on the constructor and `markUnlocked(` (C1) |
| T3 | Major | design | Count-based true→false flips cannot tell check-before from check-after; save atomicity untested | Fixed: flips driven by the event (request handler, fake `replace`); atomicity moved into the gate API (`performIfUnlocked` under its lock) and tested in `VaultLockGateTests` |
| T4 | Major | design | `FakeIdentityStore` counts only and is file-private | Fixed: ordered shared fake in `Helpers/` (C4) |
| T6 | Major | design | R2 (locked top-up still syncs) and `refreshAfterConfirmedWrite` untested | Fixed: sync-called assertions in the composed and BGTask tests; `VaultViewModel` test (C4) |
| T7 | Major | design | Three red proofs leave wiring/pre-check/atomicity mutations alive | Fixed: seven red proofs (C4). RootView `onLocked: {}` mutation is gone by construction (gate object, no closure) |
| T8 | Major | design | Unlock reorder and lock→unlock cycle untested | Fixed: the unlock mint moves into `VaultSessionContext.set` after `markUnlocked()`, so the order lives in one tested function; lock→`set` reopen + staging tests; red proof 8 (C2, C4) |
| T10 | Major | design | "locked only through `lock()`" has no CI guard; two adjudicators | Fixed by stating the type-enforced form: `state` is `public private(set)`; writers read only the gate; the RootView `.vaultLocked` sites are not unlocked→locked transitions and the gate is already closed there (C1) |
| F2-sec | Minor | prose | Residual "one XPC round trip" understated; launch clear is the backstop | Fixed (C3 residual) |
| F3-sec / F6-func | Minor | design | Position of the lock hook in `lock()`; swallowed clear failure | Fixed: first statement; TTL bound stated (C1, C2) |
| F4-sec | Minor | prose | SC2 exception undocumented | Fixed: Objective, SC2, AC4, scenario 5 |
| F5-sec / F3-func | Minor | design | Gate not session-scoped | Accepted, recorded in Considerations |
| F4-func | Minor | design | Swift 6 details | Mostly moot (gate is a sync `Sendable` object, no `MainActor.run`); App-struct capture note kept in C3 |
| F5-func / T9 | Minor | prose | Call-site migrations not listed; no negative `onLocked` test | Fixed: migration list; negative cases in `AutoLockServiceTests` (C4) |
| F6-sec | Minor | design | [Adjacent] wiring tests | Same as T1/T5/T6 |
| T11 | Minor | prose | Manual tests unclassified; M2 cannot show the race; no write-confirm case | Fixed: all blocked-deferred with owner; M2 marked smoke; M5 added |
| T12 | Minor | prose | Compensation with a disabled provider unspecified | No change: `removeAll` on a disabled store is harmless and the compensation does not depend on `isEnabled` |
| A1 (test) | — | adjacent | Compensation assumes in-order OS application | Not assumed: the compensation is submitted after `replace` returned, so no cross-call ordering is relied on (Technical approach) |

### Anti-Deferral
None: every Critical/Major is fixed in plan v2; F5-sec/F3-func (Minor) accepted in the plan's Considerations with its reason.

### Recurring Issue Check (round 1, condensed: non-N/A rows only; all other R/RS/RT rows were reported N/A by each expert)

#### Functionality expert
- R1 OK (reuses `lock()` / `UploadTokenStore.clear`). R3 OK (member sets re-derived). R9 OK (fire-and-forget clear covered by compensation). R10 OK. R17 F1. R19 F5. R29 OK except F2 wording. R34 OK. R35 OK. R38 reviewed (F3). R42 OK (C1/C2/C3 re-derived clean). R48 F2. R49 depends on F2. R51 F3.

#### Security expert
- R1 OK. R3 F1/F6. R10 OK. R17 F1/F6. R19 check at implementation. R25 OK (SC2). R29 OK (5-min TTL, jkt-bound, IOS_APP-only mint verified in `src/app/api/mobile/autofill-token/route.ts`). R35 OK. R36 OK. R38 F5. R39 OK. R42 OK (no missed writer). R48 F1. R49 F2. R50 OK. R51 F5. R52 OK. R55 N/A (initial `false` is the safe default). RS4 OK.

#### Testing expert
- R3 T1/T2/T5. R9 T3. R12 T9. R16 T11. R17 T1. R19 T4/T9. R29 pass. R34 pass. R35 T11. R38 T3/T10. R41 T5. R42 T1/T10. R47 T2. R48 T10. R49 T3. R50 T7. RT1 T4. RT2 T1/T5/T8. RT3 pass. RT4 T3. RT5 T1. RT6 T5. RT7 T7. RT8 T3. RT9 pass. RT10 T9. RT11 pass.

## Round 2 — 2026-12-05

### Changes from Previous Round
Plan v2: closure gates replaced by the `VaultLockGate` object; BGTask seam; `VaultViewModel` optional gate; unlock mint moved into `VaultSessionContext.set`; expanded tests and red proofs.

### Findings and dispositions (applied as plan v3)

| ID | Severity | Type | Summary | Disposition |
|----|----------|------|---------|-------------|
| F1-func | Major | design | `syncAndRegister` seam cannot take a sync stub (concrete `HostSyncService`), missing cacheKey/wrappedKeyStore | Fixed: seam takes a sync closure returning `CacheData?` plus all collaborators (C3) |
| F2-func | Major | design | Mint `Task` in `set` leaks requests from existing `VaultSessionContextTests` into the shared `MockURLProtocol` handler | Fixed: migration entry — `tokenRefresher: nil` or await the returned `Task` |
| F-T1 | Major | design | Red proof 8 is an equivalent mutant (main-actor serialization) | Fixed: order stated as guaranteed by main-actor serialization; proof 8 replaced by "set does not start the mint" |
| F-T2 | Major | design | `VaultViewModel` test cannot observe the fake registrar | Fixed: injected `registrar` + `wrappedKeyStore` stored properties; non-nil `cacheData` precondition and positive control |
| F-T3 | Major | design | Gate-closing tests vacuous (initial `false`) | Fixed: each AutoLockService gate test opens the gate first |
| F-T4 | Major | design | Body-outside-lock mutation survives | Fixed: red proof 10; bounded semaphore test; throwing body releases lock |
| F1-sec | Minor | design | `signOut` closes the gate after `wipe()` | Fixed: `markLocked()` first in `signOut`; test + red proof 9. (Func r2 notes the later `lock()` clear also removes such a token; the reorder makes it hold without relying on that) |
| F2-sec / F6-func | Minor | prose/design | Forbidden patterns narrower than claimed and unenforced | Fixed: widened regexes; enforced by `VaultLockGateSourceScanTests` (precedent `DemoModeStateTests`); stated as a surface-form check |
| F3-func | Minor | design | `VaultListView` → `VaultViewModel` injection mechanism | Fixed: idempotent `.onAppear` assignment; class-body `@ObservationIgnored` properties |
| F4-func | Minor | prose | M3 wording after the mint is no longer awaited | Fixed |
| F5-func | Minor | design | `performIfUnlocked` body contract | Fixed: stated in C1 (doc comment) |
| F-T5 | Minor | design | Production wiring closures covered only by the compiler | Accepted, recorded in Considerations |
| F-T6 | Minor | prose | Event flips must call `gate.markLocked()` directly | Fixed (C4) |

### Recurring Issue Check (round 2, condensed: non-N/A rows only)

#### Functionality expert
- R1 OK. R2 OK. R3 OK (4 identity writers, 1 token writer, extension `add` = SC2). R9 OK. R10 OK. R17 OK (F1 adjacent). R19 F2. R25 OK. R29 OK (`lock()` order verified). R34 OK. R35 F4. R38 OK. R39 OK. R41 F1. R42 OK. R47 F6. R48 OK. R49 OK. R50 OK. R51 OK (accepted). R55 OK.

#### Security expert
- R1 OK. R3 F1. R9 OK. R10/R17/R19/R25 OK. R29 OK. R34–R36 OK. R38 OK. R39 F1. R42 OK. R47 F2. R48 OK. R49 F2. R50 OK. R51 OK. RS1–RS6 N/A.

#### Testing expert
- R1 OK. R3 F-T5. R9 OK. R10 OK. R12 OK. R16 OK. R17 OK. R19 F-T2. R29 OK. R34 OK. R35 OK. R36 OK. R38 OK. R42 OK. R47 OK. R48 OK. R49 OK. R50 F-T1. R55 OK. RS4 OK. RT1 F-T2. RT2 F-T1. RT3 OK. RT4 F-T3/F-T4. RT5 F-T5. RT6 OK. RT7 F-T1/F-T4. RT8 F-T3. RT10 F-T3. RT11 OK.

## Round 3 — 2026-12-05

### Changes from Previous Round
Plan v3: round-2 fixes (seam signature, mint-Task test migration, gate-first `signOut`, source-scan test, `VaultViewModel` registrar injection, red proofs 9–10).

### Findings and dispositions

| ID | Severity | Type (expert's label) | Summary | Disposition |
|----|----------|------|---------|-------------|
| Security | — | — | No findings | — |
| T3-1 | Minor | prose | `testSetThenSnapshot_returnsTheSetValues` asserts a non-nil refresher; migration contradicts it | Fixed: named as an async refresher-passing case |
| T3-2 | Minor | design (Phase 2 — build and run) | Source scan lacks positive control, file floor, line-level exemption, red proof | Fixed in the plan (C1, red proof 11) |
| T3-3 | Minor | design (Phase 2 — manual) | Dropped `.onAppear` gate assignment silently disables unlocked post-write registration | Fixed: M6 |
| F1-func r3 | Minor | prose | Composed test omits `passkeyRequirement` / `drain` | Fixed (C4) |

### Saturation call
Round 3 is the third completed round; no Critical or Major is open in any category; no finding is against the contracts, control classes or invariants; the four remaining Minors were prose (T3-1, F1-r3) or reachable only by building and running (T3-2, T3-3), and all four were applied to the plan anyway. Plan phase is saturated; Go/No-Go flipped to `locked`. Nothing carried forward.

### Recurring Issue Check (round 3, condensed: non-N/A rows only)

#### Functionality expert
- R1 OK. R2 OK. R3 OK. R9 OK. R10 OK. R17 OK. R19 OK. R25 OK. R29 OK. R34–R36 OK. R38 OK. R39 OK. R41 OK. R42 OK. R47 OK. R48 OK. R49 OK. R50 OK. R51 OK (accepted). R55 OK. RT1/RT2/RT4–RT8/RT10 OK.

#### Security expert
- R1 OK. R3 OK. R9 OK. R10 OK. R17 OK. R19 OK. R25 OK. R29 OK. R35 OK. R36 OK. R38 OK. R39 OK. R41 OK. R42 OK. R47 OK. R48 OK. R49 OK. R50 OK. R51 OK. RS1–RS6 N/A.

#### Testing expert
- R1 OK. R3 OK (T3-3 adjacent). R9 OK. R10 OK. R17 OK. R19 T3-1. R25 OK. R29 OK. R34 OK. R35 T3-3. R36 OK. R38 OK. R39 OK. R41 OK. R42 OK. R47 T3-2. R48 OK. R49 OK. R50 T3-2. RT1–RT6 OK. RT7 T3-2. RT8 OK. RT10 OK. RT11 T3-1.

---

# Phase 2 — verification
Date: 2026-12-05

## Full suite (AC2)
- `xcodegen generate`, then the `ios-ci` command on the iPhone 17 Pro simulator: **981 tests, 0 failures**.
- No Swift warnings in the changed files (Swift 6, strict concurrency complete).

## Red proofs (AC1; scratch copies only, the real source untouched)

| n | Mutation | Tests that turned red |
|---|---|---|
| 1 | Save unconditionally after the mint (no `performIfUnlocked`) | `AutofillTokenRefresherTests.testRefresh_lockDuringMint_stagesNothing`; `LockedStateWritersTests` foreground lock-during-mint |
| 2 | Remove the pre-mint `isUnlocked()` guard | `AutofillTokenRefresherTests` gate-locked; `LockedStateWritersTests` foreground after `autoLock.lock()` |
| 3 | Remove the post-replace compensation | `CredentialIdentityRegistrarTests.testRefreshCredentialIdentities_lockDuringReplace_compensatesWithRemoveAll` |
| 4 | Remove the identity pre-check | `CredentialIdentityRegistrarTests` gate-locked; `LockedStateWritersTests` foreground ×2 and background ×2; `VaultViewModelTests` gate-locked |
| 5 | Remove `markLocked()` from `lock()` | `AutoLockServiceTests.testLock_closesTheGate`, elapsed-tick lock; `LockedStateWritersTests` foreground- and background-after-lock |
| 6 | `syncAndRegister` passes a fresh unlocked gate | `LockedStateWritersTests` background locked / after `autoLock.lock()`; the source scan |
| 7 | `set` does not call `markUnlocked()` | `VaultSessionContextTests` ×5; `LockedStateWritersTests` ×3; the source-scan positive control |
| 8 | `set` does not start the mint | `VaultSessionContextTests.testSet_startsTheMint_andStagesAToken`, `testSetAfterLock_stagesATokenAgain` |
| 9 | `signOut`: `markLocked()` after `wipe()` | `AutoLockServiceTests.testSignOut_closesTheGateBeforeTheWipe` |
| 10 | `performIfUnlocked` reads the flag, unlocks, then runs `body` | `VaultLockGateTests.testMarkLocked_waitsForABodyInProgress` |
| 11 | `VaultLockGate()` added to an unexempted app file | `VaultLockGateSourceScanTests.testForbiddenPatternsAbsent` |

## Self-R-check (Step 2-5)
- Functionality: No findings.
- Security: R49 Minor. `VaultLockGate`'s doc comment and the ios-app.md QuickType paragraph claimed that identities never land while locked. For identities the guarantee is check-then-compensate, so a replace that straddles a lock stays registered until the compensation, or the launch clear. **Fixed:** both texts now state that residual (plan C3).
- Testing: RT3/R2 Minor. The mint-response JSON was copied 4 more times, with an expiry already in the past. **Fixed:** the new tests share `mintResponseJSON()` (`PasswdSSOTests/Helpers/MintResponseFixture.swift`), which has a future expiry. The pre-existing `AutofillTokenRefresherTests` cell keeps its literal because it pins the parse of that exact date.
- Re-run: 981 tests, 0 failures.

## Phase 3 round 1 red proof

| n | Mutation | Tests that turned red |
|---|---|---|
| 12 | Add a second `VaultSessionContext(` construction in `RootView.swift` | `VaultLockGateSourceScanTests.testForbiddenPatternsAbsent` |
