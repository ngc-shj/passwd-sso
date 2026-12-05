import Foundation
import XCTest

@testable import Shared

/// The host app's lock state for its background writers (plan C1).
final class VaultLockGateTests: XCTestCase {
  private struct BodyFailure: Error {}

  func testInitiallyLocked() {
    XCTAssertFalse(VaultLockGate().isUnlocked())
  }

  func testMarkUnlockedAndMarkLockedFlipTheFlag() {
    let gate = VaultLockGate()

    gate.markUnlocked()
    XCTAssertTrue(gate.isUnlocked())

    gate.markLocked()
    XCTAssertFalse(gate.isUnlocked())
  }

  func testPerformIfUnlocked_locked_skipsBodyAndReturnsNil() {
    let gate = VaultLockGate()
    var ran = false

    let result: Int? = gate.performIfUnlocked {
      ran = true
      return 1
    }

    XCTAssertNil(result)
    XCTAssertFalse(ran)
  }

  func testPerformIfUnlocked_unlocked_runsBodyAndReturnsItsValue() {
    let gate = VaultLockGate()
    gate.markUnlocked()

    let result: Int? = gate.performIfUnlocked { 42 }

    XCTAssertEqual(result, 42)
  }

  /// A throwing body must release the gate's lock: a later `markLocked()` (on
  /// another thread, so a held lock fails the bounded wait instead of hanging the
  /// test) returns.
  func testPerformIfUnlocked_throwingBody_releasesTheLock() {
    let gate = VaultLockGate()
    gate.markUnlocked()

    XCTAssertThrowsError(try gate.performIfUnlocked { throw BodyFailure() })

    let returned = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      gate.markLocked()
      returned.signal()
    }
    XCTAssertEqual(returned.wait(timeout: .now() + 5), .success, "markLocked() must not block after a throwing body")
    XCTAssertFalse(gate.isUnlocked())
  }

  /// `markLocked()` from another thread waits for a body in progress. One-sided:
  /// a slow scheduler can only make this pass falsely, never fail falsely. The
  /// body must not call the gate (`NSLock` is not recursive), so it only waits.
  func testMarkLocked_waitsForABodyInProgress() {
    let gate = VaultLockGate()
    gate.markUnlocked()
    let bodyEntered = DispatchSemaphore(value: 0)
    let releaseBody = DispatchSemaphore(value: 0)
    let markLockedReturned = DispatchSemaphore(value: 0)
    let bodyFinished = DispatchSemaphore(value: 0)

    DispatchQueue.global().async {
      _ = gate.performIfUnlocked {
        bodyEntered.signal()
        _ = releaseBody.wait(timeout: .now() + 5)
      }
      bodyFinished.signal()
    }
    XCTAssertEqual(bodyEntered.wait(timeout: .now() + 5), .success)

    DispatchQueue.global().async {
      gate.markLocked()
      markLockedReturned.signal()
    }
    XCTAssertEqual(
      markLockedReturned.wait(timeout: .now() + 0.3), .timedOut,
      "markLocked() returned while the body still held the gate")

    releaseBody.signal()
    XCTAssertEqual(markLockedReturned.wait(timeout: .now() + 5), .success)
    XCTAssertEqual(bodyFinished.wait(timeout: .now() + 5), .success)
    XCTAssertFalse(gate.isUnlocked())
  }
}
