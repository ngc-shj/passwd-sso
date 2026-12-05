import BackgroundTasks
import CryptoKit
import Foundation
import Shared

/// BGTaskScheduler glue for the best-effort 15-min cache top-up. It runs only
/// while a vault session context exists (from a passphrase/Face ID unlock until
/// sign-out, a new sign-in, or a server change) — lock keeps that context.
/// NOT unit-tested (Apple does not expose _simulateLaunchForTaskWithIdentifier to XCTest).
/// Manual exercise: see docs/archive/review/ios-autofill-mvp-manual-test.md §"BGTaskScheduler".
public enum BackgroundSyncTask {
  public static let identifier = "com.passwd-sso.cache-sync"

  /// Register on app launch. Must be called before the app finishes launching
  /// (PasswdSSOAppApp.init — once per process), which is long before a vault
  /// unlock exists, so all state is resolved lazily at task-launch time.
  /// `lockGate` is the session's live gate (never a snapshot): the sync runs
  /// while locked, the identity registration does not.
  public static func register(
    syncService: @Sendable @escaping () -> HostSyncService?,
    vaultKey: @Sendable @escaping () -> SymmetricKey?,
    userId: @Sendable @escaping () -> String?,
    cacheKey: @Sendable @escaping () -> SymmetricKey? = { nil },
    lockGate: VaultLockGate
  ) {
    let runner = BackgroundSyncRunner(
      syncService: syncService, vaultKey: vaultKey, userId: userId, cacheKey: cacheKey,
      lockGate: lockGate)
    BGTaskScheduler.shared.register(
      forTaskWithIdentifier: identifier,
      using: nil,
      launchHandler: runner.run(task:)
    )
  }

  /// Schedule the next background task request (~15 min from now). Best-effort.
  public static func scheduleNext() {
    let request = BGProcessingTaskRequest(identifier: identifier)
    request.requiresNetworkConnectivity = true
    request.requiresExternalPower = false
    request.earliestBeginDate = Date().addingTimeInterval(15 * 60)
    try? BGTaskScheduler.shared.submit(request)
  }
}

// MARK: - Context bridge

/// Mutable bridge between the SwiftUI app state and the BGTask launch handler.
/// BGTaskScheduler requires the handler to be registered before the app
/// finishes launching — long before a vault unlock can produce the sync
/// service and key — so the handler reads through this holder lazily.
public final class BackgroundSyncContext: @unchecked Sendable {
  private let lock = NSLock()
  private var syncService: HostSyncService?
  private var vaultKey: SymmetricKey?
  private var userId: String?
  private var cacheKey: SymmetricKey?

  public init() {}

  public func update(
    syncService: HostSyncService, vaultKey: SymmetricKey, userId: String, cacheKey: SymmetricKey? = nil
  ) {
    lock.lock()
    defer { lock.unlock() }
    self.syncService = syncService
    self.vaultKey = vaultKey
    self.userId = userId
    self.cacheKey = cacheKey
  }

  /// Forget the session's sync state — the next BGTask finds no context and
  /// neither syncs nor reschedules.
  public func clear() {
    lock.lock()
    defer { lock.unlock() }
    syncService = nil
    vaultKey = nil
    userId = nil
    cacheKey = nil
  }

  public func currentCacheKey() -> SymmetricKey? {
    lock.lock()
    defer { lock.unlock() }
    return cacheKey
  }

  public func currentSyncService() -> HostSyncService? {
    lock.lock()
    defer { lock.unlock() }
    return syncService
  }

  public func currentVaultKey() -> SymmetricKey? {
    lock.lock()
    defer { lock.unlock() }
    return vaultKey
  }

  public func currentUserId() -> String? {
    lock.lock()
    defer { lock.unlock() }
    return userId
  }
}

// MARK: - Runner (Sendable wrapper)

/// Wraps the sync-service call in a type that can cross concurrency domains.
final class BackgroundSyncRunner: @unchecked Sendable {
  private let syncService: @Sendable () -> HostSyncService?
  private let vaultKey: @Sendable () -> SymmetricKey?
  private let userId: @Sendable () -> String?
  private let cacheKey: @Sendable () -> SymmetricKey?
  private let lockGate: VaultLockGate

  init(
    syncService: @Sendable @escaping () -> HostSyncService?,
    vaultKey: @Sendable @escaping () -> SymmetricKey?,
    userId: @Sendable @escaping () -> String?,
    cacheKey: @Sendable @escaping () -> SymmetricKey? = { nil },
    lockGate: VaultLockGate
  ) {
    self.syncService = syncService
    self.vaultKey = vaultKey
    self.userId = userId
    self.cacheKey = cacheKey
    self.lockGate = lockGate
  }

  func run(task bgTask: BGTask) {
    // Box the BGTask so the detached closure can capture it safely.
    let box = TaskBox(task: bgTask)
    let serviceProvider = syncService
    let keyProvider = vaultKey
    let userIdProvider = userId
    let cacheKeyProvider = cacheKey
    let gate = lockGate
    Task {
      await runAsync(box: box, serviceProvider: serviceProvider, keyProvider: keyProvider, userIdProvider: userIdProvider, cacheKeyProvider: cacheKeyProvider, lockGate: gate)
    }
  }

  private func runAsync(
    box: TaskBox,
    serviceProvider: @Sendable () -> HostSyncService?,
    keyProvider: @Sendable () -> SymmetricKey?,
    userIdProvider: @Sendable () -> String?,
    cacheKeyProvider: @Sendable () -> SymmetricKey? = { nil },
    lockGate: VaultLockGate
  ) async {
    let context: (service: HostSyncService, key: SymmetricKey, uid: String)?
    if let service = serviceProvider(), let key = keyProvider(), let uid = userIdProvider() {
      context = (service, key, uid)
    } else {
      context = nil
    }
    let cacheKey = cacheKeyProvider()
    let attempt = await Self.attempt(
      passkeyRequirement: PasskeyRequirementStore(), context: context
    ) { context in
      try await Self.syncAndRegister(
        sync: {
          try await context.service.runSync(
            vaultKey: context.key, userId: context.uid, cacheKey: cacheKey
          ).cacheData
        },
        vaultKey: context.key, userId: context.uid, cacheKey: cacheKey,
        wrappedKeyStore: AppGroupWrappedKeyStore(), lockGate: lockGate,
        registrar: CredentialIdentityRegistrar())
    }
    box.task.setTaskCompleted(success: attempt.success)
    if attempt.reschedule {
      BackgroundSyncTask.scheduleNext()
    }
  }

  /// One background top-up: sync, then re-register QuickType identities so team
  /// entries appear after a background refresh (not only after returning to the
  /// foreground). Personal + team. The sync runs while locked — the AutoFill
  /// cache stays fresh — but the registration is refused by `lockGate`.
  static func syncAndRegister(
    sync: () async throws -> CacheData?,
    vaultKey: SymmetricKey,
    userId: String,
    cacheKey: SymmetricKey?,
    wrappedKeyStore: WrappedKeyStore,
    lockGate: VaultLockGate,
    registrar: CredentialIdentityRegistrar
  ) async throws {
    guard let cacheData = try await sync() else { return }
    await refreshCredentialIdentities(
      from: cacheData, vaultKey: vaultKey, userId: userId,
      cacheKey: cacheKey, wrappedKeyStore: wrappedKeyStore, lockGate: lockGate,
      registrar: registrar)
  }

  /// Result of one background sync attempt: whether the BGTask succeeded and
  /// whether to queue the next one.
  struct Attempt: Equatable {
    let success: Bool
    let reschedule: Bool
  }

  /// One background sync for the session's sync context. No context (no vault
  /// unlocked since launch, or the session ended at sign-out / sign-in / server
  /// change) neither syncs nor reschedules: only a passphrase unlock creates a
  /// context again, and `onVaultReady` schedules the next task itself.
  static func attempt<Context>(
    passkeyRequirement: PasskeyRequirementStore,
    context: Context?,
    sync: (Context) async throws -> Void
  ) async -> Attempt {
    guard let context else { return Attempt(success: false, reschedule: false) }
    return await attempt(passkeyRequirement: passkeyRequirement) { try await sync(context) }
  }

  /// One background sync, separated from BGTask so the retry decision is
  /// testable. Neither a dead session (authenticationRequired) nor a passkey
  /// refusal recovers by retrying, so neither reschedules; while a passkey
  /// refusal is recorded the sync is not even attempted (no request). The
  /// next foreground (`.background` → `scheduleNext`) queues a task again,
  /// which skips the same way until the user acts or a call succeeds.
  static func attempt(
    passkeyRequirement: PasskeyRequirementStore,
    sync: () async throws -> Void
  ) async -> Attempt {
    guard automaticServerCallsAllowed(store: passkeyRequirement) else {
      return Attempt(success: false, reschedule: false)
    }
    do {
      try await sync()
      return Attempt(success: true, reschedule: true)
    } catch MobileAPIError.authenticationRequired {
      return Attempt(success: false, reschedule: false)
    } catch MobileAPIError.passkeyRequired {
      return Attempt(success: false, reschedule: false)
    } catch {
      return Attempt(success: false, reschedule: true)
    }
  }
}

// MARK: - Box to wrap non-Sendable BGTask

private final class TaskBox: @unchecked Sendable {
  let task: BGTask
  init(task: BGTask) { self.task = task }
}
