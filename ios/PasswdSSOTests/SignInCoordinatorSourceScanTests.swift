import Foundation
import XCTest

/// Source gate for plan C2's single sign-in factory: a coordinator built anywhere
/// else compiles with `onSessionStarting: {}` and passes every behaviour test,
/// while silently leaving the previous account's in-memory vault context alive.
/// Surface-form check: it closes the `AuthCoordinator(` / `.init(` spellings, not
/// every conceivable one.
///
/// Prove-red (RT7): add a third `AuthCoordinator(` construction under
/// PasswdSSOApp/ → this fails.
final class SignInCoordinatorSourceScanTests: XCTestCase {
  // #filePath, not #file, and a non-swallowing `try`: see DemoModeStateTests.
  private static let appRoot = URL(filePath: #filePath)
    .deletingLastPathComponent()   // PasswdSSOTests/
    .deletingLastPathComponent()   // ios/
    .appending(path: "PasswdSSOApp", directoryHint: .isDirectory)

  func testAuthCoordinatorIsConstructedOnlyAtTheTwoRecordedSites() throws {
    let construction = try Regex(#"AuthCoordinator(\.init)?\("#)
    var sites: [String] = []
    var scanned = 0

    let enumerator = try XCTUnwrap(FileManager.default.enumerator(
      at: Self.appRoot, includingPropertiesForKeys: nil))
    for case let url as URL in enumerator where url.pathExtension == "swift" {
      scanned += 1
      let source = try String(contentsOf: url, encoding: .utf8)
      for (index, line) in source.split(separator: "\n", omittingEmptySubsequences: false).enumerated()
      where line.contains(construction) {
        sites.append("\(url.lastPathComponent):\(index + 1)")
      }
    }

    XCTAssertGreaterThan(scanned, 20, "the scan must have read the app sources (found \(scanned) files)")
    XCTAssertEqual(
      sites.map { $0.split(separator: ":")[0] }.sorted(), ["RootView.swift", "SessionRestorer.swift"],
      "AuthCoordinator may only be built in RootView.makeSignInCoordinator and SessionRestorer.live; found \(sites)")
  }

  /// Positive control: the RootView site is the factory, not some other RootView
  /// method, and the factory passes the session-ending hook and the production
  /// material.
  func testRootViewConstructionIsInsideMakeSignInCoordinator() throws {
    let source = try String(
      contentsOf: Self.appRoot.appending(path: "Views/RootView.swift", directoryHint: .notDirectory),
      encoding: .utf8)
    let factory = try XCTUnwrap(source.range(of: "private func makeSignInCoordinator(config: ServerConfig)"))
    let construction = try XCTUnwrap(source.range(of: "AuthCoordinator("))
    let factoryEnd = try XCTUnwrap(source.range(of: "\n  }\n", range: factory.upperBound..<source.endIndex))
    XCTAssertTrue(
      construction.lowerBound > factory.upperBound && construction.lowerBound < factoryEnd.lowerBound,
      "RootView's AuthCoordinator construction must be inside makeSignInCoordinator")
    let body = source[factory.upperBound..<factoryEnd.lowerBound]
    XCTAssertTrue(body.contains("onSessionStarting: { @MainActor in context.end() }"), "the factory must end the vault session")
    XCTAssertTrue(body.contains("localVaultMaterial: .production()"), "the factory must wipe the production material")
  }
}
