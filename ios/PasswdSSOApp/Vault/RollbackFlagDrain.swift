import CryptoKit
import Foundation
import Shared

/// Drains MAC-protected rollback flags written by the AutoFill extension.
///
/// On each host-app foreground, this actor reads the rollback-flag file from
/// the App Group container, verifies its HMAC, and POSTs the report to
/// `/api/mobile/cache-rollback-report`. On 200 the flag is deleted; on any
/// error the flag is kept and retried on the next foreground.
///
/// Forged flags (HMAC mismatch) are still reported to the server with
/// `rejectionKind: 'flag_forged'` so the server can rate-limit per device.
public actor RollbackFlagDrain {
  private let apiClient: MobileAPIClient
  private let flagDirectory: URL
  private let deviceId: @Sendable () -> String

  public init(
    apiClient: MobileAPIClient,
    flagDirectory: URL,
    deviceId: @Sendable @escaping () -> String
  ) {
    self.apiClient = apiClient
    self.flagDirectory = flagDirectory
    self.deviceId = deviceId
  }

  /// Reads the rollback flag file (if present), verifies HMAC, posts to the server,
  /// and deletes the flag on success.
  public func drainPendingFlags(vaultKey: SymmetricKey) async {
    let flagURL = flagDirectory.appending(
      path: AppGroupRollbackFlagWriter.fileName, directoryHint: .notDirectory)

    guard let fileData = try? Data(contentsOf: flagURL) else { return }

    let (body, rejectionKind) = buildReportBody(fileData: fileData, vaultKey: vaultKey)

    do {
      try await apiClient.postCacheRollbackReport(body)
      try? FileManager.default.removeItem(at: flagURL)
    } catch {
      // Keep the flag file for retry on next foreground.
      _ = rejectionKind
    }
  }

  // MARK: - Private

  /// Parse the flag file and build the POST body. On HMAC mismatch, override
  /// rejectionKind to 'flag_forged'. Returns (body, overridden rejectionKind).
  private func buildReportBody(
    fileData: Data,
    vaultKey: SymmetricKey
  ) -> (CacheRollbackReportBody, String) {
    // Attempt HMAC verification; on failure report flag_forged.
    if let verified = try? RollbackFlagVerifier.verify(fileData: fileData, vaultKey: vaultKey) {
      let payload = verified.payload
      let body = CacheRollbackReportBody(
        deviceId: deviceId(),
        expectedCounter: String(payload.expectedCounter),
        observedCounter: String(payload.observedCounter ?? 0),
        headerIssuedAt: epochSeconds(payload.headerIssuedAt),
        lastSuccessfulRefreshAt: epochSeconds(payload.lastSuccessfulRefreshAt),
        rejectionKind: payload.rejectionKind.rawValue
      )
      return (body, payload.rejectionKind.rawValue)
    }

    // Parse what we can from the JSON portion for the deviceId field.
    let body = buildForgedFlagBody(fileData: fileData)
    return (body, "flag_forged")
  }

  private func buildForgedFlagBody(fileData: Data) -> CacheRollbackReportBody {
    // Best-effort parse of the JSON line; on failure use zeroes.
    if let fileString = String(data: fileData, encoding: .utf8) {
      let lines = fileString.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
      if let payloadLine = lines.first,
         let payloadData = payloadLine.data(using: .utf8),
         let partial = try? JSONDecoder().decode(PartialFlagPayload.self, from: payloadData) {
        return CacheRollbackReportBody(
          deviceId: deviceId(),
          expectedCounter: String(partial.expectedCounter ?? 0),
          observedCounter: String(partial.observedCounter ?? 0),
          headerIssuedAt: 0,
          lastSuccessfulRefreshAt: 0,
          rejectionKind: "flag_forged"
        )
      }
    }
    return CacheRollbackReportBody(
      deviceId: deviceId(),
      expectedCounter: "0",
      observedCounter: "0",
      headerIssuedAt: 0,
      lastSuccessfulRefreshAt: 0,
      rejectionKind: "flag_forged"
    )
  }

  private func epochSeconds(_ date: Date?) -> Int {
    date.map { max(0, Int($0.timeIntervalSince1970)) } ?? 0
  }
}

// MARK: - Report body

/// Wire format for POST /api/mobile/cache-rollback-report. The server schema
/// (route.ts ReportRequestSchema) is Zod `.strict()` with ALL fields required:
/// `headerIssuedAt` / `lastSuccessfulRefreshAt` are nonnegative integers
/// (epoch seconds; 0 = unknown), so optionals must not be omitted here.
/// The counters are decimal strings: `cacheVersionCounter` is seeded from 64
/// random bits, so it is almost always above 2^53 — a JSON number that size
/// loses its low digits in JavaScript and fails the server's integer check.
public struct CacheRollbackReportBody: Sendable, Codable {
  public let deviceId: String
  public let expectedCounter: String
  public let observedCounter: String
  public let headerIssuedAt: Int
  public let lastSuccessfulRefreshAt: Int
  public let rejectionKind: String
}

// MARK: - Partial payload for forged-flag parsing

private struct PartialFlagPayload: Decodable {
  let expectedCounter: UInt64?
  let observedCounter: UInt64?
}
