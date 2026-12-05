import Foundation
import Shared

/// Every piece of vault-unlock material persisted on this device: the bridge key,
/// the wrapped keys, the team directory, the AutoFill upload token, the entry
/// cache and the rollback flag. Material produced under one sign-in must never
/// sit next to the tokens of a later one, so sign-in, sign-out and a server
/// change all remove it through `wipe()`. Public only because the public
/// `AuthCoordinator` / `AutoLockService` initializers take it.
public struct LocalVaultMaterial: Sendable {
  private let bridgeKeyStore: BridgeKeyStore
  private let wrappedKeyStore: any WrappedKeyStore
  private let teamDirectoryStore: any TeamDirectoryStoring
  private let uploadTokenStore: UploadTokenStore
  private let cacheFileURL: @Sendable () throws -> URL
  private let removeFile: @Sendable (URL) throws -> Void

  public init(
    bridgeKeyStore: BridgeKeyStore,
    wrappedKeyStore: any WrappedKeyStore,
    teamDirectoryStore: any TeamDirectoryStoring,
    uploadTokenStore: UploadTokenStore,
    cacheFileURL: @escaping @Sendable () throws -> URL,
    removeFile: @escaping @Sendable (URL) throws -> Void
  ) {
    self.bridgeKeyStore = bridgeKeyStore
    self.wrappedKeyStore = wrappedKeyStore
    self.teamDirectoryStore = teamDirectoryStore
    self.uploadTokenStore = uploadTokenStore
    self.cacheFileURL = cacheFileURL
    self.removeFile = removeFile
  }

  /// The App Group / shared-Keychain stores. No fallback for an unresolvable
  /// container: `wipe()` throws instead, so a sign-in never proceeds past
  /// material it could not reach.
  public static func production() -> LocalVaultMaterial {
    LocalVaultMaterial(
      bridgeKeyStore: BridgeKeyStore(),
      wrappedKeyStore: AppGroupWrappedKeyStore(),
      teamDirectoryStore: TeamDirectoryStore(),
      uploadTokenStore: UploadTokenStore(),
      cacheFileURL: { try AppGroupContainer.cacheFileURL() },
      removeFile: { try LocalVaultMaterial.removeIfPresent($0) }
    )
  }

  /// Deletes `url`; a missing file counts as success, any other failure throws.
  static func removeIfPresent(_ url: URL) throws {
    let fm = FileManager.default
    if fm.fileExists(atPath: url.path) {
      try fm.removeItem(at: url)
    }
  }

  /// Removes everything, bridge key first (it alone makes the rest readable).
  /// Every step is attempted; the first error is rethrown at the end, so a caller
  /// that must fail closed sees the failure while as much as possible is gone.
  public func wipe() throws {
    var firstError: Error?
    func step(_ body: () throws -> Void) {
      do {
        try body()
      } catch {
        if firstError == nil { firstError = error }
      }
    }
    step { try bridgeKeyStore.delete() }
    step { try wrappedKeyStore.clearAll() }
    step { try teamDirectoryStore.clear() }
    step { try uploadTokenStore.clear() }
    step { try removeFile(cacheFileURL()) }
    step {
      try removeFile(
        cacheFileURL().deletingLastPathComponent()
          .appending(path: AppGroupRollbackFlagWriter.fileName, directoryHint: .notDirectory)
      )
    }
    if let firstError { throw firstError }
  }
}
