# Manual Test Artifact: iOS locked-state invariants

Branch: `fix/ios-locked-state-invariants`
Plan: `ios-locked-state-invariants-plan.md`
Tier: R35 Tier-2 (session lifecycle, AutoFill write token). The Adversarial scenarios section applies.

XCTest covers the gate, the four identity writers and the token staging against fakes (C4). What it cannot reach:
- `ASCredentialIdentityStore` and the real shared Keychain group (V2).
- The idle-timeout race, which needs the app suspended past the auto-lock interval (V3).

Every case below is `blocked-deferred` until it is run on a device.

Device run 2026-12-06 (iPhone): M1 and M7 passed. The other cases are still pending.

## Pre-conditions

1. A physical iPhone (iOS 17+), or a simulator for M4 only.
2. Signed in to the dev server with entries that have URLs and usernames. At least one site on the server supports passkey registration.
3. AutoFill enabled: Settings → General → AutoFill & Passwords → passwd-sso.
4. Know where QuickType suggestions appear: the bar above the keyboard on a login field in Safari.

## Cases

| # | Scenario | Steps | Expected | Actual | Pass/Fail |
|---|----------|-------|----------|--------|-----------|
| M1 | Manual lock | Unlock. Tap **Lock**. Background the app, then foreground it. Open Safari and tap a login field. Then start a passkey registration on a site. | No QuickType suggestion. The passkey registration falls through to iCloud Keychain, because no upload token is staged. | As expected (device, 2026-12-06) | Pass |
| M2 | Idle-timeout lock (smoke only) | Set auto-lock to 1 min. Unlock. Background the app for 2 min, then foreground it. Open Safari and tap a login field. | The vault locks on return, and afterwards there are no suggestions. A pass does not show that the race is closed (V3); the unit tests do. | | |
| M3 | Unlocked behaviour unchanged | Unlock. Background, then foreground. Tap a login field in Safari. A few seconds after an unlock, create a passkey from Safari. | Suggestions appear. The passkey uploads; the unlock-time mint is no longer awaited, and a later remint save is harmless. | | |
| M4 | BGTask while locked | Lock. In the debugger, run `e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateLaunchForTaskWithIdentifier:@"<task id>"]`. Then open AutoFill from the key icon in Safari. | After Face ID, the extension shows the newest entry. No QuickType suggestion appears. | | |
| M5 | Lock during post-save sync | Create an entry and tap **Lock** immediately, while the post-save sync runs. | No suggestion afterwards. | | |
| M7 | Unlock path registers by itself | Kill the app. Launch it and unlock, then switch straight to Safari without returning to passwd-sso. Tap a login field. | Suggestions appear. `.background` keeps identities and no foreground refresh ran, so only the unlock-path registration can have produced them. This catches a reorder of `onVaultReady` (which opens the gate) after the registration — it fails closed silently, and M3's background/foreground cycle would hide it. Pair with M1 (locked: none). | As expected (device, 2026-12-06) | Pass |
| M6 | Unlocked save registers | Unlocked, create or edit an entry. Tap a login field for it in Safari without a background/foreground cycle. | Its suggestion appears. This catches a dropped `VaultListView` `.onAppear` gate assignment, which fails closed silently. | | |

## Adversarial scenarios

| # | Scenario | Steps | Expected | Actual | Pass/Fail |
|---|----------|-------|----------|--------|-----------|
| A1 | Phone holder after an auto-lock | Device unlocked, vault unlocked. Leave it past the auto-lock interval, then hand it to someone else. They open Safari on a site the user has an entry for. | No QuickType suggestion reveals the username or the site. AutoFill asks for Face ID. | | |
| A2 | Re-sign-in carries no previous account's suggestions | Account X is unlocked. Tap **Lock**, then **Sign in again** as Y. Before unlocking, open Safari on X's site. | No suggestion for X. This closes the QuickType half of `ios-bridge-key-session-binding` A1. | | |

## Rollback

Client-only change. Install the previous build. No server state or storage format changed.
