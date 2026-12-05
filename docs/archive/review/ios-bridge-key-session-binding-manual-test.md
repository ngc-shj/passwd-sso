# Manual Test Artifact: iOS bridge-key session binding

Branch: `fix/ios-bridge-key-session-binding`
Plan: `ios-bridge-key-session-binding-plan.md`
Tier: R35 Tier-2 (session / vault-key lifecycle) — the Adversarial scenarios section applies.

XCTest covers the wipe order, fail-closed paths, and the in-memory context
(AC1–AC8). What it cannot reach (plan E2/E3): the real `.biometryCurrentSet`
Keychain ACL, `ASWebAuthenticationSession`, the AutoFill extension against a
real host, and a second account on one server. Every case below is
`blocked-deferred` until it is run on a physical device.

Device run 2026-12-06 (iPhone, build of `fix/ios-locked-state-invariants`, which contains this branch): (a) and (b) passed. The other cases are still pending.

## Pre-conditions

1. A physical iPhone (iOS 17+) with Face ID enrolled. The simulator cannot
   evaluate the biometric ACL.
2. The self-hosted dev server, reachable from the device, with **two** accounts
   X and Y on the same tenant. Both have a vault set up with different
   passphrases and at least one LOGIN entry each, with distinguishable titles.
3. AutoFill enabled: Settings → General → AutoFill & Passwords → passwd-sso.
4. Access to the server log (or the audit log in the web UI) to observe
   `/api/mobile/*` calls for case (f).
5. Two builds:
   - **Base build**: `main` at the commit this branch forked from (for M0 only).
   - **Fix build**: this branch.
6. Signed in as X with Face ID unlock enabled (unlock once with the passphrase,
   accept the Face ID prompt).

## M0 — Hypothesis check on the base build (run before the fix)

Decides plan SC3 (whether entries corrupted by a past account switch exist).

| Step | Action | Record |
|------|--------|--------|
| 1 | Base build, signed in as X, vault unlocked once with Face ID enabled. Lock the vault. | |
| 2 | On the lock screen tap **Sign in again** and complete sign-in as **Y**. | Does the app ask for a passphrase, or offer Face ID? |
| 3 | Unlock with Face ID if offered. | Which entries are listed — X's, Y's, none, or "cannot decrypt"? |
| 4 | Create a new LOGIN entry titled `M0-probe`. | Did the save succeed? |
| 5 | Sign in to the web as Y and open the vault. | Is `M0-probe` listed? Does it decrypt? |

Expected (if the hypothesis holds): step 3 unlocks with X's key, Y's entries
fail to decrypt, and `M0-probe` lands in Y's account but cannot be decrypted by
Y. Record the actual result; if confirmed, measure whether such entries exist
in production before closing SC3.

Rollback: delete `M0-probe` from Y's account on the web (or reset Y's test
vault), sign out on the device, and install the fix build.

## Cases on the fix build

| # | Scenario | Steps | Expected | Actual | Pass/Fail |
|---|----------|-------|----------|--------|-----------|
| a | Lock keeps biometric re-unlock and AutoFill (R5) | Signed in as X, unlocked. Lock from the vault screen. Unlock with Face ID. Lock again and leave the app backgrounded for longer than the cache top-up interval (≥ 20 min), then AutoFill a login in Safari. | Face ID unlocks without a passphrase. AutoFill lists and fills X's entry while the app is locked. | As expected (device, 2026-12-06) | Pass |
| b | Re-sign-in, same account | On the lock screen tap **Sign in again**, sign in as X. | The vault screen shows the passphrase form only (no Face ID button, no stale biometric error banner). After the passphrase unlock, lock and unlock again: Face ID works. | As expected (device, 2026-12-06) | Pass |
| c | Re-sign-in, different account | Lock. **Sign in again** as Y. | Passphrase form only. X's passphrase fails; Y's passphrase opens **Y's** entries. No X entry is visible in the list, search, or AutoFill (QuickType: see A1). | | |
| d | Failed sign-in keeps material (R2) | Signed in as X with Face ID set up. Lock. **Sign in again**, then (1) cancel the web sheet; repeat with (2) airplane mode on so the exchange fails. After each, force-quit and relaunch the app. | The sign-in shows its error and stays on the sign-in screen. After relaunch, Face ID unlocks X's cached vault (offline within the 1 h / 24 h freshness window). Accepted trade-off: AutoFill top-up and favicons are paused until the next unlock. | | |
| e | AutoFill right after a re-sign-in | Do (b) up to the sign-in, but before entering the passphrase open Safari and invoke AutoFill. | AutoFill shows its "unlock in the app" state and fills nothing. After the passphrase unlock in the app, AutoFill works. | | |
| f | No sync/remint without a context (Sec-N3) | Three runs: right after a sign-in (before the passphrase), right after **Sign Out**, right after a server URL change. In each, background the app for a minute and bring it to the foreground. | The server log shows no `/api/mobile/*` sync or upload-token remint calls from the device until a passphrase unlock. | | |
| g | Server URL change | Signed in to server A with AutoFill working. Sign out, then on the setup screen enter server B (or trigger the server-identity-changed screen and enter a different URL). Do not sign in yet. Invoke AutoFill in Safari for a site that has an entry on A. | AutoFill offers nothing from server A. QuickType suggestions for A's entries are gone. | | |
| h | Server-side session death | Three runs, each starting signed in as X with Face ID working: (1) an admin revokes X's sessions on the web; (2) X changes the passphrase on the web; (3) an admin resets X's vault. In each, return to the app and trigger a sync (pull to refresh). | The app routes to sign-in. After signing in again, the passphrase is required (the new one for (2); vault setup for (3)). Face ID is not offered first. | | |

## Adversarial scenarios

| # | Scenario | Steps | Expected | Actual | Pass/Fail |
|---|----------|-------|----------|--------|-----------|
| A1 | Shared device, second user tries Face ID after switching | Device owner X has Face ID enrolled. Y takes the device and uses **Sign in again** with Y's credentials. | No path reaches X's vault key: the vault screen offers no Face ID unlock, and AutoFill offers no X entry. QuickType suggestions (username + host only) re-registered by a locked-state top-up may still show X until Y's first sync; that is the SC7 class, fixed by `fix/ios-locked-state-invariants` — record it, it is not a failure of this branch. | | |
| A2 | Crash between wipe and token save | Run (c) under Xcode; break in `AuthCoordinator.completeSignIn` after `localVaultMaterial.wipe()` returns and before `saveTokens`; kill the app. Relaunch. | The app still holds X's tokens but no vault material: it lands on the passphrase form (or sign-in), never a Face ID unlock of X's vault. | | |
| A3 | Stale refresh overwriting a new session | Signed in as X with an expired access token (wait past its expiry, or shorten it on the dev server). Background the app so a refresh starts, then immediately **Sign in again** as Y. | After the sign-in completes, the app is signed in as Y. No later request runs as X (server log shows only Y's token family after the sign-in). | | |

## Rollback

The change is client-only (R6). To roll back, install the previous build. No
server state or encryption format changed; any on-device material the fix
wiped is re-created by the next passphrase unlock.
