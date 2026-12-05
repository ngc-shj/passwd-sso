import CryptoKit
import Foundation
import XCTest

@testable import PasswdSSOApp
@testable import Shared

/// The app shell's in-memory vault session (plan C6).
@MainActor
final class VaultSessionContextTests: XCTestCase {
  private static let mintJSON =
    #"{"token":"up_tok_1","expiresAt":"2026-06-13T01:23:45.678Z","scope":["passwords:write"],"cnfJkt":"jkt1"}"#

  /// The stores one session runs over: fake keychains, and the passkey refusal
  /// in an isolated suite (a 2xx clears it) — never the real App Group.
  private struct Stores {
    let hostTokenStore = HostTokenStore(service: "com.test.vault-session.tokens", keychain: FakeKeychain())
    let uploadTokenStore = UploadTokenStore(
      service: "com.test.vault-session.upload-token", keychain: FakeKeychain())
    let passkeyDefaults: (UserDefaults, String) = makeIsolatedPasskeyDefaults()

    func cleanUp() {
      passkeyDefaults.0.removePersistentDomain(forName: passkeyDefaults.1)
    }
  }

  private func makeClient(stores: Stores) -> MobileAPIClient {
    MobileAPIClient(
      serverURL: URL(string: "https://test.example")!,
      signer: FakeSigner(),
      // A DPoP proof needs an EC-shaped key; the mint cases send one.
      jwk: ["kty": "EC", "crv": "P-256", "x": "x", "y": "y"],
      tokenStore: stores.hostTokenStore,
      urlSession: makeSession(),
      passkeyRequirement: PasskeyRequirementStore(defaults: stores.passkeyDefaults.0)
    )
  }

  /// `withRefresher` false passes no refresher, so `set` starts no mint task —
  /// a stray task would hit a later test's shared `MockURLProtocol` handler. A
  /// test that passes one awaits the returned task.
  @discardableResult
  private func setSession(
    on context: VaultSessionContext, vaultKey: SymmetricKey, cacheKey: SymmetricKey,
    stores: Stores = Stores(), withRefresher: Bool = false
  ) -> (HostSyncService, RollbackFlagDrain, Task<Void, Never>?) {
    // Paths only: nothing here syncs, drains, or writes.
    let tmpDir = FileManager.default.temporaryDirectory
      .appending(path: "VaultSessionContext-\(UUID().uuidString)", directoryHint: .isDirectory)
    let client = makeClient(stores: stores)
    let syncService = HostSyncService(
      apiClient: client,
      entryFetcher: EntryFetcher(apiClient: client),
      bridgeKeyStore: BridgeKeyStore(
        accessGroup: "test", service: "com.test.vault-session.bridge-key", keychain: FakeKeychain()),
      wrappedKeyStore: TempDirWrappedKeyStore(baseDir: tmpDir),
      cacheURL: tmpDir.appending(path: "test.cache", directoryHint: .notDirectory),
      teamDirectoryStore: FakeTeamDirectoryStore()
    )
    let refresher = withRefresher
      ? AutofillTokenRefresher(
        apiClient: client,
        lockGate: context.lockGate,
        uploadTokenStore: stores.uploadTokenStore,
        hostTokenStore: stores.hostTokenStore,
        extensionJWKProvider: { [:] }
      )
      : nil
    let drain = RollbackFlagDrain(apiClient: client, flagDirectory: tmpDir, deviceId: { "device-1" })
    let mint = context.set(
      syncService: syncService, drain: drain, vaultKey: vaultKey, userId: "user-1",
      tokenRefresher: refresher, cacheKey: cacheKey
    )
    return (syncService, drain, mint)
  }

  /// A host session the mint can authenticate with, and a mint endpoint.
  private func installMint(stores: Stores) throws {
    try stores.hostTokenStore.saveTokens(
      access: "host_acc", refresh: "host_ref", expiresAt: Date().addingTimeInterval(3600))
    let json = Self.mintJSON
    MockURLProtocol.requestHandler = { request in
      (Data(json.utf8), httpResponse(status: 201, url: request.url!))
    }
  }

  private func bytes(_ key: SymmetricKey?) -> Data? {
    key?.withUnsafeBytes { Data($0) }
  }

  func testSetThenSnapshot_returnsTheSetValues() async throws {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    let vaultKey = SymmetricKey(size: .bits256)
    let cacheKey = SymmetricKey(size: .bits256)
    let stores = Stores()
    defer { stores.cleanUp() }
    try installMint(stores: stores)
    defer { MockURLProtocol.requestHandler = nil }

    let (syncService, drain, mint) = setSession(
      on: context, vaultKey: vaultKey, cacheKey: cacheKey, stores: stores, withRefresher: true)
    await mint?.value

    let snapshot = try XCTUnwrap(context.snapshot())
    XCTAssertTrue(snapshot.syncService === syncService)
    XCTAssertTrue(snapshot.drain === drain)
    XCTAssertEqual(bytes(snapshot.vaultKey), bytes(vaultKey))
    XCTAssertEqual(snapshot.userId, "user-1")
    XCTAssertNotNil(snapshot.tokenRefresher)
    XCTAssertEqual(bytes(snapshot.cacheKey), bytes(cacheKey))
  }

  func testSet_updatesTheBackgroundSyncContext() {
    let background = BackgroundSyncContext()
    let context = VaultSessionContext(backgroundSyncContext: background, faviconCacheClearing: {})
    let vaultKey = SymmetricKey(size: .bits256)
    let cacheKey = SymmetricKey(size: .bits256)

    let (syncService, _, _) = setSession(on: context, vaultKey: vaultKey, cacheKey: cacheKey)

    XCTAssertTrue(background.currentSyncService() === syncService)
    XCTAssertEqual(bytes(background.currentVaultKey()), bytes(vaultKey))
    XCTAssertEqual(background.currentUserId(), "user-1")
    XCTAssertEqual(bytes(background.currentCacheKey()), bytes(cacheKey))
  }

  func testEnd_dropsSnapshotBackgroundContextAndFavicons() {
    let background = BackgroundSyncContext()
    let faviconClears = HookCallCounter()
    let context = VaultSessionContext(
      backgroundSyncContext: background, faviconCacheClearing: { faviconClears.record() })
    setSession(on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256))

    context.end()

    XCTAssertNil(context.snapshot())
    XCTAssertNil(background.currentSyncService())
    XCTAssertNil(background.currentVaultKey())
    XCTAssertNil(background.currentUserId())
    XCTAssertNil(background.currentCacheKey())
    XCTAssertEqual(faviconClears.count, 1)
  }

  // MARK: - Lock gate (plan C1/C2)

  func testSet_opensTheGate() {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    XCTAssertFalse(context.lockGate.isUnlocked())

    setSession(on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256))

    XCTAssertTrue(context.lockGate.isUnlocked())
  }

  func testEnd_closesTheGate() {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    setSession(on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256))
    XCTAssertTrue(context.lockGate.isUnlocked())

    context.end()

    XCTAssertFalse(context.lockGate.isUnlocked())
  }

  func testLockThenSetAgain_reopensTheGate() {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    setSession(on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256))
    context.lockGate.markLocked()

    setSession(on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256))

    XCTAssertTrue(context.lockGate.isUnlocked())
  }

  /// The unlock-time mint lives in `set`, after the gate opens.
  func testSet_startsTheMint_andStagesAToken() async throws {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    let stores = Stores()
    defer { stores.cleanUp() }
    try installMint(stores: stores)
    defer { MockURLProtocol.requestHandler = nil }

    let (_, _, mint) = setSession(
      on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256),
      stores: stores, withRefresher: true)
    let task = try XCTUnwrap(mint, "set must start the mint when given a refresher")
    await task.value

    XCTAssertEqual(try stores.uploadTokenStore.load()?.token, "up_tok_1")
  }

  /// Re-unlock after a lock: the second `set` reopens the gate before its mint,
  /// so the token is staged again.
  func testSetAfterLock_stagesATokenAgain() async throws {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    let stores = Stores()
    defer { stores.cleanUp() }
    try installMint(stores: stores)
    defer { MockURLProtocol.requestHandler = nil }
    let (_, _, first) = setSession(
      on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256),
      stores: stores, withRefresher: true)
    await first?.value
    context.lockGate.markLocked()
    try stores.uploadTokenStore.clear()

    let (_, _, second) = setSession(
      on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256),
      stores: stores, withRefresher: true)
    let task = try XCTUnwrap(second)
    await task.value

    XCTAssertEqual(try stores.uploadTokenStore.load()?.token, "up_tok_1")
  }
}

/// The BGTask's nil-context decision (plan C6): no session → no sync, no
/// reschedule.
final class BackgroundSyncNilContextTests: XCTestCase {
  private var defaults: UserDefaults!
  private var suiteName: String!
  private var store: PasskeyRequirementStore!

  override func setUp() {
    super.setUp()
    (defaults, suiteName) = makeIsolatedPasskeyDefaults()
    store = PasskeyRequirementStore(defaults: defaults)
  }

  override func tearDown() {
    defaults.removePersistentDomain(forName: suiteName)
    super.tearDown()
  }

  func testNilContext_skipsSyncAndDoesNotReschedule() async {
    var syncCalls = 0
    let attempt = await BackgroundSyncRunner.attempt(passkeyRequirement: store, context: Int?.none) { _ in
      syncCalls += 1
    }
    XCTAssertEqual(syncCalls, 0)
    XCTAssertEqual(attempt, .init(success: false, reschedule: false))
  }

  func testContext_transientFailure_stillReschedules() async {
    let attempt = await BackgroundSyncRunner.attempt(passkeyRequirement: store, context: 1) { _ in
      throw MobileAPIError.serverError(status: 503)
    }
    XCTAssertEqual(attempt, .init(success: false, reschedule: true))
  }

  func testContext_success_syncsWithTheContext() async {
    var synced: [Int] = []
    let attempt = await BackgroundSyncRunner.attempt(passkeyRequirement: store, context: 7) { value in
      synced.append(value)
    }
    XCTAssertEqual(synced, [7])
    XCTAssertEqual(attempt, .init(success: true, reschedule: true))
  }
}
