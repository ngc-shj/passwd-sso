import Foundation

/// The vault UI's lock state as the host app's background writers see it, asked
/// at each write point. The AutoFill upload-token save runs under the gate's
/// lock, so it never lands after a lock, whatever the interleaving. A QuickType
/// identity replace is an async XPC call and cannot run under the lock: it is
/// checked before and re-checked after, and a lock seen then is compensated with
/// `removeAll` — a replace straddling a lock stays registered until that
/// compensation runs (on resume, if the process was suspended in between), or
/// until the launch clear if the process is terminated first.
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
