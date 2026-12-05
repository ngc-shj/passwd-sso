import CryptoKit
import Foundation
import Shared
import SwiftUI
import UIKit

/// Main vault list view — shows decrypted entry summaries.
@MainActor
struct VaultListView: View {
  // Owned by the view (created once, survives parent re-renders). Passing an
  // inline-constructed VaultViewModel from the parent caused a fresh, empty
  // model to replace the loaded one on the next re-render (e.g. the foreground
  // re-sync), showing "No entries" despite a fully-decoded cache.
  @State private var viewModel = VaultViewModel()
  let cacheData: CacheData
  let vaultKey: SymmetricKey
  let userId: String
  let keyVersion: Int
  let autoLockService: AutoLockService
  let apiClient: MobileAPIClient
  let hostSyncService: HostSyncService
  /// The REAL cacheKey from unlock (nil in debug). Needed to decrypt team entries
  /// in-app + persist/read team keys; cannot be re-derived (readDirect is empty).
  let cacheKey: SymmetricKey?
  /// Whether the unlock-time sync found the server session dead (refresh token
  /// expired / replay-revoked). Seeds the persistent offline banner; a later
  /// successful sync clears it, a later authenticationRequired sync re-arms it.
  let sessionExpiredAtUnlock: Bool
  /// The session's lock gate, handed to the view-model so a post-write identity
  /// registration is refused while locked.
  let lockGate: VaultLockGate

  /// Live session-expired state driving the banner. Seeded ONCE from
  /// `sessionExpiredAtUnlock` via the `didSeedSession` one-shot below — NOT
  /// re-applied on every `onAppear`, which re-fires on navigation pop-back and
  /// would clobber a sync-updated value with the stale unlock-time verdict.
  /// After seeding it is updated only by sync outcomes.
  @State private var sessionExpired: Bool = false
  /// One-shot guard so the unlock-time seed runs exactly once per view identity.
  @State private var didSeedSession: Bool = false
  @State private var isScreenRecording: Bool = UIScreen.main.isCaptured
  @State private var isShowingSettings: Bool = false
  @State private var isShowingCreateForm: Bool = false
  @State private var isShowingSignOutConfirm: Bool = false
  @State private var isSyncing: Bool = false
  @State private var syncError: String?
  @FocusState private var searchFocused: Bool
  @State private var showFavicons: Bool = false
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.openURL) private var openURL
  /// Server refuses this member until a passkey is registered — drives the
  /// persistent banner (the app-level alert can be dismissed; this cannot).
  @ObservedObject private var passkeyRequirement = PasskeyRequirementMonitor.shared

  /// Why the vault is read-only right now, or `nil` when fully editable. A dead
  /// server session (offline read-only cache) suppresses create/edit affordances
  /// as defence-in-depth on top of the server's fail-closed 401 on any mutation.
  private var readOnlyReason: ReadOnlyReason? {
    listReadOnlyReason(sessionExpired: sessionExpired)
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 0) {
        if passkeyRequirement.isRequired {
          passkeyRequiredBanner
        } else if sessionExpired {
          sessionExpiredBanner
        }
        vaultSwitcher
        Group {
          if isScreenRecording {
            ScreenRecordingOverlay()
          } else if viewModel.searchQuery.isEmpty {
            categoryGrid
          } else {
            entryList
          }
        }
      }
      .navigationTitle("passwd-sso")
      .toolbar {
        // Matches the iOS 26 native Passwords app: secondary actions live behind
        // a single top-right "⋯" menu; the primary Create (+) action and search
        // move to the bottom bar (see `bottomBar`). One top-right control means
        // no two toolbar items can merge into one glass capsule.
        ToolbarItem(placement: .topBarTrailing) {
          Menu {
            // Re-fetch from the server, rebuild the local cache, and rebind the
            // list so an entry/passkey registered externally (AutoFill
            // extension, web) appears without a lock/unlock cycle. Pull-to-
            // refresh on the list runs the same `sync()`.
            Button {
              Task { await sync() }
            } label: {
              Label("Sync now", systemImage: "arrow.clockwise")
            }
            .disabled(isSyncing)
            Button {
              autoLockService.recordActivity()
              isShowingSettings = true
            } label: {
              Label("Settings", systemImage: "gearshape")
            }
            Button(role: .destructive) {
              autoLockService.lock()
            } label: {
              Label("Lock", systemImage: "lock")
            }
            Button(role: .destructive) {
              // Confirm before sign-out (unlike Lock): it clears tokens/cache and
              // requires a full re-sign-in. Dialog is presented at body level.
              isShowingSignOutConfirm = true
            } label: {
              Label("Sign Out", systemImage: "rectangle.portrait.and.arrow.right")
            }
          } label: {
            Image(systemName: "ellipsis.circle")
          }
          .accessibilityLabel("More")
        }
      }
      .safeAreaInset(edge: .bottom) {
        if !isScreenRecording {
          bottomBar
        }
      }
      .sheet(isPresented: $isShowingSettings, onDismiss: { resolveShowFavicons() }) {
        SettingsView(autoLockService: autoLockService, apiClient: apiClient)
      }
      .sheet(isPresented: $isShowingCreateForm) {
        // Content-level guard as well as the disabled + button: if the session
        // dies while composing (the `.onChange` below also dismisses it), never
        // present a doomed create form. Server still fail-closes on submit; this
        // is the UI backstop.
        if canCreate(readOnlyReason: readOnlyReason) {
          EntryForm(
            mode: .create,
            vaultKey: vaultKey,
            userId: userId,
            keyVersion: keyVersion,
            viewModel: viewModel,
            apiClient: apiClient,
            hostSyncService: hostSyncService,
            cacheKey: cacheKey
          )
        }
      }
      // Mirror the live session-expired state onto the shared view-model so
      // already-pushed detail/category views restyle their Edit control on a
      // mid-view flip (they read `viewModel.isSessionExpired`, not a push-time
      // snapshot). Also dismiss an open create form when the session dies
      // mid-compose — the create button is already disabled, so this handles
      // only the in-flight sheet.
      .onChange(of: sessionExpired) { _, expired in
        viewModel.isSessionExpired = expired
        if expired { isShowingCreateForm = false }
      }
      // Search moved from the top navigation drawer to the bottom bar (native
      // Passwords-app pattern). Activity tracking stays on query change.
      .onChange(of: viewModel.searchQuery) { _, _ in
        autoLockService.recordActivity()
      }
      // Returning to the app re-binds the list from a fresh sync, so a passkey/
      // entry registered while away (AutoFill extension in Safari, web) appears
      // automatically — no lock/unlock or manual sync. Silent on failure.
      .onChange(of: scenePhase) { _, newPhase in
        if newPhase == .active {
          Task { await sync(surfaceErrors: false) }
          resolveShowFavicons()
        }
      }
      .alert(
        "Sync failed",
        isPresented: Binding(get: { syncError != nil }, set: { if !$0 { syncError = nil } })
      ) {
        Button("OK", role: .cancel) { syncError = nil }
      } message: {
        Text(syncError ?? "")
      }
      // Anchored at body level (NOT inside the Menu, where dismissal races the
      // menu collapse). Manual signOut() ends in .loggedOut(.manual) → RootView
      // routes to the URL setup screen (the deliberate change-server path).
      .confirmationDialog(
        "Sign out of passwd-sso?",
        isPresented: $isShowingSignOutConfirm,
        titleVisibility: .visible
      ) {
        Button("Sign Out", role: .destructive) {
          autoLockService.signOut()
        }
        Button("Cancel", role: .cancel) {}
      } message: {
        Text("This clears the local session. You'll need to sign in and unlock again.")
      }
    }
    .onAppear {
      // Seed the banner from the unlock-time verdict EXACTLY ONCE. A re-fire on
      // navigation pop-back must not re-apply the stale unlock verdict over a
      // value a later sync updated.
      if !didSeedSession {
        sessionExpired = sessionExpiredAtUnlock
        didSeedSession = true
      }
      // Mirror the seed onto the VM too (the `.onChange` fires only on a CHANGE,
      // so an entered-already-expired vault would otherwise leave the VM's copy
      // stale until the next flip). Idempotent on pop-back re-appear.
      viewModel.isSessionExpired = sessionExpired
      // Idempotent: one gate for the app's lifetime. Until this runs the
      // view-model's gate is nil, which skips registration (fail-closed).
      viewModel.lockGate = lockGate
      reload(cacheData)
      updateScreenRecordingState()
      // Configure the favicon loader BEFORE resolving showFavicons so the first
      // row render of an opted-in vault can fetch immediately instead of showing
      // a globe until the next render (F-1).
      if let serverURL = loadServerConfig()?.baseURL {
        FaviconLoader.configure(apiClient: apiClient, serverURL: serverURL)
      }
      resolveShowFavicons()
    }
    .onReceive(
      NotificationCenter.default.publisher(for: UIScreen.capturedDidChangeNotification)
    ) { _ in
      updateScreenRecordingState()
    }
  }

  // MARK: - Vault switcher (personal vs team)

  /// Segmented switcher making the team vault clearly separate from the personal
  /// one. Hidden entirely when the user belongs to no team (personal-only users
  /// see no change). Switching scope re-filters the grid/list to that vault.
  @ViewBuilder private var vaultSwitcher: some View {
    if !viewModel.teamDirectory.isEmpty {
      Picker("Vault", selection: $viewModel.scope) {
        Text("Personal").tag(VaultScope.personal)
        ForEach(viewModel.teamDirectory) { team in
          Text(team.name).tag(VaultScope.team(team.id))
        }
      }
      .pickerStyle(.segmented)
      .padding(.horizontal)
      .padding(.vertical, 8)
      .onChange(of: viewModel.scope) { _, _ in
        autoLockService.recordActivity()
        viewModel.searchQuery = ""
      }
    }
  }

  /// Persistent banner shown while the vault is usable from the local cache but
  /// the server session is dead — the read-only degraded state that would
  /// otherwise only reveal itself when the user tries to edit/create. Tapping it
  /// signs out and routes straight to the sign-in screen.
  @ViewBuilder private var sessionExpiredBanner: some View {
    Button {
      autoLockService.recordActivity()
      // The session is already dead (that is why the banner is showing), so a
      // passphrase re-unlock would only loop back here. Sign out with the
      // idleTimeout reason: it clears the dead tokens and routes STRAIGHT to
      // sign-in (skipping the change-server URL screen that `.manual` shows),
      // matching the banner copy "Sign in again to make changes".
      autoLockService.signOut(reason: .idleTimeout)
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "wifi.exclamationmark")
        VStack(alignment: .leading, spacing: 1) {
          Text("You're signed out")
            .font(.subheadline.weight(.semibold))
          Text("Showing saved items. Sign in again to make changes.")
            .font(.caption)
        }
        Spacer(minLength: 0)
        Image(systemName: "chevron.right")
          .font(.caption.weight(.semibold))
          .opacity(0.6)
      }
      .foregroundStyle(.primary)
      .padding(.horizontal)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity)
      .background(.yellow.opacity(0.18))
    }
    .buttonStyle(.plain)
    .accessibilityHint(Text("Signs out so you can sign in again"))
  }

  /// Persistent banner while the server refuses this member for a missing
  /// passkey. The vault stays readable from the local cache; tapping opens the
  /// web passkey page (the same action as the app-level alert).
  @ViewBuilder private var passkeyRequiredBanner: some View {
    Button {
      autoLockService.recordActivity()
      passkeyRequirement.openPasskeySettings(using: openURL)
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "person.badge.key")
        VStack(alignment: .leading, spacing: 1) {
          Text("Passkey required")
            .font(.subheadline.weight(.semibold))
          Text("Showing saved items. Register a passkey in your browser to sync and make changes.")
            .font(.caption)
        }
        Spacer(minLength: 0)
        Image(systemName: "arrow.up.forward.app")
          .font(.caption.weight(.semibold))
          .opacity(0.6)
      }
      .foregroundStyle(.primary)
      .padding(.horizontal)
      .padding(.vertical, 10)
      .frame(maxWidth: .infinity)
      .background(.yellow.opacity(0.18))
    }
    .buttonStyle(.plain)
    .accessibilityHint(Text("Opens the passkey settings page in your browser"))
  }

  /// Decrypt + bind a fresh cache: use the unlock-time cacheKey (for team entries)
  /// and load the team directory (for switcher labels), then hand both to the VM.
  private func reload(_ data: CacheData) {
    let teamDir = cacheKey.map { TeamDirectoryStore().load(cacheKey: $0, userId: userId) } ?? []
    viewModel.loadFromCache(
      cacheData: data, vaultKey: vaultKey, userId: userId,
      cacheKey: cacheKey, teamDirectory: teamDir)
  }

  // MARK: - Bottom bar (search + create)

  /// Native Passwords-app pattern: a search field fills the bottom bar with the
  /// Create (+) button on the trailing side. + is hidden under a team filter
  /// (team create unsupported). Pinned via `.safeAreaInset(edge: .bottom)`.
  private var bottomBar: some View {
    HStack(spacing: 12) {
      HStack(spacing: 6) {
        Image(systemName: "magnifyingglass")
          .foregroundStyle(.secondary)
        TextField("Search", text: $viewModel.searchQuery)
          .textFieldStyle(.plain)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .focused($searchFocused)
          .submitLabel(.search)
        if !viewModel.searchQuery.isEmpty {
          Button {
            viewModel.searchQuery = ""
          } label: {
            Image(systemName: "xmark.circle.fill")
              .foregroundStyle(.secondary)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Clear search")
        }
      }
      .padding(.horizontal, 12)
      .frame(minHeight: 44)
      .background(Color(.secondarySystemBackground), in: Capsule())

      if !viewModel.isTeamScope {
        // Suppressed (disabled + dimmed) while the session is dead — creating
        // would hit a 401 anyway (server fail-closed). The persistent offline
        // banner above explains the state; the disabled + reduced-opacity cue is
        // the local reinforcement. `.disabled` also drops it from accessibility
        // activation, so VoiceOver users can't trigger a doomed create.
        let canCreateEntry = canCreate(readOnlyReason: readOnlyReason)
        Button {
          autoLockService.recordActivity()
          isShowingCreateForm = true
        } label: {
          Image(systemName: "plus")
            .font(.title2)
            .frame(width: 44, height: 44)
            .background(Color(.secondarySystemBackground), in: Circle())
        }
        .buttonStyle(.plain)
        .tint(.accentColor)
        .disabled(!canCreateEntry)
        .opacity(canCreateEntry ? 1 : 0.4)
        .accessibilityLabel("Create entry")
        // verbatim empty when enabled: a plain `Text("")` would be extracted into
        // the String Catalog as an empty "" key (fails the ja-coverage test).
        .accessibilityHint(canCreateEntry ? Text(verbatim: "") : Text("Sign in again to create entries"))
      }
    }
    .padding(.horizontal)
    .padding(.vertical, 8)
    .background(.bar)
  }

  // MARK: - Category landing grid

  /// One card per displayed category. Type cards (and Codes/Favorites) appear
  /// only when non-empty; All is always shown; one card per distinct tag.
  private struct LandingItem: Identifiable {
    let id: String
    let category: VaultCategory
    let symbol: String
    let label: String
    let count: Int
  }

  private var displayedCategories: [LandingItem] {
    // Use filteredSummaries (== allSummaries while not searching, but also honors
    // any team filter) so card counts match the entries the pushed list shows.
    let counts = categoryCounts(viewModel.filteredSummaries)
    var items: [LandingItem] = [
      LandingItem(id: "all", category: .all, symbol: "tray.full",
                  label: L10n.string("All"), count: counts[.all] ?? 0),
    ]
    for type in EntryTypeCategory.allCases {
      let count = counts[.type(type)] ?? 0
      if count > 0 {
        items.append(LandingItem(id: "type-\(type.rawValue)", category: .type(type),
                                 symbol: type.sfSymbol, label: type.localizedLabel, count: count))
      }
    }
    if let count = counts[.codes], count > 0 {
      items.append(LandingItem(id: "codes", category: .codes, symbol: "clock",
                               label: L10n.string("Codes"), count: count))
    }
    if let count = counts[.favorites], count > 0 {
      items.append(LandingItem(id: "favorites", category: .favorites, symbol: "star",
                               label: L10n.string("Favorites"), count: count))
    }
    for tag in distinctTags(viewModel.filteredSummaries) {
      items.append(LandingItem(id: "tag-\(tag)", category: .tag(tag), symbol: "tag",
                               label: tag, count: counts[.tag(tag)] ?? 0))
    }
    return items
  }

  private var categoryGrid: some View {
    ScrollView {
      LazyVGrid(
        columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)],
        spacing: 12
      ) {
        ForEach(displayedCategories) { item in
          NavigationLink {
            VaultCategoryListView(
              category: item.category,
              navigationTitle: item.label,
              cacheData: cacheData,
              vaultKey: vaultKey,
              userId: userId,
              keyVersion: keyVersion,
              autoLockService: autoLockService,
              viewModel: viewModel,
              apiClient: apiClient,
              hostSyncService: hostSyncService,
              cacheKey: cacheKey,
              showFavicons: showFavicons
            )
          } label: {
            CategoryCard(symbol: item.symbol, label: item.label, count: item.count)
          }
          .buttonStyle(.plain)
        }
      }
      .padding()
    }
    .refreshable { await sync() }
    .overlay {
      if viewModel.filteredSummaries.isEmpty {
        Text("No entries")
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
  }

  // MARK: - Entry list (search results)

  private var entryList: some View {
    List(viewModel.filteredSummaries) { summary in
      NavigationLink {
        EntryDetailView(
          summary: summary,
          cacheData: cacheData,
          vaultKey: vaultKey,
          userId: userId,
          keyVersion: keyVersion,
          autoLockService: autoLockService,
          viewModel: viewModel,
          apiClient: apiClient,
          hostSyncService: hostSyncService,
          cacheKey: cacheKey,
          showFavicons: showFavicons
        )
      } label: {
        EntrySummaryRow(summary: summary, showFavicons: showFavicons)
      }
    }
    .listStyle(.plain)
    .refreshable { await sync() }
    .overlay {
      if viewModel.filteredSummaries.isEmpty {
        Text("No matches")
          .foregroundStyle(.secondary)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
  }

  /// Re-fetch entries from the server, rebuild the encrypted cache, and rebind
  /// the visible list from the fresh cache. Best-effort, single-flight via
  /// `isSyncing`. Backs the "Sync now" menu item, pull-to-refresh, and the
  /// silent foreground auto-refresh.
  ///
  /// `surfaceErrors`: manual triggers (button / pull) show a non-blocking alert
  /// on failure; the automatic foreground refresh stays silent (a transient
  /// offline state must not pop an alert just for returning to the app).
  @MainActor
  private func sync(surfaceErrors: Bool = true) async {
    // Never sync (decrypt into the view's state) once the vault has locked —
    // defence-in-depth against a background idle-lock racing an in-flight or
    // queued foreground refresh.
    guard autoLockService.state == .unlocked else { return }
    guard !isSyncing else { return }
    // The silent foreground refresh waits while a passkey refusal is recorded;
    // a manual sync is the user acting, so it goes through (and clears the
    // flag if the passkey has been registered meanwhile).
    // Re-read first: the AutoFill extension (another process) may have
    // recorded or cleared a refusal this process was not told about.
    passkeyRequirement.refresh()
    if !surfaceErrors, !automaticServerCallsAllowed() { return }
    isSyncing = true
    defer { isSyncing = false }
    // Manual sync is a user action → reset the idle-lock timer. The silent
    // foreground auto-refresh is NOT user interaction, so it must not extend the
    // auto-lock window just because the app returned to the foreground.
    if surfaceErrors { autoLockService.recordActivity() }
    // From the store, not the monitor: the monitor republishes asynchronously.
    let passkeyWasRequired = PasskeyRequirementStore().isRequired
    var caught: Error?
    do {
      let report = try await hostSyncService.runSync(
        vaultKey: vaultKey, userId: userId, cacheKey: cacheKey)
      if let fresh = report.cacheData {
        reload(fresh)
      }
    } catch {
      caught = error
    }

    // Banner transition is a pure mapping of the sync outcome (tested in
    // PostSyncDecisionTests): success → clear, dead session → show, a
    // transient/offline failure → leave the banner untouched. Set even on a
    // SILENT foreground sync (surfaceErrors == false) — the banner is the
    // ambient "you're signed out" signal, distinct from the transient alert a
    // user-initiated sync raises.
    switch sessionBannerTransition(syncError: caught) {
    case .clear: applyBannerState(false)
    case .show: applyBannerState(true)
    case .unchanged: break
    }

    if surfaceErrors, let caught {
      syncError = manualSyncErrorMessage(error: caught, passkeyWasRequired: passkeyWasRequired)
    }
  }

  /// Animate the banner in/out so a sync-driven state flip doesn't produce a
  /// hard layout jump (the banner enters/leaves the VStack).
  private func applyBannerState(_ expired: Bool) {
    guard sessionExpired != expired else { return }
    withAnimation(.easeInOut(duration: 0.2)) { sessionExpired = expired }
  }

  private func resolveShowFavicons() {
    showFavicons = AppSettingsStore().fetchFaviconsCached
  }

  private func updateScreenRecordingState() {
    isScreenRecording = UIScreen.main.isCaptured
  }
}
