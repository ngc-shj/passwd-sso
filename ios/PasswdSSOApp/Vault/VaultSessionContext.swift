import CryptoKit
import Foundation
import Shared

/// The app shell's in-memory vault session: what `onVaultReady` hands over after
/// an unlock (vault key, cache key, sync service, drain, token refresher) and the
/// `BackgroundSyncContext` the BGTask reads. The foreground refresh and the BGTask
/// run from it while it exists — including while the vault is locked, so the
/// AutoFill cache top-up keeps going (lock does not end it).
///
/// `end()` drops all of it. It runs when the session's identity can change:
/// sign-out, the start of a sign-in, and a server change — never on lock.
@MainActor
final class VaultSessionContext {
  struct Snapshot: Sendable {
    let syncService: HostSyncService
    let drain: RollbackFlagDrain
    let vaultKey: SymmetricKey
    let userId: String
    let tokenRefresher: AutofillTokenRefresher?
    let cacheKey: SymmetricKey?
  }

  private let backgroundSyncContext: BackgroundSyncContext
  private let faviconCacheClearing: @MainActor () -> Void
  private var current: Snapshot?

  init(
    backgroundSyncContext: BackgroundSyncContext,
    faviconCacheClearing: @escaping @MainActor () -> Void
  ) {
    self.backgroundSyncContext = backgroundSyncContext
    self.faviconCacheClearing = faviconCacheClearing
  }

  func set(
    syncService: HostSyncService,
    drain: RollbackFlagDrain,
    vaultKey: SymmetricKey,
    userId: String,
    tokenRefresher: AutofillTokenRefresher?,
    cacheKey: SymmetricKey?
  ) {
    current = Snapshot(
      syncService: syncService,
      drain: drain,
      vaultKey: vaultKey,
      userId: userId,
      tokenRefresher: tokenRefresher,
      cacheKey: cacheKey
    )
    backgroundSyncContext.update(
      syncService: syncService, vaultKey: vaultKey, userId: userId, cacheKey: cacheKey
    )
  }

  func snapshot() -> Snapshot? {
    current
  }

  func end() {
    current = nil
    backgroundSyncContext.clear()
    faviconCacheClearing()
  }
}
