import Foundation
import Shared

/// Manages auto-lock and manual lock for the host app.
/// `LockStateReducer` contains the pure logic; this class owns the live timer.
@Observable @MainActor public final class AutoLockService {
  /// Why a full sign-out happened — drives where the app routes afterward.
  public enum LogoutReason: Sendable, Equatable {
    case manual       // explicit "Sign Out" — offer the URL screen (change-server path)
    case idleTimeout  // logout-on-timeout — skip the URL screen, go straight to sign-in
  }

  public enum State: Sendable, Equatable {
    case unlocked
    case locked                          // idle lock / manual Lock — tokens kept, re-unlock with passphrase
    case loggedOut(reason: LogoutReason) // tokens cleared, must sign in again
  }

  public private(set) var state: State = .locked
  public var autoLockMinutes: Int {
    get { _autoLockMinutes }
    // Ceiling is the shared max (24h), NOT 60: a tenant policy may enforce a
    // longer interval than the user picker offers, and it must not be truncated.
    set { _autoLockMinutes = max(AutoLockLimits.floorMinutes, min(AutoLockLimits.maxMinutes, newValue)) }
  }

  private var _autoLockMinutes: Int = 15

  /// What the idle timeout does at the boundary: lock (keep tokens/cache) or
  /// logout (full sign-out). Applied from AppSettingsStore at each unlock.
  /// Internal (not public) because VaultTimeoutAction is an app-level type.
  var timeoutAction: VaultTimeoutAction = .lock

  /// Tenant-enforced override (plan C10): when true, the idle timeout always
  /// signs out regardless of `timeoutAction`. Applied from AppSettingsStore at
  /// each unlock, mirroring how `autoLockMinutes` is set to the tenant-effective
  /// value — `timeoutAction` itself is left untouched so the user's own
  /// preference survives the policy being lifted later.
  var requireLogoutOnTimeout: Bool = false

  /// The action actually applied at the idle boundary: the tenant override when
  /// enforced, else the user's local `timeoutAction`.
  private var effectiveTimeoutAction: VaultTimeoutAction {
    requireLogoutOnTimeout ? .logout : timeoutAction
  }
  private var lastActivityAt: Date = Date()
  private var timer: Foundation.Timer?
  private let reducer: LockStateReducer
  private let clock: Clock
  private let tokenStore: HostTokenStore
  private let uploadTokenStore: UploadTokenStore
  private let localVaultMaterial: LocalVaultMaterial
  private let faviconCacheClearing: () -> Void
  private let passkeyRequirement: PasskeyRequirementStore
  /// Ends the app shell's in-memory vault session on sign-out (not on lock).
  private let onVaultContextEnded: @MainActor () -> Void
  /// The session's lock gate, closed first by `lock()` and `signOut`.
  private let lockGate: VaultLockGate

  /// `localVaultMaterial` nil = the material over the given stores and
  /// `cacheURL`; the app passes `.production()`. When it is non-nil,
  /// `bridgeKeyStore`, `wrappedKeyStore`, `teamDirectoryStore` and `cacheURL` are
  /// unused: sign-out wipes only what the material names.
  public init(
    reducer: LockStateReducer = LockStateReducer(),
    clock: Clock = SystemClock(),
    bridgeKeyStore: BridgeKeyStore,
    wrappedKeyStore: any WrappedKeyStore,
    teamDirectoryStore: any TeamDirectoryStoring = TeamDirectoryStore(),
    tokenStore: HostTokenStore,
    uploadTokenStore: UploadTokenStore = UploadTokenStore(),
    cacheURL: URL,
    faviconCacheClearing: @escaping () -> Void = { FaviconLoader.clearSessionCache() },
    passkeyRequirement: PasskeyRequirementStore = PasskeyRequirementStore(),
    localVaultMaterial: LocalVaultMaterial? = nil,
    lockGate: VaultLockGate,
    onVaultContextEnded: @escaping @MainActor () -> Void
  ) {
    self.reducer = reducer
    self.clock = clock
    self.tokenStore = tokenStore
    self.uploadTokenStore = uploadTokenStore
    self.localVaultMaterial = localVaultMaterial ?? LocalVaultMaterial(
      bridgeKeyStore: bridgeKeyStore,
      wrappedKeyStore: wrappedKeyStore,
      teamDirectoryStore: teamDirectoryStore,
      uploadTokenStore: uploadTokenStore,
      cacheFileURL: { cacheURL },
      removeFile: { try LocalVaultMaterial.removeIfPresent($0) }
    )
    self.faviconCacheClearing = faviconCacheClearing
    self.passkeyRequirement = passkeyRequirement
    self.onVaultContextEnded = onVaultContextEnded
    self.lockGate = lockGate
  }

  /// Record user interaction — resets the idle timer. The next `tick()` reads
  /// the updated `lastActivityAt`; no state change is needed here.
  public func recordActivity() {
    lastActivityAt = clock.now
  }

  /// Start the 1-second tick timer. Call after unlock.
  public func startTimer() {
    stopTimer()
    lastActivityAt = clock.now
    state = .unlocked
    timer = Foundation.Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      Task { @MainActor [weak self] in
        self?.tick()
      }
    }
  }

  /// Stop the timer without locking.
  public func stopTimer() {
    timer?.invalidate()
    timer = nil
  }

  /// Lock the vault UI. Keeps bridge_key (biometric re-unlock), the cache, the
  /// wrapped blobs, and the app shell's in-memory vault session — the locked
  /// state's AutoFill cache top-up runs from that session. The AutoFill upload
  /// token is cleared (plan C6): a locked vault must not leave a spendable write
  /// token in the shared Keychain. The gate closes first, so a mint or identity
  /// registration still in flight refuses its write instead of landing after
  /// this clear.
  public func lock() {
    lockGate.markLocked()
    stopTimer()
    try? uploadTokenStore.clear()
    state = .locked
  }

  /// Full sign-out: wipe the persisted vault material, end the in-memory vault
  /// session, lock, delete tokens. Ends in `.loggedOut` (not `.locked`) so the app
  /// routes to sign-in rather than the passphrase re-unlock screen (which has no
  /// token to re-unlock with). Best-effort throughout: it must always reach
  /// `.loggedOut`, and the next sign-in wipes again, fail-closed.
  public func signOut(reason: LogoutReason = .manual) {
    // Before the wipe: a mint in flight must not stage a token between the
    // wipe and the `lock()` below.
    lockGate.markLocked()
    try? localVaultMaterial.wipe()
    onVaultContextEnded()
    lock()
    try? tokenStore.deleteAll()
    faviconCacheClearing()
    // The refusal belonged to this account's session; the next sign-in (maybe
    // another account or server) learns its own state from the server.
    passkeyRequirement.clear()
    state = .loggedOut(reason: reason)
  }

  // MARK: - Private

  // internal (not private) so tests can drive the elapsed-lock path deterministically.
  func tick() {
    guard state == .unlocked else { return }
    let elapsed = clock.now.timeIntervalSince(lastActivityAt)
    if elapsed >= Double(_autoLockMinutes * 60) {
      switch effectiveTimeoutAction {
      case .lock: lock()
      case .logout: signOut(reason: .idleTimeout)
      }
    }
  }
}
