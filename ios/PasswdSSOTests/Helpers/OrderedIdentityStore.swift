import Foundation

@testable import Shared

/// Identity-store fake that records the order of the writes reaching it, so a
/// test can tell "replace, then the compensating removeAll" from "nothing" or
/// "replace only". `onReplace` runs inside `replace` — the event a mid-flight
/// lock is driven by. Always enabled.
final class OrderedIdentityStore: CredentialIdentityStoring, @unchecked Sendable {
  enum Op: Equatable {
    case replace
    case removeAll
    case add
  }

  private let lock = NSLock()
  private var recorded: [Op] = []
  private let onReplace: @Sendable () -> Void

  init(onReplace: @escaping @Sendable () -> Void = {}) {
    self.onReplace = onReplace
  }

  var ops: [Op] { lock.withLock { recorded } }

  func isEnabled() async -> Bool { true }

  func replace(passwords: [CredentialIdentitySpec], passkeys: [PasskeyIdentitySpec]) async {
    lock.withLock { recorded.append(.replace) }
    onReplace()
  }

  func add(passkeys: [PasskeyIdentitySpec]) async {
    lock.withLock { recorded.append(.add) }
  }

  func removeAll() async {
    lock.withLock { recorded.append(.removeAll) }
  }
}

/// A cache with no entries: enough for `refreshCredentialIdentities` to reach the
/// store (it replaces with whatever it decrypted, an empty set included).
func makeEmptyIdentityCache(userId: String) -> CacheData {
  CacheData(
    header: CacheHeader(
      cacheVersionCounter: 1,
      cacheIssuedAt: Date(),
      lastSuccessfulRefreshAt: Date(),
      entryCount: 0,
      hostInstallUUID: Data(repeating: 0x00, count: 16),
      userId: userId
    ),
    entries: Data("[]".utf8)
  )
}
