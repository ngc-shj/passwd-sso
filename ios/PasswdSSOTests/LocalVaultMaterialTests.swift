import CryptoKit
import Foundation
import Security
import XCTest

@testable import PasswdSSOApp
@testable import Shared

/// `LocalVaultMaterial.wipe()` (plan C1): every member of the wipe set goes, in
/// order, every step is attempted, and the first error is rethrown.
final class LocalVaultMaterialTests: XCTestCase {
  private var fixture: VaultMaterialFixture!

  override func setUpWithError() throws {
    try super.setUpWithError()
    fixture = try VaultMaterialFixture()
  }

  override func tearDown() {
    fixture?.cleanUp()
    fixture = nil
    super.tearDown()
  }

  private func seedEverything() async throws {
    try fixture.seedAllButRollbackFlag()
    try await seedRollbackFlag(in: fixture.vaultDirectory)
    for step in WipeStep.allCases {
      XCTAssertTrue(fixture.isPresent(step), "precondition: \(step) seeded")
    }
  }

  // MARK: - Allow side

  func testWipe_removesEveryItem() async throws {
    try await seedEverything()

    try fixture.makeMaterial().wipe()

    XCTAssertFalse(fixture.isPresent(.bridgeKey), "bridge key (v2 key, v2 meta, legacy) must be gone")
    XCTAssertFalse(fixture.isPresent(.wrappedKeys), "wrapped vault/team/ECDH keys and authHash must be gone")
    XCTAssertFalse(fixture.isPresent(.teamDirectory), "team directory must be gone")
    XCTAssertFalse(fixture.isPresent(.uploadToken), "AutoFill upload token must be gone")
    XCTAssertFalse(fixture.isPresent(.cache), "entry cache must be gone")
    XCTAssertFalse(fixture.isPresent(.rollbackFlag), "rollback flag must be gone")
    XCTAssertThrowsError(try fixture.bridgeKeyStore.readDirect()) { error in
      XCTAssertEqual(error as? BridgeKeyStore.Error, .notFound)
    }
  }

  func testWipe_deletesInContractOrder() async throws {
    try await seedEverything()
    fixture.log.reset()

    try fixture.makeMaterial(removeFile: fixture.loggingRemoveFile()).wipe()

    let bridge = VaultMaterialFixture.bridgeService
    let upload = VaultMaterialFixture.uploadService
    XCTAssertEqual(fixture.wipeOps, [
      "delete \(VaultMaterialFixture.bridgeKeyV2Service):blob",
      "delete \(VaultMaterialFixture.bridgeMetaV2Service):blob",
      "delete \(bridge):blob",
      "clear wrapped-keys",
      "clear team-directory",
      "delete \(upload):upload_token",
      "delete \(upload):upload_token_expiry",
      "delete \(upload):upload_dpop_nonce",
      "remove encryptedEntries.cache",
      "remove \(AppGroupRollbackFlagWriter.fileName)",
    ])
  }

  func testWipe_allEmpty_succeeds() throws {
    XCTAssertNoThrow(try fixture.makeMaterial().wipe())
    for step in WipeStep.allCases {
      XCTAssertFalse(fixture.isPresent(step), "\(step)")
    }
  }

  // MARK: - Failure at each step: every other step still runs, error rethrown

  func testWipe_bridgeKeyDeleteFails_otherStepsRunAndErrorRethrown() async throws {
    try await seedEverything()
    fixture.keychain.failDeletes(service: VaultMaterialFixture.bridgeKeyV2Service)

    XCTAssertThrowsError(try fixture.makeMaterial().wipe()) { error in
      XCTAssertEqual(error as? BridgeKeyStore.Error, .keychainError(errSecInteractionNotAllowed))
    }
    assertOnlyRemaining(.bridgeKey)
    // Within the bridge step, the other two items still go; the legacy one
    // holds the full key material.
    XCTAssertFalse(fixture.keychain.has(service: VaultMaterialFixture.bridgeMetaV2Service, account: "blob"))
    XCTAssertFalse(fixture.keychain.has(service: VaultMaterialFixture.bridgeService, account: "blob"))
  }

  func testWipe_wrappedKeyFileUndeletable_otherStepsRunAndErrorRethrown() async throws {
    try await seedEverything()
    try fixture.makeWrappedVaultKeyUndeletable()

    XCTAssertThrowsError(try fixture.makeMaterial().wipe()) { error in
      XCTAssertEqual((error as NSError).domain, NSCocoaErrorDomain)
    }
    assertOnlyRemaining(.wrappedKeys)
  }

  func testWipe_teamDirectoryClearFails_otherStepsRunAndErrorRethrown() async throws {
    try await seedEverything()
    fixture.teamDirectoryStore.failClear(with: InjectedFailure(step: "team-directory"))

    XCTAssertThrowsError(try fixture.makeMaterial().wipe()) { error in
      XCTAssertEqual(error as? InjectedFailure, InjectedFailure(step: "team-directory"))
    }
    assertOnlyRemaining(.teamDirectory)
  }

  func testWipe_uploadTokenDeleteFails_otherStepsRunAndErrorRethrown() async throws {
    try await seedEverything()
    fixture.keychain.failDeletes(service: VaultMaterialFixture.uploadService)

    XCTAssertThrowsError(try fixture.makeMaterial().wipe()) { error in
      XCTAssertEqual(error as? UploadTokenStore.Error, .keychainError(errSecInteractionNotAllowed))
    }
    assertOnlyRemaining(.uploadToken)
  }

  func testWipe_cacheRemoveFails_otherStepsRunAndErrorRethrown() async throws {
    try await seedEverything()
    let material = fixture.makeMaterial(removeFile: fixture.loggingRemoveFile(failingAt: fixture.cacheURL))

    XCTAssertThrowsError(try material.wipe()) { error in
      XCTAssertEqual(error as? InjectedFailure, InjectedFailure(step: "encryptedEntries.cache"))
    }
    assertOnlyRemaining(.cache)
  }

  func testWipe_rollbackFlagRemoveFails_otherStepsRunAndErrorRethrown() async throws {
    try await seedEverything()
    let material = fixture.makeMaterial(removeFile: fixture.loggingRemoveFile(failingAt: fixture.flagURL))

    XCTAssertThrowsError(try material.wipe()) { error in
      XCTAssertEqual(error as? InjectedFailure, InjectedFailure(step: AppGroupRollbackFlagWriter.fileName))
    }
    assertOnlyRemaining(.rollbackFlag)
  }

  func testWipe_twoFailures_rethrowsTheFirst() async throws {
    try await seedEverything()
    fixture.keychain.failDeletes(service: VaultMaterialFixture.bridgeKeyV2Service)
    let material = fixture.makeMaterial(removeFile: fixture.loggingRemoveFile(failingAt: fixture.flagURL))

    XCTAssertThrowsError(try material.wipe()) { error in
      XCTAssertEqual(error as? BridgeKeyStore.Error, .keychainError(errSecInteractionNotAllowed))
    }
  }

  func testWipe_unresolvableCacheURL_throws() async throws {
    try await seedEverything()
    let material = fixture.makeMaterial(cacheFileURL: { throw AppGroupContainerError.containerNotFound })

    XCTAssertThrowsError(try material.wipe()) { error in
      XCTAssertEqual(error as? AppGroupContainerError, .containerNotFound)
    }
    XCTAssertFalse(fixture.isPresent(.bridgeKey), "steps before the cache still run")
    XCTAssertFalse(fixture.isPresent(.uploadToken), "steps before the cache still run")
  }

  // MARK: - Production stores and paths

  /// The flag the real AutoFill writer puts in `AppGroupContainer`'s vault
  /// directory is the one the wipe removes via `AppGroupContainer`'s cache URL:
  /// the writer/drain and the wipe derive the directory independently.
  func testWipe_removesTheFlagTheWriterPutInTheSharedVaultDirectory() async throws {
    let writerDirectory = AppGroupContainer.vaultDirectory(in: fixture.root)
    try await seedRollbackFlag(in: writerDirectory)
    let flag = writerDirectory.appending(path: AppGroupRollbackFlagWriter.fileName, directoryHint: .notDirectory)
    XCTAssertTrue(FileManager.default.fileExists(atPath: flag.path), "precondition: flag written")
    let root = fixture.root
    let material = fixture.makeMaterial(cacheFileURL: { AppGroupContainer.cacheFileURL(in: root) })

    try material.wipe()

    XCTAssertFalse(FileManager.default.fileExists(atPath: flag.path))
  }

  func testWipe_realTeamDirectoryStore_removesItsFile() throws {
    let store = TeamDirectoryStore(baseDirectory: fixture.root)
    try store.save([TeamDirectoryEntry(id: "t1", name: "Team")], cacheKey: SymmetricKey(size: .bits256), userId: "user-X")
    let file = fixture.vaultDirectory.appending(path: "team-directory.json", directoryHint: .notDirectory)
    XCTAssertTrue(FileManager.default.fileExists(atPath: file.path), "precondition: directory saved")

    try fixture.makeMaterial(teamDirectoryStore: store).wipe()

    XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
  }

  // MARK: - removeIfPresent (the production per-path remover)

  func testRemoveIfPresent_missingPath_doesNotThrow() {
    XCTAssertNoThrow(try LocalVaultMaterial.removeIfPresent(fixture.cacheURL))
  }

  func testRemoveIfPresent_existingFile_removesIt() throws {
    try Data([0x01]).write(to: fixture.cacheURL)

    try LocalVaultMaterial.removeIfPresent(fixture.cacheURL)

    XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.cacheURL.path))
  }

  // MARK: - Helpers

  private func assertOnlyRemaining(_ failed: WipeStep, file: StaticString = #filePath, line: UInt = #line) {
    for step in WipeStep.allCases where step != failed {
      XCTAssertFalse(
        fixture.isPresent(step), "\(step) must be removed although \(failed) failed",
        file: file, line: line)
    }
  }
}

/// `AppGroupWrappedKeyStore.clearAll` on the production type (temp base directory).
final class AppGroupWrappedKeyStoreClearAllTests: XCTestCase {
  func testClearAll_undeletableFile_removesTheOthersThenRethrows() throws {
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    try fixture.seedWrappedKeys(userId: "user-X")
    try fixture.makeWrappedVaultKeyUndeletable()

    XCTAssertThrowsError(try fixture.wrappedKeyStore.clearAll())

    for url in fixture.wrappedFileURLs.dropFirst() {
      XCTAssertFalse(
        FileManager.default.fileExists(atPath: url.path),
        "\(url.lastPathComponent) must be removed although wrapped-vault-key.json could not be")
    }
  }

  func testClearAll_removesEveryFile() throws {
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    try fixture.seedWrappedKeys(userId: "user-X")

    try fixture.wrappedKeyStore.clearAll()

    XCTAssertNil(try fixture.wrappedKeyStore.loadVaultKey())
    XCTAssertEqual(try fixture.wrappedKeyStore.loadTeamKeys(), [])
    XCTAssertNil(try fixture.wrappedKeyStore.loadECDHPrivateKey())
    XCTAssertNil(try fixture.wrappedKeyStore.loadAuthHash())
  }
}
