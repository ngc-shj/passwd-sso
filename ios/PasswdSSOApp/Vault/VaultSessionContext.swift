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
///
/// It also owns the app's one `VaultLockGate`: `set` opens it, `end` and
/// `AutoLockService.lock()` / `signOut` close it. The session outliving a lock
/// is what lets the cache top-up run; the gate is what keeps that top-up from
/// staging an upload token or registering identities while locked.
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

  /// Nonisolated so the BGTask reads it without hopping to the main actor.
  nonisolated let lockGate = VaultLockGate()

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

  /// Runs once per completed unlock: opens the gate, then starts the unlock-time
  /// upload-token mint. The returned task is that mint (nil without a
  /// refresher); the unlock does not wait for it. `set` is synchronous on the
  /// main actor, so the task cannot start before the gate is open.
  @discardableResult
  func set(
    syncService: HostSyncService,
    drain: RollbackFlagDrain,
    vaultKey: SymmetricKey,
    userId: String,
    tokenRefresher: AutofillTokenRefresher?,
    cacheKey: SymmetricKey?
  ) -> Task<Void, Never>? {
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
    lockGate.markUnlocked()
    guard let tokenRefresher else { return nil }
    return Task { await tokenRefresher.refresh() }
  }

  func snapshot() -> Snapshot? {
    current
  }

  func end() {
    lockGate.markLocked()
    current = nil
    backgroundSyncContext.clear()
    faviconCacheClearing()
  }
}
