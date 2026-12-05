import CryptoKit
import Shared
import SwiftUI

@main
struct PasswdSSOAppApp: App {
  // The OAuth sign-in callback (passwd-sso:// custom scheme) is captured
  // directly by ASWebAuthenticationSession inside AuthCoordinator, so the app
  // shell does not need to forward any incoming URLs.

  private let backgroundSyncContext: BackgroundSyncContext
  /// The unlocked vault's in-memory session (keys, sync service, drain, token
  /// refresher), shared with RootView so sign-in / sign-out / server change can
  /// end it.
  private let vaultSessionContext: VaultSessionContext

  @Environment(\.scenePhase) private var scenePhase
  @AppStorage("appTheme", store: .appGroup) private var theme: AppTheme = .system

  init() {
    // Apply the persisted display-language override before any view renders so
    // String(localized:) / Text("…") resolve to the chosen language from launch.
    AppSettingsStore().applyAppLanguage()

    let context = BackgroundSyncContext()
    backgroundSyncContext = context
    let sessionContext = VaultSessionContext(
      backgroundSyncContext: context,
      faviconCacheClearing: { FaviconLoader.clearSessionCache() }
    )
    vaultSessionContext = sessionContext

    // BGTaskScheduler mandates registering the launch handler before the app
    // finishes launching; the sync state arrives later via onVaultReady.
    BackgroundSyncTask.register(
      syncService: { context.currentSyncService() },
      vaultKey: { context.currentVaultKey() },
      userId: { context.currentUserId() },
      cacheKey: { context.currentCacheKey() },
      lockGate: sessionContext.lockGate
    )
  }

  var body: some Scene {
    WindowGroup {
      ZStack {
        RootView(
          onVaultReady: { syncService, drain, vaultKey, userId, tokenRefresher, cacheKey in
            vaultSessionContext.set(
              syncService: syncService, drain: drain, vaultKey: vaultKey, userId: userId,
              tokenRefresher: tokenRefresher, cacheKey: cacheKey
            )
            BackgroundSyncTask.scheduleNext()
          },
          vaultSessionContext: vaultSessionContext
        )

        // App-Switcher snapshot blur: overlay when scene is .inactive (the transition
        // used by the App Switcher). Using .inactive rather than .background because iOS
        // takes the snapshot during the .inactive phase — .background fires too late.
        if scenePhase != .active {
          Rectangle()
            .background(.ultraThinMaterial)
            .ignoresSafeArea()
        }
      }
      // Identity register/clear are fire-and-forget Tasks. On scene thrash the
      // `.active` re-sync+register is the last writer once the app settles
      // foreground, so any transient inconsistency self-heals; the `.background`
      // clear is the privacy boundary (the blur overlay covers `.inactive`).
      .onChange(of: scenePhase) { _, newPhase in
        switch newPhase {
        case .active:
          // Per plan §"Foreground sync (primary path)": drain flags then re-sync.
          // The extension may have recorded (or cleared) a passkey refusal
          // while we were away — re-read it before the gate decides.
          PasskeyRequirementMonitor.shared.refresh()
          Task {
            // No session (never unlocked, or ended at sign-out / sign-in /
            // server change) → nothing to refresh until the next unlock.
            guard let session = vaultSessionContext.snapshot() else { return }
            // The live gate: a lock during this refresh refuses the re-mint's
            // save and the identity registration.
            let gate = vaultSessionContext.lockGate
            let vaultKey = session.vaultKey
            let refresher = session.tokenRefresher
            let drain = session.drain
            let syncService = session.syncService
            let userId = session.userId
            let cacheKey = session.cacheKey
            await ForegroundRefresh.run(
              passkeyRequirement: PasskeyRequirementStore(),
              drain: {
                // Rollback flags written by the AutoFill extension.
                await drain.drainPendingFlags(vaultKey: vaultKey)
              },
              remint: {
                await refresher?.refresh()
              },
              sync: {
                let report = try await syncService.runSync(
                  vaultKey: vaultKey, userId: userId, cacheKey: cacheKey)
                // Re-register QuickType identities for the freshly-synced set
                // (personal + team via cacheKey-unwrapped team keys).
                if let cacheData = report.cacheData {
                  await refreshCredentialIdentities(
                    from: cacheData, vaultKey: vaultKey, userId: userId,
                    cacheKey: cacheKey, wrappedKeyStore: AppGroupWrappedKeyStore(),
                    lockGate: gate
                  )
                }
              }
            )
          }
        case .background:
          // Do NOT clear credential identities on background. Using a passkey
          // requires leaving passwd-sso for the relying-party app (e.g. Safari),
          // which backgrounds us — clearing here unregistered the passkey before
          // the ceremony reached it, so iOS fell back to the non-interactive
          // prepareCredentialList path where the biometric bridge_key read is
          // disallowed (errSecInteractionNotAllowed / -25308 → "Vault is Locked").
          // Identities are non-secret metadata (the fill is still biometric-gated
          // in the extension); they are cleared on vault lock / sign-out (RootView)
          // and at launch (crash recovery), which is the real privacy boundary.
          //
          // Refresh the pending BGTask request so the 15-min cache top-up window
          // starts from the moment we actually went to background. Only while a
          // vault session exists (locked or not) — the BGTask has nothing to
          // sync without one.
          if backgroundSyncContext.currentVaultKey() != nil {
            BackgroundSyncTask.scheduleNext()
          }
        case .inactive:
          break
        @unknown default:
          break
        }
      }
      .preferredColorScheme(theme.colorScheme)
      .task {
        // Launch invariant: a crash/reboot can strand identities in the OS store
        // (it survives termination). Clear at launch so "vault locked ⇒ no inline
        // suggestions" holds; they repopulate only after a successful unlock+sync.
        await CredentialIdentityRegistrar().clear()
      }
    }
  }
}
