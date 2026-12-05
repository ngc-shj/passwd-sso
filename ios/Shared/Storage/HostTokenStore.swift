import Foundation
import Security

// Per plan §"Shared Storage Contract":
// access_token, refresh_token, dpop_nonce → per-app Keychain ONLY.
// NO shared access group, NO biometric ACL (host app reads on every foreground).
// kSecAttrAccessibleWhenUnlockedThisDeviceOnly, Synchronizable=false.

/// Stores iOS access/refresh tokens and the last DPoP-Nonce in the per-app Keychain.
public final class HostTokenStore: Sendable {

  public enum Error: Swift.Error, Equatable {
    case keychainError(OSStatus)
    case decodeFailed
  }

  private let service: String
  private let keychain: KeychainAccessor

  /// Process-wide, not per instance: every store over the same Keychain items
  /// must serialize, or a compare-and-set could interleave with another
  /// instance's write or delete.
  private static let writeLock = NSLock()

  /// Stable identifier for this token store's Keychain item. Used as the
  /// process-global refresh single-flight key so every `MobileAPIClient` backed
  /// by the same Keychain item shares one refresh at a time.
  public var serviceIdentifier: String { service }

  private enum Account: String {
    case accessToken = "access_token"
    case refreshToken = "refresh_token"
    case dpopNonce = "dpop_nonce"
    // Stores access-token expiry as ISO-8601 string alongside the token.
    case accessTokenExpiry = "access_token_expiry"
  }

  public init(
    service: String = "com.passwd-sso.host-tokens",
    keychain: KeychainAccessor = SystemKeychainAccessor()
  ) {
    self.service = service
    self.keychain = keychain
  }

  // MARK: - Token lifecycle

  public func saveTokens(access: String, refresh: String, expiresAt: Date) throws {
    try Self.writeLock.withLock {
      try writeTokens(access: access, refresh: refresh, expiresAt: expiresAt)
    }
  }

  /// Compare-and-set for a refresh rotation: writes the pair only while the
  /// stored refresh token is still `expectedRefresh` (the one the caller
  /// presented). Returns false and writes nothing when it changed or is gone —
  /// a sign-out or a new sign-in replaced the session, and the rotated pair of
  /// the old one must not be adopted.
  public func saveTokens(
    access: String, refresh: String, expiresAt: Date, replacingRefresh expectedRefresh: String
  ) throws -> Bool {
    try Self.writeLock.withLock {
      guard try loadRefresh() == expectedRefresh else { return false }
      try writeTokens(access: access, refresh: refresh, expiresAt: expiresAt)
      return true
    }
  }

  private func writeTokens(access: String, refresh: String, expiresAt: Date) throws {
    let expiryString = ISO8601DateFormatter().string(from: expiresAt)
    // Write order: refresh FIRST, expiry SECOND, access LAST.
    // A partial write (crash mid-sequence) must never leave a new access token paired
    // with an old refresh token — that would trigger replay detection on the next
    // refresh (old refresh reused → family revoke → forced sign-out). Writing refresh
    // before access ensures (new-or-old refresh) is always ≥ epoch of the access token.
    try save(string: refresh, account: .refreshToken)
    try save(string: expiryString, account: .accessTokenExpiry)
    try save(string: access, account: .accessToken)
  }

  public func loadAccess() throws -> (token: String, expiresAt: Date)? {
    guard let token = try loadString(account: .accessToken) else { return nil }
    guard let expiryString = try loadString(account: .accessTokenExpiry) else { return nil }
    guard let expiresAt = ISO8601DateFormatter().date(from: expiryString) else {
      throw Error.decodeFailed
    }
    return (token, expiresAt)
  }

  public func loadRefresh() throws -> String? {
    try loadString(account: .refreshToken)
  }

  // MARK: - Nonce

  public func saveNonce(_ nonce: String) throws {
    try save(string: nonce, account: .dpopNonce)
  }

  public func loadNonce() throws -> String? {
    try loadString(account: .dpopNonce)
  }

  // MARK: - Delete

  public func deleteAll() throws {
    // Under the write lock so a compare-and-set cannot pass its compare, lose
    // the race to this delete, and then write the old session back.
    try Self.writeLock.withLock {
      for account in [Account.accessToken, .refreshToken, .dpopNonce, .accessTokenExpiry] {
        let status = keychain.delete(query: baseQuery(account: account))
        guard status == errSecSuccess || status == errSecItemNotFound else {
          throw Error.keychainError(status)
        }
      }
    }
  }

  // MARK: - Private helpers

  private func baseQuery(account: Account) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account.rawValue,
      // Per-app Keychain: no kSecAttrAccessGroup — host app only.
      kSecAttrSynchronizable as String: false,
    ]
  }

  private func save(string: String, account: Account) throws {
    guard let data = string.data(using: .utf8) else { throw Error.decodeFailed }
    var query = baseQuery(account: account)
    query[kSecValueData as String] = data
    query[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly

    let status = keychain.add(query: query)
    if status == errSecDuplicateItem {
      let updateStatus = keychain.update(
        query: baseQuery(account: account),
        attributes: [kSecValueData as String: data]
      )
      guard updateStatus == errSecSuccess else { throw Error.keychainError(updateStatus) }
    } else if status != errSecSuccess {
      throw Error.keychainError(status)
    }
  }

  private func loadString(account: Account) throws -> String? {
    var query = baseQuery(account: account)
    query[kSecReturnData as String] = true

    let (status, data) = keychain.copyMatching(query: query)
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess, let data else { throw Error.keychainError(status) }
    guard let string = String(data: data, encoding: .utf8) else { throw Error.decodeFailed }
    return string
  }
}
