import AuthenticationServices
import CryptoKit
import Foundation
import Security
import Shared

// MARK: - Types

public struct TokenPair: Sendable, Equatable {
  public let accessToken: String
  public let refreshToken: String
  public let expiresAt: Date
}

public enum AuthError: Error, Equatable {
  case keyGenerationFailed
  case randomGenerationFailed
  case stateMismatch
  case webAuthCancelled
  case webAuthFailed(String)
  case tokenExchangeFailed(MobileAPIError)
  /// The server's pinned TLS identity was rejected — route to re-verify.
  case serverTrustFailed
  /// The server could not be reached (offline / DNS / timeout / transient 5xx).
  /// A plain retriable error — NOT an identity change.
  case serverUnavailable
  case storeFailed
  /// The server refused sign-in because the tenant requires a passkey this
  /// member has not registered (`passwd-sso://auth/callback?error=passkey_required`).
  case passkeyRequired
}

// MARK: - Coordinator

/// Orchestrates the iOS host-app authentication flow:
///   1. Generate/reuse the Secure Enclave DPoP key.
///   2. Build PKCE state, challenge, and device_jkt (RFC 7638 JWK thumbprint).
///   3. Open ASWebAuthenticationSession → receive redirect with bridge code.
///   4. POST /api/mobile/token with DPoP proof → wipe the previous sign-in's
///      vault material → store token pair.
///
/// The actor serializes concurrent sign-in attempts; a second call while one is
/// in-flight waits for the first to complete or fail.
public actor AuthCoordinator {
  private let serverConfig: ServerConfig
  let tokenStore: HostTokenStore
  /// PKCE verifier/state entropy length
  private let pkceRandomByteCount = 32
  private let dpopKeyLabel: String
  /// Seam for loading the persisted SE key. Defaults to `loadDPoPKey`, which
  /// filters on `kSecAttrTokenIDSecureEnclave` — invisible to the simulator
  /// software keys used in tests, so tests inject a software-key loader here.
  private let keyLoader: @Sendable (String) throws -> SecKey
  private let trustService: ServerTrustService
  /// The previous sign-in's persisted vault material, wiped once this sign-in's
  /// token exchange succeeds and before its tokens are saved.
  private let localVaultMaterial: LocalVaultMaterial
  private let passkeyRequirement: PasskeyRequirementStore
  /// Ends the app shell's in-memory vault session. Awaited first in
  /// `startSignIn`, so no context from the previous sign-in survives into the
  /// new one (every screen that leads here has the vault locked).
  private let onSessionStarting: @Sendable @MainActor () async -> Void
  /// Custom URL scheme the server redirects the ASWebAuthenticationSession to
  /// on successful sign-in (`passwd-sso://auth/callback?code&state`). Captured
  /// by scheme, so it works against any self-hosted server host — no Universal
  /// Link / associated-domains entitlement required. Must match the
  /// CFBundleURLSchemes entry in Info.plist.
  static let callbackScheme = "passwd-sso"
  /// Set after the first successful call to getOrCreateDPoPKey.
  private var loadedKey: SecKey?
  private var trustedSession: URLSession?

  public init(
    serverConfig: ServerConfig,
    tokenStore: HostTokenStore = HostTokenStore(),
    dpopKeyLabel: String = "com.passwd-sso.dpop.host",
    keyLoader: (@Sendable (String) throws -> SecKey)? = nil,
    trustService: ServerTrustService = ServerTrustService(),
    localVaultMaterial: LocalVaultMaterial = .production(),
    passkeyRequirement: PasskeyRequirementStore = PasskeyRequirementStore(),
    onSessionStarting: @escaping @Sendable @MainActor () async -> Void
  ) {
    precondition(!dpopKeyLabel.isEmpty, "dpopKeyLabel must not be empty")
    self.serverConfig = serverConfig
    self.tokenStore = tokenStore
    self.dpopKeyLabel = dpopKeyLabel
    self.keyLoader = keyLoader ?? { label in try loadDPoPKey(label: label) }
    self.trustService = trustService
    self.localVaultMaterial = localVaultMaterial
    self.passkeyRequirement = passkeyRequirement
    self.onSessionStarting = onSessionStarting
  }

  /// Load the persisted Secure Enclave DPoP key into `loadedKey` WITHOUT
  /// generating a new one. Returns true if an existing key was found. Used at
  /// launch to rebuild a signing-capable API client without a full OAuth
  /// sign-in; absence ⇒ no prior session ⇒ caller routes to sign-in.
  public func loadPersistedSigner() -> Bool {
    if let existing = try? keyLoader(dpopKeyLabel) {
      loadedKey = existing
      return true
    }
    return false
  }

  // MARK: - Public

  /// Full sign-in flow: PKCE + ASWebAuthSession + token exchange.
  ///
  /// The presentation context is consumed only on `@MainActor` (inside
  /// `launchWebAuthSession`). This function must be called from a context
  /// that can hop to the main actor for the session setup step.
  public func startSignIn(
    presentationContext: ASWebAuthenticationPresentationContextProviding & Sendable
  ) async throws -> TokenPair {
    await onSessionStarting()
    let urlSession: URLSession
    do {
      urlSession = try await trustService.validatedSession(
        for: serverConfig.baseURL,
        healthURL: serverConfig.baseURL.appending(
          path: APIPath.healthLive,
          directoryHint: .notDirectory
        )
      )
      trustedSession = urlSession
    } catch ServerTrustError.pinMismatch {
      // Genuine identity rejection → route to re-verify.
      throw AuthError.serverTrustFailed
    } catch {
      // Offline / DNS / timeout / transient trust error — retriable, NOT an
      // identity change. Do not send the user to the re-verify warning.
      throw AuthError.serverUnavailable
    }
    let privateKey = try getOrCreateDPoPKey()
    let jwk = try exportPublicKeyJWK(key: privateKey)
    // C6 protocol switch: send the RFC 7638 JWK thumbprint (43 chars
    // base64url) instead of the legacy base64url(SPKI-DER) `device_pubkey`.
    // The server's DPoP verifier computes the same thumbprint from
    // proof.header.jwk, so cnf-binding works end-to-end.
    let deviceJkt = try computeJWKThumbprint(jwk: jwk)

    let (codeVerifier, codeChallenge, state) = try generatePKCEAndState()

    let authorizeURL = try buildAuthorizeURL(
      codeChallenge: codeChallenge,
      state: state,
      deviceJkt: deviceJkt
    )

    let callbackURL = try await AuthCoordinator.launchWebAuthSession(
      url: authorizeURL,
      presentationContext: presentationContext
    )

    let signer = SecureEnclaveDPoPSigner(key: privateKey)
    let apiClient = MobileAPIClient(
      serverURL: serverConfig.baseURL,
      signer: signer,
      jwk: jwk,
      tokenStore: tokenStore,
      urlSession: urlSession,
      faviconSessionFactory: faviconSessionFactory()
    )

    return try await completeSignIn(callbackURL: callbackURL, expectedState: state) { code in
      try await apiClient.exchangeBridgeCode(
        code: code,
        codeVerifier: codeVerifier,
        deviceJkt: deviceJkt
      )
    }
  }

  /// The post-callback tail of a sign-in: parse the callback, exchange the code,
  /// wipe the previous sign-in's vault material, then save the new tokens.
  ///
  /// Every failure before the exchange succeeds (state mismatch, passkey
  /// refusal, exchange error) leaves the material in place, so a relaunch still
  /// offers offline Face ID unlock. After it succeeds, a failed wipe fails the
  /// sign-in with no token written: the old tokens stay, and whatever the wipe
  /// did remove stays removed (fail closed).
  func completeSignIn(
    callbackURL: URL,
    expectedState: String,
    exchange: @Sendable (String) async throws -> TokenExchangeResponse
  ) async throws -> TokenPair {
    let code: String
    do {
      code = try Self.parseCallback(url: callbackURL, expectedState: expectedState)
    } catch AuthError.passkeyRequired {
      // Same refusal as a bearer call's 403 — record it so the app-level
      // notice offers the passkey page.
      passkeyRequirement.markRequired()
      throw AuthError.passkeyRequired
    }

    let tokenResponse: TokenExchangeResponse
    do {
      tokenResponse = try await exchange(code)
    } catch let apiError as MobileAPIError {
      throw AuthError.tokenExchangeFailed(apiError)
    }

    do {
      try localVaultMaterial.wipe()
    } catch {
      throw AuthError.storeFailed
    }

    let expiresAt = Date().addingTimeInterval(TimeInterval(tokenResponse.expiresIn))
    do {
      try tokenStore.saveTokens(
        access: tokenResponse.accessToken,
        refresh: tokenResponse.refreshToken,
        expiresAt: expiresAt
      )
    } catch {
      throw AuthError.storeFailed
    }

    return TokenPair(
      accessToken: tokenResponse.accessToken,
      refreshToken: tokenResponse.refreshToken,
      expiresAt: expiresAt
    )
  }

  /// Returns a `SecureEnclaveDPoPSigner` wrapping the currently loaded SE key.
  /// Throws `AuthError.keyGenerationFailed` if no key has been loaded yet.
  public func currentSigner() throws -> SecureEnclaveDPoPSigner {
    guard let key = loadedKey else { throw AuthError.keyGenerationFailed }
    return SecureEnclaveDPoPSigner(key: key)
  }

  /// Returns the JWK dictionary for the currently loaded SE key.
  /// Throws `AuthError.keyGenerationFailed` if no key has been loaded yet.
  public func currentJWK() throws -> [String: String] {
    guard let key = loadedKey else { throw AuthError.keyGenerationFailed }
    return try exportPublicKeyJWK(key: key)
  }

  /// Session carrying the TLS identity pin established during server setup.
  public func currentTrustedSession() throws -> URLSession {
    guard let trustedSession else { throw AuthError.serverTrustFailed }
    return trustedSession
  }

  /// A factory that builds a pinned session with an isolated favicon cache: same
  /// TLS pin as the API session, separate URLCache so favicon traffic never
  /// evicts API responses. Passed to `MobileAPIClient` so favicon fetches stay
  /// pinned. Captures only `Sendable` values (`ServerTrustService` is an actor,
  /// `URL` is Sendable), so it is safe to run off the coordinator's actor.
  public func faviconSessionFactory() -> @Sendable (URLCache) async throws -> URLSession {
    let trustService = self.trustService
    let baseURL = serverConfig.baseURL
    return { cache in
      try await trustService.pinnedSession(for: baseURL, cache: cache)
    }
  }

  // MARK: - Static session launcher (@MainActor-isolated)

  /// Creates and starts the `ASWebAuthenticationSession` on the main actor.
  ///
  /// Uses a custom URL scheme callback (`passwd-sso://`) so sign-in works
  /// against any self-hosted server host. The session captures the redirect by
  /// scheme — no Universal Link / associated-domains entitlement, and no
  /// per-host configuration baked into the app at sign time.
  ///
  /// This is a static method so it can be called from the actor without
  /// violating Swift 6 Sendable rules — all inputs are `Sendable`; the
  /// presentation context is consumed only inside `@MainActor`.
  @MainActor
  private static func launchWebAuthSession(
    url: URL,
    presentationContext: ASWebAuthenticationPresentationContextProviding
  ) async throws -> URL {
    try await withCheckedThrowingContinuation { continuation in
      let session = ASWebAuthenticationSession(
        url: url,
        callbackURLScheme: callbackScheme
      ) { callbackURL, error in
        if let error {
          let nsError = error as NSError
          if nsError.code == ASWebAuthenticationSessionError.canceledLogin.rawValue {
            continuation.resume(throwing: AuthError.webAuthCancelled)
          } else {
            continuation.resume(throwing: AuthError.webAuthFailed(error.localizedDescription))
          }
          return
        }
        guard let callbackURL else {
          continuation.resume(throwing: AuthError.webAuthFailed("nil callback URL"))
          return
        }
        continuation.resume(returning: callbackURL)
      }

      session.prefersEphemeralWebBrowserSession = true
      session.presentationContextProvider = presentationContext
      session.start()
    }
  }

  // MARK: - Private helpers

  private func getOrCreateDPoPKey() throws -> SecKey {
    if let existing = try? loadDPoPKey(label: dpopKeyLabel) {
      loadedKey = existing
      return existing
    }
    do {
      let key = try generateDPoPKey(label: dpopKeyLabel)
      loadedKey = key
      return key
    } catch {
      throw AuthError.keyGenerationFailed
    }
  }

  /// Generate PKCE code_verifier (43-char base64url), code_challenge (S256), and state.
  private func generatePKCEAndState() throws -> (verifier: String, challenge: String, state: String) {
    let verifierBytes = try secureRandom(count: pkceRandomByteCount)
    let stateBytes = try secureRandom(count: pkceRandomByteCount)

    let verifier = base64URLEncode(verifierBytes)
    let state = base64URLEncode(stateBytes)

    let challengeData = Data(SHA256.hash(data: Data(verifier.utf8)))
    let challenge = base64URLEncode(challengeData)

    return (verifier, challenge, state)
  }

  private func buildAuthorizeURL(
    codeChallenge: String,
    state: String,
    deviceJkt: String
  ) throws -> URL {
    var components = URLComponents(
      url: serverConfig.baseURL.appending(
        path: APIPath.mobileAuthorize,
        directoryHint: .notDirectory
      ),
      resolvingAgainstBaseURL: false
    ) ?? URLComponents()
    components.queryItems = [
      URLQueryItem(name: "client_kind", value: "ios"),
      URLQueryItem(name: "state", value: state),
      URLQueryItem(name: "code_challenge", value: codeChallenge),
      URLQueryItem(name: "device_jkt", value: deviceJkt),
    ]
    guard let url = components.url else { throw AuthError.webAuthFailed("invalid authorize URL") }
    return url
  }

  /// Parse the bridge `code` from the callback URL, after checking its `state`
  /// against the one this sign-in sent. The authorize route's passkey gate
  /// redirects with `error=passkey_required` (and the echoed `state`) instead
  /// of a code; that is surfaced as its own error, not a malformed callback —
  /// but only once `state` matches, so a callback this app did not start
  /// cannot plant the passkey notice.
  static func parseCallback(url: URL, expectedState: String) throws -> String {
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func value(_ name: String) -> String? { items.first(where: { $0.name == name })?.value }
    guard let state = value("state"), !state.isEmpty else {
      throw AuthError.webAuthFailed("callback URL missing state")
    }
    guard state == expectedState else { throw AuthError.stateMismatch }
    if value("error") == "passkey_required" {
      throw AuthError.passkeyRequired
    }
    guard let code = value("code"), !code.isEmpty else {
      throw AuthError.webAuthFailed("callback URL missing code")
    }
    return code
  }

  private func secureRandom(count: Int) throws -> Data {
    var data = Data(repeating: 0, count: count)
    let status = data.withUnsafeMutableBytes {
      SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!)
    }
    guard status == errSecSuccess else { throw AuthError.randomGenerationFailed }
    return data
  }
}

extension AuthError: LocalizedError {
  public var errorDescription: String? {
    switch self {
    case .serverTrustFailed:
      return "The server identity could not be verified. Check the server URL or certificate."
    case .serverUnavailable:
      return "Could not reach the server. Check your connection and try again."
    case .passkeyRequired:
      return L10n.string("Your organization requires a passkey. Register one in your browser, then sign in again.")
    default:
      return "Sign-in could not be completed."
    }
  }
}
