import CryptoKit
import Foundation
import XCTest

@testable import PasswdSSOApp
@testable import Shared

/// The app shell's in-memory vault session (plan C6).
@MainActor
final class VaultSessionContextTests: XCTestCase {
  private func makeClient() -> MobileAPIClient {
    MobileAPIClient(
      serverURL: URL(string: "https://test.example")!,
      signer: FakeSigner(),
      jwk: [:],
      tokenStore: HostTokenStore(service: "com.test.vault-session", keychain: FakeKeychain()),
      urlSession: makeSession()
    )
  }

  private func setSession(
    on context: VaultSessionContext, vaultKey: SymmetricKey, cacheKey: SymmetricKey
  ) -> (HostSyncService, RollbackFlagDrain) {
    // Paths only: nothing here syncs, drains, or writes.
    let tmpDir = FileManager.default.temporaryDirectory
      .appending(path: "VaultSessionContext-\(UUID().uuidString)", directoryHint: .isDirectory)
    let client = makeClient()
    let syncService = HostSyncService(
      apiClient: client,
      entryFetcher: EntryFetcher(apiClient: client),
      bridgeKeyStore: BridgeKeyStore(
        accessGroup: "test", service: "com.test.vault-session.bridge-key", keychain: FakeKeychain()),
      wrappedKeyStore: TempDirWrappedKeyStore(baseDir: tmpDir),
      cacheURL: tmpDir.appending(path: "test.cache", directoryHint: .notDirectory),
      teamDirectoryStore: FakeTeamDirectoryStore()
    )
    let refresher = AutofillTokenRefresher(
      apiClient: client,
      uploadTokenStore: UploadTokenStore(service: "com.test.vault-session.upload-token", keychain: FakeKeychain()),
      hostTokenStore: HostTokenStore(service: "com.test.vault-session.tokens", keychain: FakeKeychain()),
      extensionJWKProvider: { [:] }
    )
    let drain = RollbackFlagDrain(apiClient: client, flagDirectory: tmpDir, deviceId: { "device-1" })
    context.set(
      syncService: syncService, drain: drain, vaultKey: vaultKey, userId: "user-1",
      tokenRefresher: refresher, cacheKey: cacheKey
    )
    return (syncService, drain)
  }

  private func bytes(_ key: SymmetricKey?) -> Data? {
    key?.withUnsafeBytes { Data($0) }
  }

  func testSetThenSnapshot_returnsTheSetValues() throws {
    let context = VaultSessionContext(backgroundSyncContext: BackgroundSyncContext(), faviconCacheClearing: {})
    let vaultKey = SymmetricKey(size: .bits256)
    let cacheKey = SymmetricKey(size: .bits256)

    let (syncService, drain) = setSession(on: context, vaultKey: vaultKey, cacheKey: cacheKey)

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

    let (syncService, _) = setSession(on: context, vaultKey: vaultKey, cacheKey: cacheKey)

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
    _ = setSession(on: context, vaultKey: SymmetricKey(size: .bits256), cacheKey: SymmetricKey(size: .bits256))

    context.end()

    XCTAssertNil(context.snapshot())
    XCTAssertNil(background.currentSyncService())
    XCTAssertNil(background.currentVaultKey())
    XCTAssertNil(background.currentUserId())
    XCTAssertNil(background.currentCacheKey())
    XCTAssertEqual(faviconClears.count, 1)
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
