# Plan Review: ios-bridge-key-session-binding
Date: 2026-12-05
Review round: 1

## Changes from Previous Round
Initial review. Local LLM pre-screening was skipped. The three experts reviewed independently, and I merged their reports by hand (Ollama was not used).

## Convergent findings

**S1 = F1, Major: the in-memory vault context in the app shell survives lock, sign-out and sign-in.**
- Security and Functionality both found this, independently.
- Fixed in the plan as C6. Lock was added to C6 because R34 applies: it is an existing gap of the same class.

**T1 = F4, Major: C5's red proof could not fail on the base build.**
- Testing and Functionality both found this.
- Fixed by rewriting C5 as a regression test plus a red proof done on a scratch copy.
- Whether the account-switch hypothesis holds is now decided by manual test M0, which runs on the base build.

**T7 = F8, Major/Minor: the `/dev/null` fallback for `cacheURL` would block every sign-in once the wipe is fail-closed.**
- Fixed in C1: `vaultDirectory` is resolved inside `wipe()` and throws if it cannot be resolved.
- Added a forbidden pattern for the fallback.

**S5 = F7, Minor: the wipe order was unspecified, and `clearAll` stopped at the first failure.**
- Fixed in C1: the order is now bridge key first, and `clearAll` attempts every file.
- The invariant is restated as "unreadable", which covers files that an in-flight writer recreates.

## Functionality Findings

| ID | Severity | Summary | Disposition |
|---|---|---|---|
| F2 | Major | Calling a `@MainActor` favicon clear from the `AuthCoordinator` actor does not compile under Swift 6. | Fixed. Favicon clearing was moved out of C1: it stays in `signOut` and is done on the MainActor in RootView. `LocalVaultMaterial` is `Sendable`. |
| F3 | Major | The stale "session expired" banner stays up after a successful sign-in. | Fixed. `onSignedIn` now clears `biometricErrorText` (C2 walkthrough), and manual case (b) checks it. |
| F5 | Minor | After a failed sign-in, the UI has no path back to offline Face ID. | Fixed in the prose: R2 now names relaunching the app as the path. |
| F6 | Minor | A partial wipe after the token exchange contradicts R2. | Fixed. R2 is limited to failures before the exchange; the post-exchange destruction is declared fail-closed. |
| F9 | Minor | The rollback-flag file was not in the wipe set. | Fixed. It was added to C1. |
| F10 | Minor | `AutoLockService.init` was not pinned. | Fixed. C3 keeps the signature unchanged. |

## Security Findings

| ID | Severity | Summary | Disposition |
|---|---|---|---|
| S2 | Minor | An in-flight refresh of the old token family can overwrite the new session's tokens. | Fixed by C7, a compare-and-set persist. |
| S3 | Major | The invariant and control class were overstated, the residual risk was undeclared, and the UX wording was wrong. | Fixed. The invariant was restated, C1 was relabeled as a lifecycle invalidation hook, the residual is declared, the UX line now covers the idle cap, and scenario 5 was added. |
| S4 | Minor | Changing the server URL leaves the old server's material usable by AutoFill. | Fixed by C8. |
| S6 | Minor | `AUTH_HASH_MISMATCH` is discarded and does not mitigate an account switch. | Not adopted; see SC4 and the entry below. |
| S7 | Minor | The lifecycle table in `ios-app.md` is stale. | Fixed. It was added to Docs in Considerations. |

### S6 Minor AUTH_HASH_MISMATCH not acted on — Skipped
- **Anti-Deferral check:** out of scope, as a different control.
- **Justification:**
  - After C2 and C6, an account switch cannot reach a biometric unlock with stale material. The only biometric unlock that follows a sign-in is the one after a passphrase unlock, which creates fresh material.
  - The remaining mismatch causes are key rotation and admin reset. Both call `invalidateUserSessions` on the server, so the next sign-in wipes the material anyway.
- **Worst case:** a user whose key was rotated elsewhere unlocks the stale cache offline within its freshness window (≤ 24 h).
- **Likelihood:** low.
- **Cost to fix:** about 1–2 h including tests.
- **Why not now:** it would duplicate the C2 boundary with a second adjudicator, which raises R48 risk, and it adds nothing to the defects this branch addresses.

## Testing Findings

| ID | Severity | Summary | Disposition |
|---|---|---|---|
| T2 | Major | The R2 allow side could not be tested. | Fixed. `completeSignIn` takes an injected `exchange`, and AC3 covers each exit. |
| T3 | Major | No existing fake supports delete failures or an op log. | Fixed. The fixtures are named in the Testing strategy. |
| T4 | Major | Tests touch the real simulator Keychain and App Group. | Fixed. The init has no default arguments, every store is injected, and the existing sign-out fixtures are corrected. |
| T5 | Major | The production `clearAll` was only exercised through its test twin. | Fixed. `AppGroupWrappedKeyStore(baseDirectory:)` lets tests run the production type. |
| T6 | Major | No allow-side test for a fresh install. | Fixed by AC1 and AC2(c). |
| T8 | Minor | The fail-closed test started from empty tokens. | Fixed. AC2(b) seeds old tokens. |
| T9 | Minor | No test that sign-out still completes when the wipe fails. | Fixed by AC5. |
| T10 | Minor | The production stores could differ between call sites. | Fixed. `LocalVaultMaterial.production()` is the single factory. |
| T11 | Minor | The manual plan did not decide the account-switch hypothesis. | Fixed by M0 on the base build, plus cases (f) through (h). |
| T12 | Minor | A partial wipe would still pass AC4. | Fixed. AC1 asserts each item individually. |

## Adjacent Findings
- T7 [Adjacent, R38]: merged with F8.
- F1 [Adjacent → Security, R39]: merged with S1. Rated Major rather than Critical because sync aborts at `readDirect` after the wipe (S1's rationale).
- F4 [Adjacent → Testing]: merged with T1.

## Quality Warnings
None. Every finding cites file:line evidence.

## Recurring Issue Check

### Functionality expert
- **Findings:**
  - R17: F1
  - R29: F4 (the other claims were verified OK)
  - R34: F1
  - R38: F3, F5
  - R39: F1
  - R42: F1, F9
  - R49: F6
  - R50: F4
- **Checked OK:**
  - R1: reuse
  - R3: wipes unified; DebugVaultLoader is exempt
  - R25: no new persisted field
  - R31: the wipe on sign-in is intended
  - R35: manual plan present
- **N/A:** all other rules in R1–R57.

### Security expert
- **Findings:**
  - R3: S2, S5
  - R17: S4
  - R19: [Adjacent] S5 fakes
  - R29: S3
  - R34: S1
  - R38: S2
  - R39: S1
  - R42: S1, S4
  - R49: S3
  - R50: [Adjacent] C5
  - R51: S2
- **Checked OK:**
  - R1
  - R25: extension read access
  - R35
  - RS4
- **N/A:**
  - R31: user-initiated
  - RS2: no new routes
  - all other rules in R1–R57 and RS1–RS6.

### Testing expert
- **Findings:**
  - R12: T2
  - R19: T3
  - R31: T4
  - R34: T4
  - R35: T11
  - R38: T7
  - R39: T5, T12
  - R49: T1
  - R50: T1
  - R52: T9
  - R55: T7
  - RT1: T3, T10
  - RT2: AC3 partly testable, AC4 confirmed testable
  - RT7: T1, T12
  - RT9: T5
  - RT10: T2, T6, T9
  - RT11: T4
- **Checked OK:**
  - R1: C1 extracts the shared primitive; DebugVaultLoader is debug-only
  - R3: no testing gap beyond T10
  - R16: z1mn and ios-ci parity
  - R17
  - R29
  - R36: `signOut`'s `try?` is intentional
  - R42
  - R47
  - RT5: the struct is concrete
  - RT6
  - RT8: T8 strengthens it
- **N/A:** all other rules in R1–R57 and RT1–RT11.

---

# Review round 2
Date: 2026-12-05

## Changes from Previous Round
The plan was rewritten to resolve round 1. Two new contracts were added: C6, which ends the in-memory context, and C7, a compare-and-set (CAS) on the refresh token. C8 was also added (server change). C5 was redone.

## User decision
**Func-N1 (Major): C6 at lock would stop the locked-state AutoFill top-up after 24 h.** The user chose option A (2026-12-05): lock behaviour stays unchanged, and C6 runs only at sign-out, sign-in start, and server change (SC6, R5). The architecture doc is corrected to match the code.

## Findings and dispositions

| ID | Severity | Summary | Disposition |
|---|---|---|---|
| Sec-N1 / Func-N5 | Minor | Writers already in flight that captured the old context can still write after the wipe. | Declared as residual (b). The generation-counter / hostInstallUUID-CAS fix was not adopted (SC5); see the entry below. |
| Sec-N2 / Func-N6 | Minor | When the C7 swap is lost, the code adopted the token currently stored. | Fixed. A lost swap now throws `authenticationRequired` and writes nothing. Inside one token family a lost swap cannot happen, because the process-wide single-flight serializes refreshes. |
| Sec-N3 | Minor | The manual test covered only the sign-in event. | Fixed. Manual case (f) now covers sign-in, sign-out, and server change. |
| Test-N1 | Major | The C6 wiring had no test, and the "now pinned" claim was false. | Fixed. Added `onSessionStarting`, the `onVaultContextEnded` seam, and a testable `VaultSessionContext`. AC2(d), AC5, and AC6 test them. |
| Test-N2 / Func-N4 | Major | C8 called the production wipe inline, so tests touched the real simulator. | Fixed. The material is injected and `persist` is `@MainActor`. AC8 covers wipe failure → old config and tokens kept, plus first setup. |
| Test-N3 / Func-N3 | Major | `vaultDirectory` vs `cacheURL` mismatch; the `/dev/null`-derived path. | Fixed. C1 takes a `cacheFileURL` closure. AutoLockService gets an optional material; RootView passes `.production()`. |
| Test-N4 | Major | The client lost-swap branch, sign-out during refresh, and the cross-instance case were untested. | Fixed in AC7. |
| Test-N5 | Minor | Ordering of file deletes was not visible in the op log. | Fixed. AC2(b) injects the failure at the last step. |
| Test-N6 | Minor | The list of key-bearing steps was not stated. | Fixed. Every step is fail-closed; AC1 now includes the `clearAll` partial-failure case. |
| Test-N7 | Minor | Writer and wiper could drift on the rollback-flag path. | Fixed. A shared constant, a forbidden-pattern entry, and the real writer used as the test seed. |
| Func-N2 | Minor | The BGTask rescheduled itself on a nil context. | Fixed in C6. |
| Func-N7 | Minor | Wiping the rollback flag discards a tamper report that was never sent. | Declared as residual (c). The flag can only be verified under the old vault key. |
| Func-N8 | Minor | The plan claimed favicon clearing on sign-in but nothing did it. | Fixed. `VaultSessionContext.end()` clears the favicons. |

### Sec-N1 / Func-N5 Minor stale in-flight writers — Accepted (declared residual)

**Anti-Deferral check:** acceptable risk, quantified.

- **Worst case:** a task that captured X's context finishes after Y's first passphrase unlock. Its cache file is encrypted under X's key and its counter overwrites Y's metadata. Y's next unlock or AutoFill sees a mismatch, which forces a resync and writes a spurious rollback flag into Y's audit log. Nothing is disclosed. The task cannot adopt Y's tokens, because C7 throws.
- **Likelihood:** very low. A single network call would have to outlast an interactive OAuth sign-in and Y's passphrase entry.
- **Cost to fix:** about 2–4 h. It needs a generation counter checked in four writers across two processes, including the extension, or a UUID-CAS on `incrementCounter` that still leaves the cache-file overwrite open.
- **Decision:** I am not adding this. It is hypothetical hardening with no observed instance (memory: feedback_no_hypothetical_hardening). If it is ever observed, an `incrementCounter(expectedHostInstallUUID:)` CAS is the cheapest first step. The TODO marker below records this.
- TODO(ios-bridge-key-session-binding): revisit SC5 if a spurious rollback flag is reported right after an account switch.

## Recurring Issue Check (round 2)

### Functionality expert
- **Findings:**
  - R19: N4
  - R35: N1
  - R38: N2
  - R42: N7, N8 (member set recomputed)
  - R49: N1, N5
- **Checked OK:**
  - R1
  - R3: every way into sign-in was enumerated
  - R17
  - R25
  - R29: 1 h / 24 h and 3 s / 5 s verified
  - R31
  - R34
  - R39: N5 is the residual
- **N/A:** all other rules in R1–R57.

### Security expert
- **Findings:**
  - R3: N1
  - R35: N3
  - R38: N1, N2
  - R51: N2
- **Checked OK:**
  - R1
  - R17
  - R19
  - R25
  - R29
  - R34
  - R39
  - R42
  - R48: the S6 skip
  - R49
  - R50
  - RS4
- **N/A:** all other rules in R1–R57 and RS1–RS6.

### Testing expert
- **Findings:**
  - R2: N7
  - R3: N1
  - R4: N1
  - R19: N3, N4
  - R29: N1
  - R31: N2
  - R41: N1
  - R42: N6
  - R49: N1
  - R52: N4
  - RT1: N3, N7
  - RT2: N1
  - RT4: N4, unclaimed
  - RT6: N4
  - RT7: N5
  - RT8: N2
  - RT10: N1, N4
  - RT11: N2, N3
- **Checked OK:**
  - R1
  - R12
  - R16
  - R17
  - R34
  - R35
  - R38
  - R47
  - R50
  - R55
  - RT5
  - RT9
- **N/A:** all other rules.

---

# Review round 3
Date: 2026-12-05

## Changes from Previous Round
Plan v3: the user chose to leave lock unchanged (R5 / SC6). C6 became a `VaultSessionContext`. C7 now treats a lost swap as `authenticationRequired`. C8 got injected seams. Residuals (a) to (c) were declared.

## Findings and dispositions

| ID | Severity | Type | Summary | Disposition |
|---|---|---|---|---|
| Func-F1 | Major | design | The sign-in, sign-out, and server-change hooks defaulted to a no-op at seven construction sites. | Fixed. The hooks have no default. One `makeSignInCoordinator` factory builds the coordinator, and a forbidden pattern blocks the other construction sites. |
| Func-F2 / Sec-P1 | Major / Minor | prose | Residual (b) gave a false reason: C7 does not stop a stale task from using Y's live access token. | Fixed. Residual (b) is rewritten: stale tasks authenticate as Y until a refresh is needed, and the effects done as Y are listed. The SC5 decision was re-checked below. |
| Sec-P2 | Minor | design | Keeping the context during lock reopens S1(a): a foreground remint stages the upload token while the vault is locked. | Fixed. `VaultSessionContext` has `markLocked`, and remint is skipped while locked. Sync still runs (R5). AC6 covers this. |
| Sec-P3 / Func-F3 | Minor | prose | "A cancelled sign-in loses nothing" is no longer true under v3. | Fixed. The trade-off is now stated in C2 and accepted. |
| Func-F4 | Minor | design | `RollbackFlagWriter` is a protocol, and the literal also appears in `RollbackFlagDrain`. | Fixed. The constant moved to `AppGroupRollbackFlagWriter.fileName`, and `RollbackFlagDrain.swift` was added to Files. |
| Test-P1 | Major | design | AC1's file-step failure was vacuous because a whole read-only directory makes several steps fail together. | Fixed. A per-path `removeFile` seam injects one failure at a time; an early-return red proof shows the test can fail. |
| Test-P2 | Minor | design | The favicon clear and the BGTask nil-context path had no test seams. | Fixed. The favicon clear is injected, and the nil-context path moved into the testable `attempt`, which returns `reschedule: false`. |
| Test-P3 | Minor | prose | It was unclear what lost defaults with material present should do. | Fixed. An unreadable previous config counts as "differs"; an AC8 cell was added. |
| Test-P4 | Minor | prose | `persist` becoming `@MainActor` breaks the existing tests under Swift 6. | Fixed. The test class becomes `@MainActor`, a fixture-only change. |

### SC5 re-check on the corrected rationale (Func-F2)
The worst-case list is now larger: remint, drain, and sync run as Y. No item discloses data or uploads entries, so the severity class is unchanged: integrity and availability only, plus spurious tamper reports. The likelihood condition now applies to the whole task outliving the OAuth ceremony, and it is still low. The cost to fix is unchanged. **The acceptance stands**, with the same TODO marker.

## Recurring Issue Check (round 3)

### Functionality expert
- **Findings:**
  - R3: F1
  - R17: F1
  - R29: F2, F3
  - R42: F1
  - R49: F1
- **Checked OK:**
  - R1
  - R2 (see F4)
  - R19
  - R25
  - R31
  - R34
  - R35
  - R38
  - R39
- **N/A:** all other rules in R1–R57.

### Security expert
- **Findings:**
  - R29: P1, P3
  - R34: P2
  - R39: P2
  - R49: P1
- **Checked OK:**
  - R1
  - R3
  - R17
  - R19
  - R25
  - R35
  - R38: no in-family lost swap
  - R42
  - R48
  - R50
  - R51
  - RS4
- **N/A:** all other rules.

### Testing expert
- **Findings:**
  - R19: P4
  - R41: P2
  - RT1: P1
  - RT2: P2
  - RT7: P1
  - RT10: P3
- **Checked OK:**
  - R1
  - R2
  - R3
  - R4
  - R12
  - R16
  - R17
  - R29
  - R31
  - R34
  - R35
  - R38
  - R39
  - R42
  - R47
  - R49
  - R50
  - R52
  - R55
  - RT3
  - RT4
  - RT5
  - RT6
  - RT8
  - RT9
  - RT11
- **N/A:** all other rules.

---

# Review round 4
Date: 2026-12-05

## Changes from Previous Round
Plan v4 made these changes:
- The hooks lost their defaults, and coordinators are now built through a single factory.
- Residual (b) was rewritten.
- The remint gate was added (`markLocked`).
- Removal now goes through a per-path `removeFile` seam.
- An unreadable config now counts as "differs".

## Scope decision (user, 2026-12-05)
Round 4's heaviest findings sit inside round 3's own fix, the remint gate added for Sec-P2:
- **Func-G1 (Major):** the remint gate loses an idle-timeout race.
- **Sec-Q1:** QuickType re-registration while locked.

Memory feedback_rounds_that_seed_their_own_defects_mean_wrong_scope applies here. These findings belong to a same-session, locked-state defect class, not to the cross-session coexistence this branch fixes. The user agreed to split it out:
- The remint gate is removed from this branch.
- Locked-state invariants become SC7, which the next branch owns. That branch starts immediately after this one; it is not a parked issue.

## Findings and dispositions

| ID | Severity | Type | Disposition |
|---|---|---|---|
| Func-G1 | Major | design | Moved to SC7 (next branch). The remint gate was removed from C6 and AC6. |
| Sec-Q1 | Minor | design | Moved to SC7 (next branch). |
| Test-Q2 | Major | design | Moot: the gate was removed. The SC7 branch carries the requirement that the gate be tested in `ForegroundRefresh.run`/`AutoLockService`, not as a pure function only. |
| Test-Q1 | Major | design | Fixed. The production `removeIfPresent` is now named, used as the default AC1 fixture, and tested directly. |
| Sec-Q2 / Func-G2 | Minor | design | Fixed. `SessionRestorer.live` is now a named exception: it passes an explicit no-op hook with a comment. It was added to Files, and the forbidden pattern was widened to `ios/PasswdSSOApp/`. |
| Sec-Q3 | Minor | prose | Fixed. Residual (b): a stale task authenticates as Y for its whole lifetime, and C7 blocks only a pair from a different session. |
| Test-Q3 | Minor | prose | Fixed. C3 now reads "one defaulted parameter, one required". |
| Test-Q4 | Minor | prose | Fixed. Fixture-only files are listed. |

## Recurring Issue Check (round 4)

### Functionality expert
- **Findings:**
  - R3: G2
  - R38: G1
  - R42: G2
  - R49: G1
- **Checked OK:**
  - R1
  - R2
  - R17
  - R19
  - R25
  - R29
  - R31
  - R34
  - R35
  - R39
- **N/A:** all other rules.

### Security expert
- **Findings:**
  - R3: Q1
  - R17: Q2
  - R29: Q3
  - R39: Q1
  - R42: Q2
  - R49: Q3
- **Checked OK:**
  - R1
  - R19
  - R25
  - R34
  - R35
  - R38
  - R48
  - R50
  - R51
  - RS4
- **N/A:** all other rules.

### Testing expert
- **Findings:**
  - R3: Q2
  - R4: Q2
  - R19: Q4
  - R29: Q3
  - R41: Q2
  - RT5: Q1, Q2
  - RT9: Q1
  - RT10: Q1
- **Checked OK:**
  - R1
  - R2
  - R12
  - R16
  - R17
  - R31
  - R34
  - R35
  - R38 (with Q1)
  - R39
  - R42
  - R47
  - R49
  - R50
  - R52
  - R55
  - RT1
  - RT2
  - RT3
  - RT4
  - RT6
  - RT7
  - RT8
  - RT11
- **N/A:** all other rules.

---

# Review round 5
Date: 2026-12-05

## Changes from Previous Round
Plan v5 reflects the user's scope decision. The locked-state class moved to SC7, and the round-4 minor findings were fixed.

## Findings and dispositions

| ID | Severity | Type | Disposition |
|---|---|---|---|
| Func | — | — | No findings. |
| Test-R1 | Minor | prose | Fixed: the AC8 "same URL does not wipe" case is back under AC8. |
| Sec-R1 | Minor | prose | Fixed: the Docs item now also corrects the in-code lock comments in `AutoLockService.swift` and `RootView.swift`. |
| Sec-R2 | Minor | design (forbidden-pattern spelling) | Fixed: the forbidden pattern now uses the enumeration's `AuthCoordinator(` / `.init(` spelling. |

## Exit
Round 5 returned no Critical or Major findings, and every Minor finding is resolved in the plan file. No findings were carried forward. All contracts C1–C8 are locked. Phase 1 is complete.

## Recurring Issue Check (round 5)
- **Functionality:**
  - checked-OK: R1–R3, R17, R19, R25, R29, R31, R34, R35, R38, R39, R42, R49
  - every other rule: N/A
- **Security:**
  - findings: R29 (R1), R47 (R2)
  - checked-OK: R1, R3, R17, R19, R25, R34, R35, R38, R42, R48–R51, RS4
  - R39: deferred to SC7
  - every other rule: N/A
- **Testing:**
  - findings: R29 (R1)
  - checked-OK: R1–R4, R12, R16, R17, R19, R31, R34, R35, R38, R39, R41, R42, R47, R49, R50, R52, R55, RT1–RT11
  - every other rule: N/A

---

# Phase 2 — verification
Date: 2026-12-05

## Build and full suite (AC9)
- `xcodegen generate`, then the `ios-ci` command (`xcodebuild -project ios/PasswdSSO.xcodeproj -scheme PasswdSSOApp -configuration Debug test`) on an iPhone 17 Pro simulator, Xcode 26: **943 tests, 0 failures**. Swift 6 with `SWIFT_STRICT_CONCURRENCY: complete` reported no diagnostics on the changed files, including the spots flagged in advance (the `HostTokenStore` static lock, `VaultSessionContext` in `PasswdSSOAppApp.init`, the `RootView` closures, the `@MainActor` `persist`, the generic `attempt`, the `completeSignIn` exchange closure, the `VaultMaterialFixture` bindings).
- Repo gate: see deviation D15.

## Red proofs (scratch copies of `ios/`; real source untouched)

| # | Mutation | Tests that turned red |
|---|---|---|
| 1 | Delete the `do { try localVaultMaterial.wipe() } catch { … }` block in `completeSignIn` | `AuthCoordinatorSignInWipeTests`: `testFirstUnlockAfterSignIn_isPassphraseOnly` (C5), `testCompleteSignIn_wipesBeforeSavingTokens`, `testCompleteSignIn_wipeFailsAtLastStep_storeFailedAndOldTokensKept` |
| 2 | Insert `if firstError == nil { return }` right after the cache step of `LocalVaultMaterial.wipe` | `LocalVaultMaterialTests`: `testWipe_removesEveryItem`, `testWipe_deletesInContractOrder`, `testWipe_rollbackFlagRemoveFails_otherStepsRunAndErrorRethrown`; plus the two `AuthCoordinatorSignInWipeTests` wipe cells |
| 3 | Remove `onVaultContextEnded()` from `signOut` | `AutoLockServiceTests`: `testSignOut_endsVaultContext`, `testIdleTimeoutLogout_endsVaultContext` |
| 4 | Replace the compare-and-set guard in `HostTokenStore.saveTokens(…replacingRefresh:)` with `_ = try loadRefresh()` | `HostTokenStoreCompareAndSetTests`: changed, nil, two-instances cells; `MobileAPIClientRefreshSwapTests`: new-sign-in and sign-out during refresh |

## Self-R-check (Step 2-5)
- Security: No findings.
- Functionality: R39 Major (in-flight top-up after `end()`), R29 Minor (plan C7 reason).
- Testing: R39 Minor (QuickType identities survive a re-sign-in), RT7 Minor (vacuous rollback-flag assertion in two AC8 cells).
- Dispositions: deviation log, section "Phase 2 self-R-check dispositions".

## Red proofs for the Phase 3 round 1 tests

| # | Mutation | Tests that turned red |
|---|---|---|
| 5 | Add a third `AuthCoordinator(` construction in `AutoLockService.swift` | `SignInCoordinatorSourceScanTests.testAuthCoordinatorIsConstructedOnlyAtTheTwoRecordedSites` |
| 6 | `BridgeKeyStore.delete` stops at the first failing item | `LocalVaultMaterialTests.testWipe_bridgeKeyDeleteFails_otherStepsRunAndErrorRethrown` |
| 7 | `AppGroupContainer.cacheFileURL(in:)` points outside `vault/` | `testWipe_removesTheFlagTheWriterPutInTheSharedVaultDirectory` (plus every cell that seeds the cache) |
| 8 | `TeamDirectoryStore.clear` does nothing | `testWipe_realTeamDirectoryStore_removesItsFile` |
| 9 | `FaviconLoader.clearDiskCache` does nothing | `FaviconLoaderTests.testClearDiskCacheWithoutALoader_removesDiskDirectory`, `testClearCacheRemovesDiskDirectory` |

## Red proofs for the Phase 3 round 2 tests

| # | Mutation | Tests that turned red |
|---|---|---|
| 7 (re-run) | `AppGroupContainer.cacheFileURL(in:)` points outside `vault/` | `testVaultDirectoryIsTheCacheFilesParent` (plus every cell that seeds the cache) |
| 10 | In `clearSessionCache`'s no-loader branch, skip the disk clear | `FaviconLoaderTests.testClearSessionCacheWithoutALoader_removesDiskDirectory` |
| 11 | `makeSignInCoordinator` passes a hook that does not call `context.end()` | `SignInCoordinatorSourceScanTests.testRootViewConstructionIsInsideMakeSignInCoordinator` |

## Red proofs for the Phase 3 round 3 tests

| # | Mutation | Tests that turned red |
|---|---|---|
| 12 | `clearCache` no longer calls `urlCache.removeAllCachedResponses()` | `FaviconLoaderTests.testClearCacheRemovesMemoryEntries`, `testClearSessionCacheWithALoader_removesItsMemoryEntries` |
| 13 | `clearSessionCache`'s loader branch only clears the disk | `testClearSessionCacheWithALoader_removesItsMemoryEntries` |
