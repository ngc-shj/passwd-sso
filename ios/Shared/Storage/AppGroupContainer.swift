import Foundation

public enum AppGroupContainerError: Error, Equatable {
  case containerNotFound
  case directoryCreationFailed
}

/// Centralises App Group container URL construction.
/// Both host app and AutoFill extension access the same group identifier.
public struct AppGroupContainer: Sendable {
  public static let identifier = "group.jp.jpng.passwd-sso.shared"

  /// Logger subsystem shared by all three targets (host app, AutoFill extension, Shared framework).
  public static let loggerSubsystem = "jp.jpng.passwd-sso"

  /// Returns the root URL of the shared App Group container.
  public static func url() throws -> URL {
    guard let containerURL = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: identifier
    ) else {
      throw AppGroupContainerError.containerNotFound
    }
    return containerURL
  }

  /// Returns `<container>/vault/`, the one directory every vault file lives in
  /// (cache, rollback flag, team directory, wrapped keys). The writers and the
  /// sign-in wipe must agree on it, so they all derive it here.
  public static func vaultDirectoryURL() throws -> URL {
    vaultDirectory(in: try url())
  }

  /// Returns `<container>/vault/encryptedEntries.cache`.
  public static func cacheFileURL() throws -> URL {
    cacheFileURL(in: try url())
  }

  static func vaultDirectory(in container: URL) -> URL {
    container.appending(path: "vault", directoryHint: .isDirectory)
  }

  static func cacheFileURL(in container: URL) -> URL {
    vaultDirectory(in: container).appending(path: "encryptedEntries.cache", directoryHint: .notDirectory)
  }

  /// Creates the `vault/` subdirectory if it does not exist.
  public static func ensureDirectoryExists() throws {
    let dir = try vaultDirectoryURL()
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    } catch {
      throw AppGroupContainerError.directoryCreationFailed
    }
  }
}
