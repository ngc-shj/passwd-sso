import CryptoKit
import Foundation
import XCTest

@testable import PasswdSSOApp
@testable import Shared

/// The host app's writers composed with the real lock wiring (plan C4, R4): one
/// `VaultSessionContext`, its gate handed to a real `AutoLockService` and a real
/// `AutofillTokenRefresher`, the identity store faked. While locked neither an
/// upload token nor an identity set may land; the sync itself still runs (R2).
@MainActor
final class LockedStateWritersTests: XCTestCase {
  private static let mintJSON =
    #"{"token":"up_tok_1","expiresAt":"2026-06-13T01:23:45.678Z","scope":["passwords:write"],"cnfJkt":"jkt1"}"#

  /// Everything one composed case runs over; nothing touches the real Keychain or
  /// App Group.
  private struct Harness {
    let context: VaultSessionContext
    let autoLock: AutoLockService
    let refresher: AutofillTokenRefresher
    let uploadTokenStore: UploadTokenStore
    let passkeyRequirement: PasskeyRequirementStore
    let cleanUp: () -> Void
  }

  private func makeHarness() throws -> Harness {
    let tmpDir = FileManager.default.temporaryDirectory
      .appending(path: "LockedStateWriters-\(UUID().uuidString)", directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    let (defaults, suiteName) = makeIsolatedPasskeyDefaults()
    let passkeyRequirement = PasskeyRequirementStore(defaults: defaults)
    let keychain = FakeKeychain()
    let hostTokenStore = HostTokenStore(service: "com.test.locked-writers.tokens", keychain: keychain)
    try hostTokenStore.saveTokens(
      access: "host_acc", refresh: "host_ref", expiresAt: Date().addingTimeInterval(3600))
    let uploadTokenStore = UploadTokenStore(service: "com.test.locked-writers.upload-token", keychain: keychain)
    let client = MobileAPIClient(
      serverURL: URL(string: "https://test.passwd-sso.example")!,
      signer: FakeSigner(),
      jwk: ["kty": "EC", "crv": "P-256", "x": "x", "y": "y"],
      tokenStore: hostTokenStore,
      urlSession: makeSession(),
      passkeyRequirement: passkeyRequirement
    )

    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    let autoLock = AutoLockService(
      bridgeKeyStore: BridgeKeyStore(
        accessGroup: "test", service: "com.test.locked-writers.bridge-key", keychain: MockKeychain()),
      wrappedKeyStore: TempDirWrappedKeyStore(baseDir: tmpDir),
      teamDirectoryStore: FakeTeamDirectoryStore(),
      tokenStore: hostTokenStore,
      uploadTokenStore: uploadTokenStore,
      cacheURL: tmpDir.appending(path: "test.cache", directoryHint: .notDirectory),
      faviconCacheClearing: {},
      passkeyRequirement: passkeyRequirement,
      lockGate: context.lockGate,
      onVaultContextEnded: { context.end() }
    )
    let refresher = AutofillTokenRefresher(
      apiClient: client,
      lockGate: context.lockGate,
      uploadTokenStore: uploadTokenStore,
      hostTokenStore: hostTokenStore,
      extensionJWKProvider: { [:] }
    )
    // Unlock: what `onVaultReady` does. No refresher here, so `set` starts no
    // mint of its own; each case drives the foreground remint itself.
    context.set(
      syncService: HostSyncService(
        apiClient: client,
        entryFetcher: EntryFetcher(apiClient: client),
        bridgeKeyStore: BridgeKeyStore(
          accessGroup: "test", service: "com.test.locked-writers.sync-bridge-key", keychain: MockKeychain()),
        wrappedKeyStore: TempDirWrappedKeyStore(baseDir: tmpDir),
        cacheURL: tmpDir.appending(path: "sync.cache", directoryHint: .notDirectory),
        teamDirectoryStore: FakeTeamDirectoryStore()
      ),
      drain: RollbackFlagDrain(apiClient: client, flagDirectory: tmpDir, deviceId: { "device-1" }),
      vaultKey: SymmetricKey(size: .bits256),
      userId: "user-1",
      tokenRefresher: nil,
      cacheKey: nil
    )
    autoLock.startTimer()
    autoLock.stopTimer()
    return Harness(
      context: context, autoLock: autoLock, refresher: refresher, uploadTokenStore: uploadTokenStore,
      passkeyRequirement: passkeyRequirement,
      cleanUp: {
        MockURLProtocol.requestHandler = nil
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: tmpDir)
      }
    )
  }

  /// Installs a mint endpoint that counts its requests and runs `onMint` inside
  /// the handler — the event a mid-flight lock is driven by.
  private func installMint(onMint: @escaping @Sendable () -> Void = {}) -> HookCallCounter {
    let requests = HookCallCounter()
    let json = Self.mintJSON
    MockURLProtocol.requestHandler = { request in
      requests.record()
      onMint()
      return (Data(json.utf8), httpResponse(status: 201, url: request.url!))
    }
    return requests
  }

  /// The foreground refresh as `PasswdSSOAppApp` composes it, with the sync
  /// stubbed and the identity store faked.
  private func runForeground(_ harness: Harness, store: OrderedIdentityStore, syncCalls: HookCallCounter) async {
    let refresher = harness.refresher
    let gate = harness.context.lockGate
    await ForegroundRefresh.run(
      passkeyRequirement: harness.passkeyRequirement,
      drain: {},
      remint: { await refresher.refresh() },
      sync: {
        syncCalls.record()
        await refreshCredentialIdentities(
          from: makeEmptyIdentityCache(userId: "user-1"), vaultKey: SymmetricKey(size: .bits256),
          userId: "user-1", lockGate: gate, registrar: CredentialIdentityRegistrar(store: store))
      }
    )
  }

  // MARK: - Foreground refresh

  func testForeground_afterAutoLockLock_syncsButWritesNothing() async throws {
    let harness = try makeHarness()
    defer { harness.cleanUp() }
    let requests = installMint()
    let store = OrderedIdentityStore()
    let syncCalls = HookCallCounter()

    harness.autoLock.lock()
    await runForeground(harness, store: store, syncCalls: syncCalls)

    XCTAssertEqual(syncCalls.count, 1, "the locked cache top-up still syncs (R2)")
    XCTAssertEqual(requests.count, 0, "no mint request while locked")
    XCTAssertNil(try harness.uploadTokenStore.load())
    XCTAssertEqual(store.ops, [])
  }

  func testForeground_unlocked_stagesTokenAndRegisters() async throws {
    let harness = try makeHarness()
    defer { harness.cleanUp() }
    _ = installMint()
    let store = OrderedIdentityStore()

    await runForeground(harness, store: store, syncCalls: HookCallCounter())

    XCTAssertEqual(try harness.uploadTokenStore.load()?.token, "up_tok_1")
    XCTAssertEqual(store.ops, [.replace])
  }

  func testForeground_lockDuringMint_stagesNothingAndRegistersNothing() async throws {
    let harness = try makeHarness()
    defer { harness.cleanUp() }
    let gate = harness.context.lockGate
    let requests = installMint(onMint: { gate.markLocked() })
    let store = OrderedIdentityStore()

    await runForeground(harness, store: store, syncCalls: HookCallCounter())

    XCTAssertEqual(requests.count, 1)
    XCTAssertNil(try harness.uploadTokenStore.load())
    XCTAssertEqual(store.ops, [])
  }

  // MARK: - BGTask top-up (`BackgroundSyncRunner.syncAndRegister`)

  private func runBackground(gate: VaultLockGate, store: OrderedIdentityStore, syncCalls: HookCallCounter) async throws {
    try await BackgroundSyncRunner.syncAndRegister(
      sync: { @Sendable in
        syncCalls.record()
        return makeEmptyIdentityCache(userId: "user-1")
      },
      vaultKey: SymmetricKey(size: .bits256), userId: "user-1", cacheKey: nil,
      wrappedKeyStore: MockWrappedKeyStore(), lockGate: gate,
      registrar: CredentialIdentityRegistrar(store: store))
  }

  func testBackground_locked_syncsButRegistersNothing() async throws {
    let store = OrderedIdentityStore()
    let syncCalls = HookCallCounter()

    try await runBackground(gate: VaultLockGate(), store: store, syncCalls: syncCalls)

    XCTAssertEqual(syncCalls.count, 1, "the locked cache top-up still syncs (R2)")
    XCTAssertEqual(store.ops, [])
  }

  func testBackground_unlocked_registers() async throws {
    let gate = VaultLockGate()
    gate.markUnlocked()
    let store = OrderedIdentityStore()

    try await runBackground(gate: gate, store: store, syncCalls: HookCallCounter())

    XCTAssertEqual(store.ops, [.replace])
  }

  func testBackground_afterAutoLockLock_onTheSessionGate_registersNothing() async throws {
    let harness = try makeHarness()
    defer { harness.cleanUp() }
    XCTAssertTrue(harness.context.lockGate.isUnlocked())
    let store = OrderedIdentityStore()
    let syncCalls = HookCallCounter()

    harness.autoLock.lock()
    try await runBackground(gate: harness.context.lockGate, store: store, syncCalls: syncCalls)

    XCTAssertEqual(syncCalls.count, 1)
    XCTAssertEqual(store.ops, [])
  }
}
