import Foundation
import XCTest

@testable import PasswdSSOApp
@testable import Shared

@MainActor
final class ServerURLSetupViewModelTests: XCTestCase {
  private struct DiscardFailed: Error {}

  private func makeIsolatedDefaults() -> (UserDefaults, String) {
    let name = "com.test.server-url-setup.\(UUID().uuidString)"
    return (UserDefaults(suiteName: name)!, name)
  }

  func testDiscardsTokensUnlessReverifyingTheSameServer() throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    var discards = 0
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: { discards += 1 },
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: {}
    )

    // No readable previous config: Keychain tokens may still survive lost
    // defaults, so they are discarded too.
    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://a.example")!))
    XCTAssertEqual(discards, 1)

    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://a.example")!))
    XCTAssertEqual(discards, 1, "re-verifying the same server keeps its tokens")

    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://b.example")!))
    XCTAssertEqual(discards, 2, "a different server must not inherit the previous server's tokens")
    XCTAssertEqual(loadServerConfig(defaults: defaults)?.baseURL, URL(string: "https://b.example")!)
  }

  func testFailedDiscardLeavesThePreviousServerConfigured() throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    saveServerConfig(ServerConfig(baseURL: URL(string: "https://a.example")!), defaults: defaults)
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: { throw DiscardFailed() },
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: {}
    )

    XCTAssertThrowsError(try viewModel.persist(ServerConfig(baseURL: URL(string: "https://b.example")!)))
    XCTAssertEqual(loadServerConfig(defaults: defaults)?.baseURL, URL(string: "https://a.example")!)
  }

  // MARK: - Server change ends the session and wipes the material (plan C8)

  func testServerChange_wipesMaterialAndEndsContext() async throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    saveServerConfig(ServerConfig(baseURL: URL(string: "https://a.example")!), defaults: defaults)
    try fixture.seedAllButRollbackFlag()
    try await seedRollbackFlag(in: fixture.vaultDirectory)
    let ended = HookCallCounter()
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: {},
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: { ended.record() }
    )

    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://b.example")!))

    for step in WipeStep.allCases {
      XCTAssertFalse(fixture.isPresent(step), "\(step) of the previous server must be gone")
    }
    XCTAssertEqual(ended.count, 1)
    XCTAssertEqual(loadServerConfig(defaults: defaults)?.baseURL, URL(string: "https://b.example")!)
  }

  func testServerChange_wipeFails_keepsOldServerAndTokens() throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    saveServerConfig(ServerConfig(baseURL: URL(string: "https://a.example")!), defaults: defaults)
    try fixture.seedAllButRollbackFlag()
    fixture.teamDirectoryStore.failClear(with: InjectedFailure(step: "team-directory"))
    let tokenStore = HostTokenStore(service: "com.test.server-url-setup.tokens", keychain: fixture.keychain)
    try tokenStore.saveTokens(access: "acc_a", refresh: "ref_a", expiresAt: Date().addingTimeInterval(3600))
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: { try tokenStore.deleteAll() },
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: {}
    )

    XCTAssertThrowsError(try viewModel.persist(ServerConfig(baseURL: URL(string: "https://b.example")!)))

    XCTAssertEqual(loadServerConfig(defaults: defaults)?.baseURL, URL(string: "https://a.example")!)
    XCTAssertEqual(try tokenStore.loadAccess()?.token, "acc_a")
    XCTAssertEqual(try tokenStore.loadRefresh(), "ref_a")
  }

  func testFirstSetup_noConfigAndNoMaterial_succeeds() throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: {},
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: {}
    )

    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://a.example")!))

    XCTAssertEqual(loadServerConfig(defaults: defaults)?.baseURL, URL(string: "https://a.example")!)
  }

  /// Keychain material can outlive lost defaults, so an unreadable previous
  /// config counts as a change.
  func testNoPreviousConfig_materialPresent_isWiped() async throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    try fixture.seedAllButRollbackFlag()
    try await seedRollbackFlag(in: fixture.vaultDirectory)
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: {},
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: {}
    )

    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://a.example")!))

    for step in WipeStep.allCases {
      XCTAssertFalse(fixture.isPresent(step), "\(step) must be gone")
    }
  }

  func testReverifyingTheSameServer_doesNotWipe() throws {
    let (defaults, name) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: name) }
    let fixture = try VaultMaterialFixture()
    defer { fixture.cleanUp() }
    saveServerConfig(ServerConfig(baseURL: URL(string: "https://a.example")!), defaults: defaults)
    try fixture.seedAllButRollbackFlag()
    let ended = HookCallCounter()
    let viewModel = ServerURLSetupViewModel(
      defaults: defaults,
      discardPreviousServerTokens: {},
      localVaultMaterial: fixture.makeMaterial(),
      onVaultContextEnded: { ended.record() }
    )

    try viewModel.persist(ServerConfig(baseURL: URL(string: "https://a.example")!))

    for step in WipeStep.allCases where step != .rollbackFlag {
      XCTAssertTrue(fixture.isPresent(step), "\(step) must survive re-verifying the same server")
    }
    XCTAssertEqual(ended.count, 0)
  }
}
