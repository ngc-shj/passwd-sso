import CryptoKit
import Foundation
import Security
import XCTest

@testable import PasswdSSOApp
@testable import Shared

// Shared fixtures for the vault-material wipe (LocalVaultMaterial) and the
// lifecycle events that run it: sign-in, sign-out, server change. Every store is
// injected — nothing here touches the simulator's real Keychain or App Group.

/// Ordered, thread-safe record of the operations the fakes below perform, so a
/// test can assert the order of a wipe against a token write.
final class OpLog: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []

  func append(_ entry: String) {
    lock.withLock { items.append(entry) }
  }

  var entries: [String] {
    lock.withLock { items }
  }

  func reset() {
    lock.withLock { items.removeAll() }
  }
}

/// A failure injected into one wipe step.
struct InjectedFailure: Error, Equatable {
  let step: String
}

/// Keychain fake that logs every delete (`delete <service>:<account>`) and write
/// (`write <service>:<account>`), and can fail every delete for a chosen service
/// (the item then stays).
final class OpLoggingKeychain: KeychainAccessor, @unchecked Sendable {
  private let lock = NSLock()
  private var storage: [String: Data] = [:]
  private var deleteFailures: [String: OSStatus] = [:]
  let log: OpLog

  init(log: OpLog) {
    self.log = log
  }

  func failDeletes(service: String, status: OSStatus = errSecInteractionNotAllowed) {
    lock.withLock { deleteFailures[service] = status }
  }

  func seed(service: String, account: String, data: Data) {
    lock.withLock { storage["\(service):\(account)"] = data }
  }

  func has(service: String, account: String) -> Bool {
    lock.withLock { storage["\(service):\(account)"] != nil }
  }

  private func parts(_ query: [String: Any]) -> (service: String, account: String) {
    (query[kSecAttrService as String] as? String ?? "", query[kSecAttrAccount as String] as? String ?? "")
  }

  func add(query: [String: Any]) -> OSStatus {
    let (service, account) = parts(query)
    return lock.withLock {
      let key = "\(service):\(account)"
      guard storage[key] == nil else { return errSecDuplicateItem }
      guard let data = query[kSecValueData as String] as? Data else { return errSecParam }
      storage[key] = data
      log.append("write \(key)")
      return errSecSuccess
    }
  }

  func copyMatching(query: [String: Any]) -> (OSStatus, Data?) {
    let (service, account) = parts(query)
    return lock.withLock {
      guard let data = storage["\(service):\(account)"] else { return (errSecItemNotFound, nil) }
      return (errSecSuccess, data)
    }
  }

  func update(query: [String: Any], attributes: [String: Any]) -> OSStatus {
    let (service, account) = parts(query)
    return lock.withLock {
      let key = "\(service):\(account)"
      guard storage[key] != nil else { return errSecItemNotFound }
      if let data = attributes[kSecValueData as String] as? Data {
        storage[key] = data
      }
      log.append("write \(key)")
      return errSecSuccess
    }
  }

  func delete(query: [String: Any]) -> OSStatus {
    let (service, account) = parts(query)
    return lock.withLock {
      let key = "\(service):\(account)"
      log.append("delete \(key)")
      if let status = deleteFailures[service] { return status }
      return storage.removeValue(forKey: key) != nil ? errSecSuccess : errSecItemNotFound
    }
  }
}

/// Team-directory fake: tracks whether a directory is stored, logs `clear`, and
/// can be told to fail it.
final class FakeTeamDirectoryStore: TeamDirectoryStoring, @unchecked Sendable {
  private let lock = NSLock()
  private var stored = false
  private var clearFailure: Error?
  private let log: OpLog?

  init(log: OpLog? = nil) {
    self.log = log
  }

  var hasData: Bool { lock.withLock { stored } }

  func seed() {
    lock.withLock { stored = true }
  }

  func failClear(with error: Error) {
    lock.withLock { clearFailure = error }
  }

  func save(_ entries: [TeamDirectoryEntry], cacheKey: SymmetricKey, userId: String) throws {
    lock.withLock { stored = true }
  }

  func load(cacheKey: SymmetricKey, userId: String) -> [TeamDirectoryEntry] { [] }

  func clear() throws {
    try lock.withLock {
      log?.append("clear team-directory")
      if let clearFailure { throw clearFailure }
      stored = false
    }
  }
}

/// Forwards to a real store and logs `clearAll`, so the wrapped-key step shows up
/// in the op log.
struct OpLoggingWrappedKeyStore: WrappedKeyStore {
  let base: any WrappedKeyStore
  let log: OpLog

  func saveVaultKey(_ wrapped: WrappedVaultKey) throws { try base.saveVaultKey(wrapped) }
  func loadVaultKey() throws -> WrappedVaultKey? { try base.loadVaultKey() }
  func saveTeamKeys(_ keys: [WrappedTeamKey]) throws { try base.saveTeamKeys(keys) }
  func loadTeamKeys() throws -> [WrappedTeamKey] { try base.loadTeamKeys() }
  func clearTeamKeys() throws { try base.clearTeamKeys() }
  func saveECDHPrivateKey(_ wrapped: WrappedECDHPrivateKey) throws { try base.saveECDHPrivateKey(wrapped) }
  func loadECDHPrivateKey() throws -> WrappedECDHPrivateKey? { try base.loadECDHPrivateKey() }
  func saveAuthHash(_ wrapped: WrappedAuthHash) throws { try base.saveAuthHash(wrapped) }
  func loadAuthHash() throws -> WrappedAuthHash? { try base.loadAuthHash() }
  func deleteAuthHash() throws { try base.deleteAuthHash() }

  func clearAll() throws {
    log.append("clear wrapped-keys")
    try base.clearAll()
  }
}

/// Counts calls to a lifecycle hook (`onSessionStarting`, `onVaultContextEnded`).
final class HookCallCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var calls = 0

  func record() {
    lock.withLock { calls += 1 }
  }

  var count: Int { lock.withLock { calls } }
}

/// One member of the wipe set, in `LocalVaultMaterial.wipe()` order.
enum WipeStep: String, CaseIterable {
  case bridgeKey, wrappedKeys, teamDirectory, uploadToken, cache, rollbackFlag
}

/// A temp-directory vault (`<root>/vault/…`, laid out like the App Group) plus the
/// stores `LocalVaultMaterial` wipes, all over one op-logging keychain.
final class VaultMaterialFixture {
  static let bridgeService = "com.test.vault-material.bridge-key"
  static let bridgeKeyV2Service = "com.test.vault-material.bridge-key-v2"
  static let bridgeMetaV2Service = "com.test.vault-material.bridge-meta-v2"
  static let uploadService = "com.test.vault-material.upload-token"
  static let uploadAccounts = ["upload_token", "upload_token_expiry", "upload_dpop_nonce"]
  static let wrappedFileNames = [
    "wrapped-vault-key.json", "wrapped-team-keys.json",
    "wrapped-ecdh-private-key.json", "wrapped-auth-hash.json",
  ]

  let root: URL
  let log: OpLog
  let keychain: OpLoggingKeychain
  let bridgeKeyStore: BridgeKeyStore
  let wrappedKeyStore: AppGroupWrappedKeyStore
  let teamDirectoryStore: FakeTeamDirectoryStore
  let uploadTokenStore: UploadTokenStore
  private var lockedDirectories: [URL] = []

  // The production derivations, so the fixture lays files out where the
  // writers and the wipe look for them.
  var vaultDirectory: URL { AppGroupContainer.vaultDirectory(in: root) }
  var cacheURL: URL { AppGroupContainer.cacheFileURL(in: root) }
  var flagURL: URL {
    vaultDirectory.appending(path: AppGroupRollbackFlagWriter.fileName, directoryHint: .notDirectory)
  }
  var wrappedFileURLs: [URL] {
    Self.wrappedFileNames.map { vaultDirectory.appending(path: $0, directoryHint: .notDirectory) }
  }

  init() throws {
    let root = FileManager.default.temporaryDirectory
      .appending(path: "VaultMaterial-\(UUID().uuidString)", directoryHint: .isDirectory)
    let log = OpLog()
    let keychain = OpLoggingKeychain(log: log)
    self.root = root
    self.log = log
    self.keychain = keychain
    bridgeKeyStore = BridgeKeyStore(
      accessGroup: "test", service: Self.bridgeService, keychain: keychain,
      evaluatesBiometricExplicitly: false)
    wrappedKeyStore = AppGroupWrappedKeyStore(baseDirectory: root)
    teamDirectoryStore = FakeTeamDirectoryStore(log: log)
    uploadTokenStore = UploadTokenStore(service: Self.uploadService, keychain: keychain)
    try FileManager.default.createDirectory(
      at: AppGroupContainer.vaultDirectory(in: root), withIntermediateDirectories: true)
  }

  func cleanUp() {
    for url in lockedDirectories {
      try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
    }
    try? FileManager.default.removeItem(at: root)
  }

  /// The material over this fixture's stores. `removeFile` defaults to the
  /// production `removeIfPresent`; the wrapped-key store is the production type,
  /// wrapped only to log its step.
  func makeMaterial(
    removeFile: @escaping @Sendable (URL) throws -> Void = { try LocalVaultMaterial.removeIfPresent($0) },
    cacheFileURL: (@Sendable () throws -> URL)? = nil,
    teamDirectoryStore: (any TeamDirectoryStoring)? = nil
  ) -> LocalVaultMaterial {
    let cacheURL = self.cacheURL
    return LocalVaultMaterial(
      bridgeKeyStore: bridgeKeyStore,
      wrappedKeyStore: OpLoggingWrappedKeyStore(base: wrappedKeyStore, log: log),
      teamDirectoryStore: teamDirectoryStore ?? self.teamDirectoryStore,
      uploadTokenStore: uploadTokenStore,
      cacheFileURL: cacheFileURL ?? { cacheURL },
      removeFile: removeFile
    )
  }

  /// `removeIfPresent` that logs each path (`remove <name>`) and fails for the
  /// one path given.
  func loggingRemoveFile(failingAt failing: URL? = nil) -> @Sendable (URL) throws -> Void {
    let log = self.log
    let failingPath = failing?.standardizedFileURL.path
    return { url in
      log.append("remove \(url.lastPathComponent)")
      if url.standardizedFileURL.path == failingPath {
        throw InjectedFailure(step: url.lastPathComponent)
      }
      try LocalVaultMaterial.removeIfPresent(url)
    }
  }

  // MARK: - Seeding

  /// Seeds every member except the rollback flag (written by the async real
  /// writer — see `seedRollbackFlag(in:)`).
  func seedAllButRollbackFlag(userId: String = "user-X") throws {
    seedBridgeKeyItems()
    try seedWrappedKeys(userId: userId)
    teamDirectoryStore.seed()
    try uploadTokenStore.save(token: "up_x", expiresAt: Date().addingTimeInterval(300), dpopNonce: "n")
    try Data([0xFF]).write(to: cacheURL)
  }

  /// v2 key, v2 meta, and a legacy combined item.
  func seedBridgeKeyItems() {
    keychain.seed(service: Self.bridgeKeyV2Service, account: "blob", data: Data(repeating: 0x01, count: 32))
    var meta = Data()
    withUnsafeBytes(of: UInt64(7).bigEndian) { meta.append(contentsOf: $0) }
    meta.append(Data(repeating: 0x02, count: 16))
    keychain.seed(service: Self.bridgeMetaV2Service, account: "blob", data: meta)
    keychain.seed(service: Self.bridgeService, account: "blob", data: Data(repeating: 0x03, count: 56))
  }

  func seedWrappedKeys(userId: String) throws {
    let now = Date()
    let bytes = Data(repeating: 0x01, count: 16)
    let iv = Data(repeating: 0x02, count: 12)
    try wrappedKeyStore.saveVaultKey(
      WrappedVaultKey(ciphertext: bytes, iv: iv, authTag: bytes, issuedAt: now, userId: userId))
    try wrappedKeyStore.saveTeamKeys([
      WrappedTeamKey(teamId: "t1", ciphertext: bytes, iv: iv, authTag: bytes, issuedAt: now, teamKeyVersion: 1)
    ])
    try wrappedKeyStore.saveECDHPrivateKey(
      WrappedECDHPrivateKey(ciphertext: bytes, iv: iv, authTag: bytes, issuedAt: now))
    try wrappedKeyStore.saveAuthHash(WrappedAuthHash(ciphertext: bytes, iv: iv, authTag: bytes, issuedAt: now))
  }

  /// Replaces `wrapped-vault-key.json` with a directory whose contents cannot be
  /// removed, so `clearAll` fails on that one path while its siblings stay
  /// deletable.
  func makeWrappedVaultKeyUndeletable() throws {
    let url = wrappedFileURLs[0]
    let fm = FileManager.default
    try? fm.removeItem(at: url)
    try fm.createDirectory(at: url, withIntermediateDirectories: true)
    try Data([0x00]).write(to: url.appending(path: "pinned", directoryHint: .notDirectory))
    try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: url.path)
    lockedDirectories.append(url)
  }

  // MARK: - Inspection

  func isPresent(_ step: WipeStep) -> Bool {
    let fm = FileManager.default
    switch step {
    case .bridgeKey:
      return [Self.bridgeKeyV2Service, Self.bridgeMetaV2Service, Self.bridgeService]
        .contains { keychain.has(service: $0, account: "blob") }
    case .wrappedKeys:
      return wrappedFileURLs.contains { fm.fileExists(atPath: $0.path) }
    case .teamDirectory:
      return teamDirectoryStore.hasData
    case .uploadToken:
      return Self.uploadAccounts.contains { keychain.has(service: Self.uploadService, account: $0) }
    case .cache:
      return fm.fileExists(atPath: cacheURL.path)
    case .rollbackFlag:
      return fm.fileExists(atPath: flagURL.path)
    }
  }

  /// The wipe's own operations in the log (deletes, clears, removes), without
  /// the seeding writes.
  var wipeOps: [String] {
    log.entries.filter { !$0.hasPrefix("write ") }
  }
}

/// Seeds the rollback flag with the real AutoFill writer, as the extension does.
func seedRollbackFlag(in directory: URL) async throws {
  let payload = RollbackFlagPayload(
    expectedCounter: 7, observedCounter: 6, headerIssuedAt: nil,
    lastSuccessfulRefreshAt: nil, rejectionKind: .counterMismatch)
  try await AppGroupRollbackFlagWriter(directory: directory)
    .writeFlag(payload: payload, vaultKey: SymmetricKey(size: .bits256))
}

/// An isolated UserDefaults suite for a `PasskeyRequirementStore`.
func makeIsolatedPasskeyDefaults() -> (UserDefaults, String) {
  let name = "com.test.vault-material.passkey.\(UUID().uuidString)"
  return (UserDefaults(suiteName: name)!, name)
}
