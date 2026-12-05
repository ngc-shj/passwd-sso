import Foundation
import XCTest

/// Source gate for plan C1's construction rule: a second production
/// `VaultLockGate` is a gate nothing closes, a `markUnlocked()` outside the
/// unlock opens the gate without an unlock, and a defaulted gate parameter
/// reopens the class for every caller that omits it. Each compiles and passes
/// every behaviour test. Surface-form check: it closes the spellings below, not
/// every conceivable one; the runtime wiring is pinned by the composed tests.
///
/// Prove-red (RT7): add `let g = VaultLockGate()` to any app file other than
/// VaultSessionContext.swift → this fails.
final class VaultLockGateSourceScanTests: XCTestCase {
  // #filePath, not #file, and a non-swallowing `try`: see DemoModeStateTests.
  private static let iosRoot = URL(filePath: #filePath)
    .deletingLastPathComponent()   // PasswdSSOTests/
    .deletingLastPathComponent()   // ios/
  private static let scannedRoots = ["PasswdSSOApp", "Shared", "PasswdSSOAutofillExtension"]

  private static let owner = "PasswdSSOApp/Vault/VaultSessionContext.swift"
  private static let declaration = "Shared/Lock/VaultLockGate.swift"
  private static let viewModel = "PasswdSSOApp/Views/Vault/VaultViewModel.swift"
  /// Each `VaultSessionContext` owns a fresh gate, so a second context is a
  /// second gate that the app's `AutoLockService` never closes.
  private static let contextOwner = "PasswdSSOApp/PasswdSSOAppApp.swift"
  private static let contextConstruction = #"VaultSessionContext\s*(\.init)?\("#
  /// The one allowed defaulted gate: the view-model's optional, nil until
  /// `VaultListView` assigns the session's gate.
  private static let viewModelGateLine = "  @ObservationIgnored var lockGate: VaultLockGate? = nil"

  private struct SourceLine {
    let path: String
    let number: Int
    let text: Substring
  }

  /// Every line of every Swift file under the scanned roots, with its path
  /// relative to `ios/`.
  private func scannedLines() throws -> (lines: [SourceLine], files: Int) {
    var lines: [SourceLine] = []
    var files = 0
    for root in Self.scannedRoots {
      let rootURL = Self.iosRoot.appending(path: root, directoryHint: .isDirectory)
      let enumerator = try XCTUnwrap(FileManager.default.enumerator(at: rootURL, includingPropertiesForKeys: nil))
      for case let url as URL in enumerator where url.pathExtension == "swift" {
        files += 1
        let relative = root + url.standardizedFileURL.path.dropFirst(rootURL.standardizedFileURL.path.count)
        let source = try String(contentsOf: url, encoding: .utf8)
        for (index, text) in source.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
          lines.append(SourceLine(path: relative, number: index + 1, text: text))
        }
      }
    }
    return (lines, files)
  }

  private func violations(
    of pattern: String, in lines: [SourceLine], allowed: (SourceLine) -> Bool
  ) throws -> [String] {
    let regex = try Regex(pattern)
    return lines
      .filter { $0.text.contains(regex) && !allowed($0) }
      .map { "\($0.path):\($0.number)" }
  }

  func testForbiddenPatternsAbsent() throws {
    let (lines, files) = try scannedLines()
    XCTAssertGreaterThan(files, 80, "the scan must have read the app, Shared and extension sources (found \(files) files)")

    XCTAssertEqual(
      try violations(of: #"VaultLockGate\s*(\.init)?\(|:\s*VaultLockGate\s*=\s*\.init"#, in: lines) {
        $0.path == Self.owner || $0.path == Self.declaration
      }, [],
      "a VaultLockGate may only be constructed in VaultSessionContext")
    XCTAssertEqual(
      try violations(of: #"\.markUnlocked\("#, in: lines) { $0.path == Self.owner }, [],
      "only VaultSessionContext.set (a completed unlock) may open the gate")
    XCTAssertEqual(
      try violations(of: #":\s*VaultLockGate\??\s*="#, in: lines) {
        $0.path == Self.viewModel && $0.text == Self.viewModelGateLine
      }, [],
      "no defaulted VaultLockGate besides the view-model's nil-until-appear property")
    XCTAssertEqual(
      try violations(of: Self.contextConstruction, in: lines) { $0.path == Self.contextOwner }, [],
      "the app builds one VaultSessionContext (one gate), in PasswdSSOAppApp")
  }

  /// Positive control: the scan sees the one construction, the one opening, and
  /// the one exempted line, so an empty violation list is not a read failure.
  func testScanFindsTheAllowedSites() throws {
    let (lines, _) = try scannedLines()
    let constructions = try violations(of: #"VaultLockGate\s*(\.init)?\("#, in: lines) { $0.path != Self.owner }
    XCTAssertEqual(constructions.count, 1, "VaultSessionContext must construct the gate once: \(constructions)")
    let openings = try violations(of: #"\.markUnlocked\("#, in: lines) { $0.path != Self.owner }
    XCTAssertEqual(openings.count, 1, "VaultSessionContext must open the gate once: \(openings)")
    XCTAssertTrue(
      lines.contains { $0.path == Self.viewModel && $0.text == Self.viewModelGateLine },
      "the exempted VaultViewModel line must exist verbatim")
    let contexts = try violations(of: Self.contextConstruction, in: lines) { $0.path != Self.contextOwner }
    XCTAssertEqual(contexts.count, 1, "PasswdSSOAppApp must construct the session context once: \(contexts)")
  }
}
