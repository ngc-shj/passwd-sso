import Foundation

/// The vault UI's lock state as the host app's background writers see it: the
/// AutoFill upload-token staging and the QuickType identity registration ask it
/// at their write point, so neither lands while the vault is locked, whatever
/// order the lock and an in-flight writer interleave.
///
/// Starts locked. Only a completed unlock opens it (`VaultSessionContext.set`);
/// `AutoLockService.lock()` / `signOut` and `VaultSessionContext.end()` close it.
/// The one production instance belongs to `VaultSessionContext` — a second gate
/// is a gate nothing closes (`VaultLockGateSourceScanTests`).
public final class VaultLockGate: @unchecked Sendable {
  private let lock = NSLock()
  private var unlocked = false

  public init() {}

  public func markUnlocked() {
    lock.lock()
    defer { lock.unlock() }
    unlocked = true
  }

  public func markLocked() {
    lock.lock()
    defer { lock.unlock() }
    unlocked = false
  }

  public func isUnlocked() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return unlocked
  }

  /// Runs `body` only while unlocked, holding the gate's lock for the whole run:
  /// a `markLocked()` cannot land while `body` is in progress, and no `body`
  /// starts after it. Returns `nil` when locked.
  ///
  /// `body` must be synchronous and short, must not call this gate (`NSLock` is
  /// not recursive), and must not run main-actor code — `lock()` on the main
  /// thread waits for it. Its one production body is the upload-token Keychain
  /// save.
  public func performIfUnlocked<T>(_ body: () throws -> T) rethrows -> T? {
    lock.lock()
    defer { lock.unlock() }
    guard unlocked else { return nil }
    return try body()
  }
}
