import Foundation

// MARK: - Wrapped key models

public struct WrappedVaultKey: Sendable, Codable, Equatable {
  public let ciphertext: Data
  public let iv: Data
  public let authTag: Data
  public let issuedAt: Date
  /// userId captured at passphrase unlock. Optional so pre-existing files (written
  /// before this field existed) decode with `nil`; the biometric re-unlock path
  /// reads it to drive a cacheless resync when the local cache is stale. Non-secret
  /// (already travels in the cache header + unlock response).
  public let userId: String?

  public init(
    ciphertext: Data,
    iv: Data,
    authTag: Data,
    issuedAt: Date,
    userId: String? = nil
  ) {
    self.ciphertext = ciphertext
    self.iv = iv
    self.authTag = authTag
    self.issuedAt = issuedAt
    self.userId = userId
  }
}

public struct WrappedTeamKey: Sendable, Codable, Equatable {
  public let teamId: String
  public let ciphertext: Data
  public let iv: Data
  public let authTag: Data
  public let issuedAt: Date
  public let teamKeyVersion: Int

  public init(
    teamId: String,
    ciphertext: Data,
    iv: Data,
    authTag: Data,
    issuedAt: Date,
    teamKeyVersion: Int
  ) {
    self.teamId = teamId
    self.ciphertext = ciphertext
    self.iv = iv
    self.authTag = authTag
    self.issuedAt = issuedAt
    self.teamKeyVersion = teamKeyVersion
  }
}

/// The account ECDH private key (PKCS#8), wrapped under cacheKey with a
/// `buildLocalWrapAAD(kind:"ecdh", userId:)` binding. Persisted so sync (incl.
/// background, post-biometric) can unwrap team keys without the vault secretKey.
public struct WrappedECDHPrivateKey: Sendable, Codable, Equatable {
  public let ciphertext: Data
  public let iv: Data
  public let authTag: Data
  public let issuedAt: Date

  public init(ciphertext: Data, iv: Data, authTag: Data, issuedAt: Date) {
    self.ciphertext = ciphertext
    self.iv = iv
    self.authTag = authTag
    self.issuedAt = issuedAt
  }
}

/// The server-presence auth hash (plan D3/C2/C7), wrapped under cacheKey with a
/// `buildLocalWrapAAD(kind:"authHash", userId:)` binding — same cacheKey as the
/// vault key, so the biometric path can re-present it without recomputing HKDF
/// from the secretKey (which does not survive biometric unlock).
public struct WrappedAuthHash: Sendable, Codable, Equatable {
  public let ciphertext: Data
  public let iv: Data
  public let authTag: Data
  public let issuedAt: Date

  public init(ciphertext: Data, iv: Data, authTag: Data, issuedAt: Date) {
    self.ciphertext = ciphertext
    self.iv = iv
    self.authTag = authTag
    self.issuedAt = issuedAt
  }
}

// MARK: - Protocol

public protocol WrappedKeyStore: Sendable {
  func saveVaultKey(_ wrapped: WrappedVaultKey) throws
  func loadVaultKey() throws -> WrappedVaultKey?
  func saveTeamKeys(_ keys: [WrappedTeamKey]) throws
  func loadTeamKeys() throws -> [WrappedTeamKey]
  func clearTeamKeys() throws
  func saveECDHPrivateKey(_ wrapped: WrappedECDHPrivateKey) throws
  func loadECDHPrivateKey() throws -> WrappedECDHPrivateKey?
  func saveAuthHash(_ wrapped: WrappedAuthHash) throws
  func loadAuthHash() throws -> WrappedAuthHash?
  func deleteAuthHash() throws
  func clearAll() throws
}

// MARK: - App Group implementation

/// Persists wrapped keys as JSON files in the App Group container.
/// All writes are atomic: `.tmp` → fsync → rename.
public struct AppGroupWrappedKeyStore: WrappedKeyStore, Sendable {
  /// Root that holds the `vault/` directory. `nil` = the App Group container;
  /// tests pass a temp directory to exercise this production type.
  private let baseDirectory: URL?

  public init() {
    self.baseDirectory = nil
  }

  init(baseDirectory: URL) {
    self.baseDirectory = baseDirectory
  }

  // MARK: - Vault key

  public func saveVaultKey(_ wrapped: WrappedVaultKey) throws {
    let data = try JSONEncoder().encode(wrapped)
    try atomicWrite(data: data, to: vaultKeyURL())
  }

  public func loadVaultKey() throws -> WrappedVaultKey? {
    let url = try vaultKeyURL()
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(WrappedVaultKey.self, from: data)
  }

  // MARK: - Team keys

  public func saveTeamKeys(_ keys: [WrappedTeamKey]) throws {
    let data = try JSONEncoder().encode(keys)
    try atomicWrite(data: data, to: teamKeysURL())
  }

  public func loadTeamKeys() throws -> [WrappedTeamKey] {
    let url = try teamKeysURL()
    guard FileManager.default.fileExists(atPath: url.path) else { return [] }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode([WrappedTeamKey].self, from: data)
  }

  public func clearTeamKeys() throws {
    let path = try teamKeysURL().path
    if FileManager.default.fileExists(atPath: path) {
      try FileManager.default.removeItem(atPath: path)
    }
  }

  // MARK: - ECDH private key

  public func saveECDHPrivateKey(_ wrapped: WrappedECDHPrivateKey) throws {
    let data = try JSONEncoder().encode(wrapped)
    try atomicWrite(data: data, to: ecdhPrivateKeyURL())
  }

  public func loadECDHPrivateKey() throws -> WrappedECDHPrivateKey? {
    let url = try ecdhPrivateKeyURL()
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(WrappedECDHPrivateKey.self, from: data)
  }

  // MARK: - Auth hash

  public func saveAuthHash(_ wrapped: WrappedAuthHash) throws {
    let data = try JSONEncoder().encode(wrapped)
    try atomicWrite(data: data, to: authHashURL())
  }

  public func loadAuthHash() throws -> WrappedAuthHash? {
    let url = try authHashURL()
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(WrappedAuthHash.self, from: data)
  }

  public func deleteAuthHash() throws {
    let path = try authHashURL().path
    if FileManager.default.fileExists(atPath: path) {
      try FileManager.default.removeItem(atPath: path)
    }
  }

  // MARK: - Clear

  /// Attempts every file before rethrowing the first error, so one undeletable
  /// file does not leave the others behind.
  public func clearAll() throws {
    let fm = FileManager.default
    var firstError: Error?
    for path in [
      try vaultKeyURL().path, try teamKeysURL().path, try ecdhPrivateKeyURL().path,
      try authHashURL().path,
    ] {
      guard fm.fileExists(atPath: path) else { continue }
      do {
        try fm.removeItem(atPath: path)
      } catch {
        if firstError == nil { firstError = error }
      }
    }
    if let firstError { throw firstError }
  }

  // MARK: - Private helpers

  private func vaultKeyURL() throws -> URL {
    try vaultDirectory()
      .appending(path: "wrapped-vault-key.json", directoryHint: .notDirectory)
  }

  private func teamKeysURL() throws -> URL {
    try vaultDirectory()
      .appending(path: "wrapped-team-keys.json", directoryHint: .notDirectory)
  }

  private func ecdhPrivateKeyURL() throws -> URL {
    try vaultDirectory()
      .appending(path: "wrapped-ecdh-private-key.json", directoryHint: .notDirectory)
  }

  private func authHashURL() throws -> URL {
    try vaultDirectory()
      .appending(path: "wrapped-auth-hash.json", directoryHint: .notDirectory)
  }

  private func vaultDirectory() throws -> URL {
    try (baseDirectory ?? AppGroupContainer.url())
      .appending(path: "vault", directoryHint: .isDirectory)
  }

  private func atomicWrite(data: Data, to url: URL) throws {
    if baseDirectory == nil {
      try AppGroupContainer.ensureDirectoryExists()
    } else {
      try FileManager.default.createDirectory(at: vaultDirectory(), withIntermediateDirectories: true)
    }
    let tmpURL = url.deletingLastPathComponent()
      .appending(path: url.lastPathComponent + ".tmp", directoryHint: .notDirectory)
    try data.write(to: tmpURL, options: .atomic)
    _ = try FileManager.default.replaceItemAt(url, withItemAt: tmpURL)
  }
}
