import CryptoKit
import Foundation
import XCTest

@testable import PasswdSSOApp
@testable import Shared

/// Sign-in invalidates the previous sign-in's vault material (plan C2–C5):
/// end the in-memory session → exchange → wipe → save, fail-closed after the
/// exchange, nothing wiped before it.
final class AuthCoordinatorSignInWipeTests: XCTestCase {
  private static let tokenService = "com.test.signin-wipe.tokens"
  private let config = ServerConfig(baseURL: URL(string: "https://test.passwd-sso.example")!)
  private let callbackURL = URL(string: "passwd-sso://auth/callback?code=code-1&state=state-1")!

  private var fixture: VaultMaterialFixture!
  private var tokenStore: HostTokenStore!
  private var passkeyDefaults: UserDefaults!
  private var passkeySuiteName: String!

  override func setUpWithError() throws {
    try super.setUpWithError()
    fixture = try VaultMaterialFixture()
    // Same op-logging keychain as the material, so token writes and wipe
    // deletes land in one ordered log.
    tokenStore = HostTokenStore(service: Self.tokenService, keychain: fixture.keychain)
    (passkeyDefaults, passkeySuiteName) = makeIsolatedPasskeyDefaults()
  }

  override func tearDown() {
    fixture?.cleanUp()
    passkeyDefaults?.removePersistentDomain(forName: passkeySuiteName)
    super.tearDown()
  }

  private func makeCoordinator(
    material: LocalVaultMaterial? = nil,
    trustService: ServerTrustService = ServerTrustService(keychain: FakeKeychain()),
    onSessionStarting: @escaping @Sendable @MainActor () async -> Void = {}
  ) -> AuthCoordinator {
    AuthCoordinator(
      serverConfig: config,
      tokenStore: tokenStore,
      trustService: trustService,
      localVaultMaterial: material ?? fixture.makeMaterial(),
      passkeyRequirement: PasskeyRequirementStore(defaults: passkeyDefaults),
      onSessionStarting: onSessionStarting
    )
  }

  private static let newSession: @Sendable (String) async throws -> TokenExchangeResponse = { _ in
    TokenExchangeResponse(accessToken: "acc_Y", refreshToken: "ref_Y", expiresIn: 3600, tokenType: "DPoP")
  }

  private func seedPreviousSignIn() async throws {
    try fixture.seedAllButRollbackFlag(userId: "user-X")
    try await seedRollbackFlag(in: fixture.vaultDirectory)
    try tokenStore.saveTokens(access: "acc_X", refresh: "ref_X", expiresAt: Date().addingTimeInterval(3600))
  }

  private func assertMaterialRemains(file: StaticString = #filePath, line: UInt = #line) {
    for step in WipeStep.allCases {
      XCTAssertTrue(fixture.isPresent(step), "\(step) must survive a sign-in that failed before the exchange succeeded", file: file, line: line)
    }
  }

  // MARK: - AC2: order and fail-closed

  func testCompleteSignIn_wipesBeforeSavingTokens() async throws {
    try await seedPreviousSignIn()
    fixture.log.reset()
    let coordinator = makeCoordinator(material: fixture.makeMaterial(removeFile: fixture.loggingRemoveFile()))

    _ = try await coordinator.completeSignIn(
      callbackURL: callbackURL, expectedState: "state-1", exchange: Self.newSession)

    let entries = fixture.log.entries
    let lastWipeOp = try XCTUnwrap(entries.lastIndex(of: "remove \(AppGroupRollbackFlagWriter.fileName)"))
    let firstTokenWrite = try XCTUnwrap(entries.firstIndex { $0.hasPrefix("write \(Self.tokenService):") })
    XCTAssertLessThan(lastWipeOp, firstTokenWrite, "the whole wipe must precede the token save")
  }

  func testCompleteSignIn_wipeFailsAtLastStep_storeFailedAndOldTokensKept() async throws {
    try await seedPreviousSignIn()
    let coordinator = makeCoordinator(
      material: fixture.makeMaterial(removeFile: fixture.loggingRemoveFile(failingAt: fixture.flagURL)))

    do {
      _ = try await coordinator.completeSignIn(
        callbackURL: callbackURL, expectedState: "state-1", exchange: Self.newSession)
      XCTFail("expected storeFailed")
    } catch {
      XCTAssertEqual(error as? AuthError, .storeFailed)
    }
    XCTAssertEqual(try tokenStore.loadAccess()?.token, "acc_X", "no token may be written after a failed wipe")
    XCTAssertEqual(try tokenStore.loadRefresh(), "ref_X")
  }

  func testCompleteSignIn_freshInstall_succeedsAndStoresTokens() async throws {
    let coordinator = makeCoordinator()

    let pair = try await coordinator.completeSignIn(
      callbackURL: callbackURL, expectedState: "state-1", exchange: Self.newSession)

    XCTAssertEqual(pair.accessToken, "acc_Y")
    XCTAssertEqual(try tokenStore.loadAccess()?.token, "acc_Y")
    XCTAssertEqual(try tokenStore.loadRefresh(), "ref_Y")
  }

  /// The session-start hook runs as the first step of `startSignIn`, before the
  /// trust probe — so it ran even though the sign-in never reached the exchange,
  /// which in turn left the persisted material alone.
  func testStartSignIn_endsSessionFirst_andTrustFailureKeepsMaterial() async throws {
    try await seedPreviousSignIn()
    let counter = HookCallCounter()
    let trust = ServerTrustService(keychain: FakeKeychain()) { _, _, _ in
      throw ServerTrustError.pinMismatch
    }
    let coordinator = makeCoordinator(trustService: trust, onSessionStarting: { counter.record() })

    do {
      _ = try await coordinator.startSignIn(presentationContext: StubPresentationContext())
      XCTFail("expected serverTrustFailed")
    } catch {
      XCTAssertEqual(error as? AuthError, .serverTrustFailed)
    }
    XCTAssertEqual(counter.count, 1, "onSessionStarting must run before the trust probe")
    assertMaterialRemains()
  }

  // MARK: - AC3: failures before the exchange succeeds keep the material

  func testCompleteSignIn_stateMismatch_keepsMaterial() async throws {
    try await seedPreviousSignIn()
    let coordinator = makeCoordinator()

    do {
      _ = try await coordinator.completeSignIn(
        callbackURL: callbackURL, expectedState: "other-state", exchange: Self.newSession)
      XCTFail("expected stateMismatch")
    } catch {
      XCTAssertEqual(error as? AuthError, .stateMismatch)
    }
    assertMaterialRemains()
    XCTAssertEqual(try tokenStore.loadAccess()?.token, "acc_X")
  }

  func testCompleteSignIn_passkeyRequired_recordsRefusalAndKeepsMaterial() async throws {
    try await seedPreviousSignIn()
    let coordinator = makeCoordinator()
    let refused = URL(string: "passwd-sso://auth/callback?error=passkey_required&state=state-1")!

    do {
      _ = try await coordinator.completeSignIn(
        callbackURL: refused, expectedState: "state-1", exchange: Self.newSession)
      XCTFail("expected passkeyRequired")
    } catch {
      XCTAssertEqual(error as? AuthError, .passkeyRequired)
    }
    XCTAssertTrue(PasskeyRequirementStore(defaults: passkeyDefaults).isRequired)
    assertMaterialRemains()
  }

  func testCompleteSignIn_exchangeFails_keepsMaterial() async throws {
    try await seedPreviousSignIn()
    let coordinator = makeCoordinator()

    do {
      _ = try await coordinator.completeSignIn(
        callbackURL: callbackURL, expectedState: "state-1",
        exchange: { _ in throw MobileAPIError.serverError(status: 500) })
      XCTFail("expected tokenExchangeFailed")
    } catch {
      XCTAssertEqual(error as? AuthError, .tokenExchangeFailed(.serverError(status: 500)))
    }
    assertMaterialRemains()
    XCTAssertEqual(try tokenStore.loadAccess()?.token, "acc_X")
  }

  // MARK: - AC4 / C5: first unlock after a sign-in is passphrase-only

  /// Regression for the observed defect: a re-sign-in reached the vault with
  /// Face ID alone. Seeds a biometric-unlockable X state, proves it unlocks as
  /// `user-X`, signs in, and requires the biometric path to be gone.
  ///
  /// Red proof (scratch copy): delete the `do { try localVaultMaterial.wipe() }
  /// catch { … }` block in `completeSignIn` → the unlock recovers `user-X`.
  func testFirstUnlockAfterSignIn_isPassphraseOnly() async throws {
    let blob = try fixture.bridgeKeyStore.create()
    let cacheKey = try deriveCacheVaultKey(bridgeKey: blob.bridgeKey)
    let vaultKeyBytes = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
    let (cipher, iv, tag) = try encryptAESGCM(plaintext: vaultKeyBytes, key: cacheKey)
    try fixture.wrappedKeyStore.saveVaultKey(
      WrappedVaultKey(ciphertext: cipher, iv: iv, authTag: tag, issuedAt: Date(), userId: "user-X"))
    try tokenStore.saveTokens(access: "acc_X", refresh: "ref_X", expiresAt: Date().addingTimeInterval(3600))

    let unlocker = VaultUnlocker(
      apiClient: MobileAPIClient(
        serverURL: config.baseURL, signer: FakeSigner(), jwk: [:],
        tokenStore: HostTokenStore(service: "com.test.signin-wipe.unlocker", keychain: FakeKeychain()),
        urlSession: makeSession()),
      bridgeKeyStore: fixture.bridgeKeyStore,
      wrappedKeyStore: fixture.wrappedKeyStore,
      cacheURL: fixture.cacheURL
    )
    // Precondition: the seeded state really is Face ID-unlockable as user-X.
    XCTAssertTrue(unlocker.biometricUnlockAvailable())
    let before = try await unlocker.unlockWithBiometrics(reason: "test")
    XCTAssertEqual(before.userId, "user-X")

    _ = try await makeCoordinator().completeSignIn(
      callbackURL: callbackURL, expectedState: "state-1", exchange: Self.newSession)

    XCTAssertFalse(unlocker.biometricUnlockAvailable(), "the first unlock after a sign-in needs the passphrase")
    do {
      let after = try await unlocker.unlockWithBiometrics(reason: "test")
      XCTFail("biometric unlock recovered \(after.userId) after a new sign-in")
    } catch {
      XCTAssertEqual(error as? VaultUnlockError, .biometricUnavailable)
    }
  }
}
