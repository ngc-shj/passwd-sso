import Foundation
import XCTest

@testable import PasswdSSOApp
@testable import Shared

/// Compare-and-set on the refresh-rotation persist (plan C7): a rotation from a
/// session that was replaced (sign-out, new sign-in) is never adopted.
final class HostTokenStoreCompareAndSetTests: XCTestCase {
  private var keychain: FakeKeychain!
  private var store: HostTokenStore!
  private let expiry = Date(timeIntervalSince1970: 1_800_000_000)

  override func setUp() {
    super.setUp()
    keychain = FakeKeychain()
    store = HostTokenStore(service: "com.test.token-cas", keychain: keychain)
  }

  func testMatchingRefresh_writesAndReturnsTrue() throws {
    try store.saveTokens(access: "acc_1", refresh: "ref_1", expiresAt: expiry)

    let swapped = try store.saveTokens(access: "acc_2", refresh: "ref_2", expiresAt: expiry, replacingRefresh: "ref_1")

    XCTAssertTrue(swapped)
    XCTAssertEqual(try store.loadAccess()?.token, "acc_2")
    XCTAssertEqual(try store.loadRefresh(), "ref_2")
  }

  func testChangedRefresh_writesNothingAndReturnsFalse() throws {
    try store.saveTokens(access: "acc_Y", refresh: "ref_Y", expiresAt: expiry)

    let swapped = try store.saveTokens(access: "acc_rot", refresh: "ref_rot", expiresAt: expiry, replacingRefresh: "ref_X")

    XCTAssertFalse(swapped)
    XCTAssertEqual(try store.loadAccess()?.token, "acc_Y")
    XCTAssertEqual(try store.loadRefresh(), "ref_Y")
  }

  func testNoStoredRefresh_writesNothingAndReturnsFalse() throws {
    let swapped = try store.saveTokens(access: "acc_rot", refresh: "ref_rot", expiresAt: expiry, replacingRefresh: "ref_X")

    XCTAssertFalse(swapped)
    XCTAssertNil(try store.loadAccess())
    XCTAssertNil(try store.loadRefresh())
  }

  /// The compare reads the shared Keychain item, not per-instance state.
  func testTwoInstancesOverOneKeychain_staleInstanceLosesTheSwap() throws {
    let other = HostTokenStore(service: "com.test.token-cas", keychain: keychain)
    try store.saveTokens(access: "acc_X", refresh: "ref_X", expiresAt: expiry)
    try other.saveTokens(access: "acc_Y", refresh: "ref_Y", expiresAt: expiry)

    let swapped = try store.saveTokens(access: "acc_rot", refresh: "ref_rot", expiresAt: expiry, replacingRefresh: "ref_X")

    XCTAssertFalse(swapped)
    XCTAssertEqual(try other.loadAccess()?.token, "acc_Y")
    XCTAssertEqual(try other.loadRefresh(), "ref_Y")
  }

  /// Same crash-safe order as the unconditional save: refresh, expiry, access.
  func testSwap_keepsTheSafeWriteOrder() throws {
    try store.saveTokens(access: "acc_1", refresh: "ref_1", expiresAt: expiry)
    keychain.writeLog = []

    _ = try store.saveTokens(access: "acc_2", refresh: "ref_2", expiresAt: expiry, replacingRefresh: "ref_1")

    XCTAssertEqual(keychain.writeLog, ["refresh_token", "access_token_expiry", "access_token"])
  }
}

/// The client side of C7: a refresh whose session was replaced while the
/// request was in flight throws `authenticationRequired` and writes nothing.
final class MobileAPIClientRefreshSwapTests: XCTestCase {
  private var tokenStore: HostTokenStore!
  private let serverURL = URL(string: "https://test.passwd-sso.example")!

  override func setUp() {
    super.setUp()
    tokenStore = HostTokenStore(service: "com.test.refresh-swap", keychain: FakeKeychain())
    MockURLProtocol.requestHandler = nil
  }

  override func tearDown() {
    MockURLProtocol.requestHandler = nil
    super.tearDown()
  }

  private func makeClient() -> MobileAPIClient {
    MobileAPIClient(
      serverURL: serverURL,
      signer: FakeSigner(),
      jwk: ["kty": "EC", "crv": "P-256", "x": "x", "y": "y"],
      tokenStore: tokenStore,
      urlSession: makeSession(),
      refreshCoordinator: TokenRefreshCoordinator()
    )
  }

  /// Stubs the refresh endpoint: runs `duringRefresh` (another session's write)
  /// before answering with a rotated pair of the presented family.
  private func stubRefresh(duringRefresh: @escaping (HostTokenStore) throws -> Void) {
    let store = tokenStore!
    MockURLProtocol.requestHandler = { request in
      if request.url?.path == "/api/mobile/token/refresh" {
        try duringRefresh(store)
        return (
          tokenResponseJSON(accessToken: "acc_rot", refreshToken: "ref_rot"),
          httpResponse(status: 200, url: request.url!)
        )
      }
      return (Data(), httpResponse(status: 200, url: request.url!))
    }
  }

  func testNewSignInDuringRefresh_throwsAndKeepsTheNewSession() async throws {
    try tokenStore.saveTokens(access: "acc_X", refresh: "ref_X", expiresAt: Date().addingTimeInterval(-10))
    stubRefresh { store in
      try store.saveTokens(access: "acc_Y", refresh: "ref_Y", expiresAt: Date().addingTimeInterval(3600))
    }

    do {
      try await makeClient().ensureValidSession()
      XCTFail("expected authenticationRequired")
    } catch {
      XCTAssertEqual(error as? MobileAPIError, .authenticationRequired)
    }
    XCTAssertEqual(try tokenStore.loadAccess()?.token, "acc_Y")
    XCTAssertEqual(try tokenStore.loadRefresh(), "ref_Y")
  }

  func testSignOutDuringRefresh_throwsAndLeavesNoTokens() async throws {
    try tokenStore.saveTokens(access: "acc_X", refresh: "ref_X", expiresAt: Date().addingTimeInterval(-10))
    stubRefresh { store in try store.deleteAll() }

    do {
      try await makeClient().ensureValidSession()
      XCTFail("expected authenticationRequired")
    } catch {
      XCTAssertEqual(error as? MobileAPIError, .authenticationRequired)
    }
    XCTAssertNil(try tokenStore.loadAccess())
    XCTAssertNil(try tokenStore.loadRefresh())
  }
}
