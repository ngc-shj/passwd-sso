import type {
  AutofillTargetHint,
  DecryptedEntry,
  ExtensionMessage,
  ExtensionResponse,
} from "../types/messages";
import {
  buildPersonalEntryAAD,
  VAULT_TYPE,
  decryptData,
  deriveAuthKeyBytes,
  computeAuthHash,
  deriveEncryptionKey,
  deriveWrappingKey,
  hexDecode,
  unwrapSecretKey,
  verifyKey,
  type EncryptedData,
} from "../lib/crypto";
import { EXT_API_PATH, extApiPath } from "../lib/api-paths";
import { readApiErrorBody } from "../lib/api-error-body";
import {
  deriveEcdhWrappingKey,
  unwrapEcdhPrivateKey,
  importEcdhPrivateKey,
  unwrapTeamKey,
  deriveTeamEncryptionKey,
  unwrapItemKey,
  deriveItemEncryptionKey,
  openTeamEntryField,
  buildItemKeyWrapAAD,
  type TeamKeyWrapContext,
} from "../lib/crypto-team";
import { getSettings, validateSettings, TimeoutAction } from "../lib/storage";
import { normalizeErrorCode } from "../lib/error-utils";
import { humanizeError } from "../lib/error-messages";
import { extractHost, isHostMatch, isInsecureHttpUrl, parseHttpOrigin } from "../lib/url-matching";
import {
  persistSession,
  loadSession,
  clearSession,
} from "../lib/session-storage";
import {
  DISCONNECT_REASON,
  type DisconnectReason,
  recordDisconnectReason,
  readDisconnectReason,
  clearDisconnectReason,
} from "../lib/disconnect-reason";
import {
  getDpopThumbprint,
  resetInMemoryKeyCache,
} from "../lib/dpop-key";
import { swFetchAuthenticated } from "./dpop-fetch";
import { isPasskeyRequiredResponse } from "../lib/passkey-required";
import {
  injectContentBundleAndResend,
  injectFillBundleInto,
  isNoAnswerError,
  isNoReceiverError,
  probeDocument,
  resendUntilReceived,
  type ProbedDocument,
} from "./content-bundle";
import { AUTOFILL_REQUEST_KIND, type AutofillRequestOrigin } from "./autofill-request-origin";
import { classifyError, warnBackground } from "./log";
import {
  attemptTokenRefreshWith,
  MIN_RETRY_HEADROOM_MS,
  revokeTokenOnServerWith,
  startConnect,
} from "./token-handler";
import {
  ALARM_TOKEN_TTL,
  ALARM_VAULT_LOCK,
  ALARM_TOKEN_REFRESH,
  ALARM_CLEAR_CLIPBOARD,
  TOKEN_BRIDGE_SCRIPT_ID,
  CMD_TRIGGER_AUTOFILL,
  CMD_COPY_PASSWORD,
  CMD_COPY_USERNAME,
  CMD_LOCK_VAULT,
  EXT_ENTRY_TYPE,
  EXT_MSG,
  EXTENSION_PAGE_ONLY_MESSAGES,
  PSSO_SHOW_SAVE_BANNER,
  PSSO_TRIGGER_INLINE_SUGGESTIONS,
  AUTOFILL_FILL,
  RECORD_ID_RE,
} from "../lib/constants";
import { MS_PER_SECOND, MS_PER_MINUTE } from "../lib/time";
import { generateTOTPCode } from "../lib/totp";
import {
  initContextMenu,
  setupContextMenu,
  updateContextMenuForTab,
  handleContextMenuClick,
  invalidateContextMenu,
  disableContextMenu,
  refreshContextMenu,
} from "./context-menu";
import {
  assertVaultEpoch,
  bumpVaultEpoch,
  currentVaultEpoch,
  isVaultEpochCurrent,
  VaultLockedError,
} from "./vault-epoch";
import {
  initLoginSave,
  handleLoginDetected,
  handleSaveLogin,
  handleUpdateLogin,
} from "./login-save";
import {
  initPasskeyProvider,
  handlePasskeyGetMatches,
  handlePasskeyCheckDuplicate,
  handlePasskeySignAssertion,
  handlePasskeyCreateCredential,
} from "./passkey-provider";
import { copyToClipboard } from "./clipboard";
import { isAllowedServerUrl } from "../lib/server-url";
import {
  clearPendingIntent,
  initHttpAuth,
  installHttpAuthLifecycle,
  registerHttpAuthBinding,
  removeHttpAuthBinding,
} from "./http-auth";
import {
  decidePrompt,
  getPromptView,
  openPrompt,
  registerPromptListeners,
  resetHttpAuthPrompts,
} from "./http-auth-prompt";

// ── In-memory state (token/userId persisted to chrome.storage.session) ──

let currentToken: string | null = null;
let tokenExpiresAt: number | null = null;
/** RFC 7638 JWK thumbprint of the DPoP key bound to the current token. */
let currentCnfJkt: string | null = null;
/**
 * The server that issued the current token. Every request carrying it goes
 * there and only there (see tokenServerUrl); null only for a token applied
 * without one (tests).
 */
let currentIssuerUrl: string | null = null;
let encryptionKey: CryptoKey | null = null;
let currentUserId: string | null = null;
let currentVaultSecretKeyHex: string | null = null;
// Tenant policy auto-lock override (null = use local setting)
let tenantAutoLockMinutes: number | null = null;
// Bumped whenever the connection itself changes (connect, disconnect) — not on
// token refresh, which rotates the token within the same connection. Lets an
// in-flight request tell "my token was rotated" from "a different connection
// (possibly another account) replaced mine".
let connectionGeneration = 0;
/** Bumped on every UNLOCK_VAULT commit, so an abandoned unlock rolls back only its own. */
let unlockCommitSeq = 0;
// Tenant policy override forcing "logout" as the vault-timeout action (C10).
// null = tenant has not stated a preference (or vault never unlocked yet) —
// the local vaultTimeoutAction setting applies.
let requireVaultTimeoutLogout: boolean | null = null;
// Version of the personal vault key currently in memory. Must match the key
// that encrypted each saved blob so the server can select the right key for
// history-compare decryption. Set from server's data.keyVersion at unlock;
// persisted through SW restart via session-storage.
let personalKeyVersion: number | null = null;

// Set true once any mutator (applyToken / clearToken→clearVault / clearVault /
// vault unlock) establishes authoritative token/vault state. A slow
// hydrateFromSession() that is still in flight when a message proceeds past
// awaitHydrationBounded() must NOT clobber (resurrect) what the user/flow just
// changed — e.g. re-deriving encryptionKey after an explicit LOCK_VAULT, or
// restoring a token after CLEAR_TOKEN. hydrateFromSession() checks this at each
// resume-after-await point and bails. Only meaningful during the single
// startup hydration; never reset (hydration runs once per SW lifetime).
let hydrationSuperseded = false;

// ── Team key state ──────────────────────────────────────────────
let ecdhPrivateKeyBytes: Uint8Array | null = null;
/** Encrypted ECDH data for session persistence (re-unwrap on SW restart) */
let ecdhEncryptedData: { ciphertext: string; iv: string; authTag: string } | null = null;

interface TeamKeyCacheEntry {
  key: CryptoKey;
  cachedAt: number;
}
const teamKeyCache = new Map<string, TeamKeyCacheEntry>();
const TEAM_KEY_CACHE_TTL_MS = 5 * MS_PER_MINUTE; // 5 minutes
const MAX_TEAM_KEY_CACHE = 50;
const MAX_TEAMS = 10;

const ACTIONABLE_TYPES: Set<string> = new Set([
  EXT_ENTRY_TYPE.LOGIN, EXT_ENTRY_TYPE.CREDIT_CARD,
  EXT_ENTRY_TYPE.IDENTITY, EXT_ENTRY_TYPE.PASSKEY,
]);
const CACHE_TTL_MS = MS_PER_MINUTE; // 1 minute
const REFRESH_BUFFER_MS = 2 * MS_PER_MINUTE; // refresh 2 min before expiry

let lastClipboardCopyTime = 0;

/** Schedule clipboard clear after a copy operation. */
async function scheduleClipboardClear(clipboardClearSeconds: number): Promise<void> {
  const clipMs = clipboardClearSeconds * MS_PER_SECOND;
  lastClipboardCopyTime = Date.now();
  await chrome.alarms.clear(ALARM_CLEAR_CLIPBOARD).catch(() => {});
  setTimeout(async () => {
    try {
      if (Date.now() - lastClipboardCopyTime >= clipMs) {
        await copyToClipboard("");
      }
    } catch {
      // ignore — offscreen document may have been closed
    }
  }, clipMs);
  chrome.alarms.create(ALARM_CLEAR_CLIPBOARD, {
    delayInMinutes: Math.max((clipboardClearSeconds * 2) / 60, 1),
  });
}

// In-memory cache for settings (updated via chrome.storage.onChanged + SW startup)
let cachedShowBadgeCount = true;
let cachedEnableContextMenu = true;
let cachedEnableInlineSuggestions = true;
let cachedClipboardClearSeconds = 30;
let cachedAutoCopyTotp = true;
let cachedShowSavePrompt = true;
let cachedShowUpdatePrompt = true;
let cachedVaultTimeoutAction: TimeoutAction = TimeoutAction.LOCK;

/** Resolve effective auto-lock minutes: tenant policy > local setting */
async function getEffectiveAutoLockMinutes(): Promise<number> {
  if (tenantAutoLockMinutes != null && tenantAutoLockMinutes > 0) {
    return tenantAutoLockMinutes;
  }
  const { autoLockMinutes } = await getSettings();
  return autoLockMinutes;
}

/** Resolve effective vault-timeout action: tenant policy (C10) > local setting */
function getEffectiveVaultTimeoutAction(): TimeoutAction {
  if (requireVaultTimeoutLogout) return TimeoutAction.LOGOUT;
  return cachedVaultTimeoutAction;
}

// ── C6: inactivity auto-lock ──────────────────────────────────
let lastActivityAt = 0;
const ACTIVITY_DEBOUNCE_MS = 30 * MS_PER_SECOND;

/**
 * Re-arm the vault-lock alarm on user activity (C6). `chrome.alarms.create`
 * with the same name replaces the pending alarm, so this postpones the real
 * fire time without the SW tracking any deadline itself. Debounced to at
 * most once per ACTIVITY_DEBOUNCE_MS so a burst of activity does not spam
 * chrome.alarms.create. A no-op while the vault is locked (no lock timer to
 * extend) or auto-lock is disabled (effectiveLock === 0).
 */
async function registerActivity(): Promise<void> {
  if (!encryptionKey) return;
  const epoch = currentVaultEpoch();
  const now = Date.now();
  if (now - lastActivityAt < ACTIVITY_DEBOUNCE_MS) return;
  lastActivityAt = now;
  const effectiveLock = await getEffectiveAutoLockMinutes();
  // A lock during the await cleared the alarm; re-arming it would later run
  // the vault-timeout path (and a tenant's logout) against a locked vault.
  if (!isVaultEpochCurrent(epoch)) return;
  if (effectiveLock > 0) {
    chrome.alarms.create(ALARM_VAULT_LOCK, { delayInMinutes: effectiveLock });
  }
}

// ── Pending save prompts (login detection → post-navigation banner) ──

interface PendingSavePrompt {
  host: string;
  // Origin (scheme, host, port) of the frame that submitted the login. A
  // pending credential is released only to a document with exactly this
  // origin — content scripts run in all frames, and a host or suffix match
  // would let a subdomain or another port's frame pull the password.
  frameOrigin: string;
  username: string;
  password: string;
  action: "save" | "update";
  existingEntryId?: string;
  existingTitle?: string;
  timestamp: number;
}

const PENDING_SAVE_TTL_MS = 30 * MS_PER_SECOND;
const MAX_PENDING_SAVES = 5;
const pendingSavePrompts = new Map<number, PendingSavePrompt>();

// ── Entry cache (TTL-based) ─────────────────────────────────

let cachedEntries: DecryptedEntry[] | null = null;
let cacheTimestamp = 0;
// Bumped by setCachedEntries whenever the menu-relevant view of the cache
// changes (or is cleared). Lets the context menu tell "my build is still
// fresh" from "the cache moved on under me" without diffing entries itself.
let cacheVersion = 0;

async function configureSessionStorageAccess(): Promise<void> {
  try {
    // Limit session storage to trusted extension contexts.
    await chrome.storage.session.setAccessLevel({
      accessLevel: "TRUSTED_CONTEXTS",
    });
  } catch {
    // Best effort: older browsers or restricted environments may not support this.
  }
}

// ── Offscreen keepalive ───────────────────────────────────
// Prevents SW termination during the 30-second idle timeout
// by pinging from the existing offscreen document (shared with clipboard).

async function ensureOffscreen(): Promise<void> {
  try {
    const exists = await chrome.offscreen.hasDocument?.();
    if (!exists) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["CLIPBOARD" as chrome.offscreen.Reason],
        justification: "Clipboard access and SW keepalive",
      });
    }
  } catch {
    // Best effort
  }
}

async function startKeepalive(isStillWanted: () => boolean = () => true): Promise<void> {
  await ensureOffscreen();
  // A lock while the offscreen document was being created already sent
  // stop-keepalive; starting now would keep the worker alive for a locked vault.
  if (!isStillWanted()) return;
  try {
    await chrome.runtime.sendMessage({ target: "offscreen", type: "start-keepalive" });
  } catch {
    // ignore
  }
}

async function stopKeepalive(): Promise<void> {
  try {
    await chrome.runtime.sendMessage({ target: "offscreen", type: "stop-keepalive" });
  } catch {
    // ignore — offscreen document may not exist
  }
}

function sameHosts(a: string[] | undefined, b: string[] | undefined): boolean {
  const aa = a ?? [];
  const bb = b ?? [];
  if (aa.length !== bb.length) return false;
  return aa.every((host, i) => host === bb[i]);
}

/** The fields that change what the context menu renders for an entry. */
function sameMenuView(a: DecryptedEntry, b: DecryptedEntry): boolean {
  return (
    a.id === b.id &&
    a.teamId === b.teamId &&
    a.entryType === b.entryType &&
    a.title === b.title &&
    a.username === b.username &&
    a.urlHost === b.urlHost &&
    sameHosts(a.additionalUrlHosts, b.additionalUrlHosts)
  );
}

function menuViewChanged(prev: DecryptedEntry[] | null, next: DecryptedEntry[]): boolean {
  if (!prev) return true;
  if (prev.length !== next.length) return true;
  return prev.some((entry, i) => !sameMenuView(entry, next[i]));
}

/**
 * The single writer to `cachedEntries`. Compares the incoming value
 * against the current cache over the menu-relevant view (no copy is kept —
 * the outgoing `cachedEntries` IS the previous value) before overwriting it.
 * A null value or a changed view bumps `cacheVersion` and rebuilds the
 * context menu, even on the same host; the debounce it goes through
 * absorbs a run of calls into one rebuild. Returns the version the
 * value was stored under.
 */
function setCachedEntries(entries: DecryptedEntry[] | null): number {
  const changed = entries === null || menuViewChanged(cachedEntries, entries);
  cachedEntries = entries;
  cacheTimestamp = entries === null ? 0 : Date.now();
  if (changed) {
    cacheVersion += 1;
    refreshContextMenu();
  }
  return cacheVersion;
}

function invalidateCache(): void {
  setCachedEntries(null);
}

/**
 * Fetch and decrypt personal + team overviews for the vault state `epoch`
 * belongs to. Throws VaultLockedError when that state has ended — a lock that
 * lands mid-fetch must surface as "locked", never as an empty or partial list.
 */
async function fetchFreshEntries(epoch: number): Promise<DecryptedEntry[]> {
  const [personalResult, teamResult] = await Promise.allSettled([
    (async () => {
      const res = await swFetch(EXT_API_PATH.PASSWORDS);
      if (!res.ok) return [];
      const raw = (await res.json()) as RawEntry[];
      return decryptOverviews(raw);
    })(),
    fetchAllTeamEntries(),
  ]);
  for (const result of [personalResult, teamResult]) {
    if (result.status === "rejected" && result.reason instanceof VaultLockedError) {
      throw result.reason;
    }
  }
  assertVaultEpoch(epoch);
  const personal = personalResult.status === "fulfilled" ? personalResult.value : [];
  const team = teamResult.status === "fulfilled" ? teamResult.value : [];
  return [...personal, ...team];
}

async function getCachedSnapshot(): Promise<{ entries: DecryptedEntry[]; version: number }> {
  if (!encryptionKey) throw new VaultLockedError();
  if (cachedEntries && Date.now() - cacheTimestamp < CACHE_TTL_MS) {
    return { entries: cachedEntries, version: cacheVersion };
  }
  const entries = await fetchFreshEntries(currentVaultEpoch());
  const version = setCachedEntries(entries);
  return { entries, version };
}

async function getCachedEntries(): Promise<DecryptedEntry[]> {
  return (await getCachedSnapshot()).entries;
}

/**
 * Securely clear token from memory and session storage.
 *
 * `reason` records WHY the connection ended so the popup can explain it. It is
 * written to a separate storage key that survives clearSession(); a subsequent
 * successful connect clears it (see applyToken).
 */
// Tenant policy belongs to the connection, not to the unlocked vault: a lock
// keeps the token, so it must keep the policy too, or the options page falls
// back to local settings while locked.
function clearTenantPolicy(): void {
  tenantAutoLockMinutes = null;
  requireVaultTimeoutLogout = null;
}

// Tenant policy is otherwise learned at unlock (via unlock/data); fetch it as
// soon as a connection exists so the options page shows the tenant's values
// before the first unlock. Best-effort: a failure leaves the policy unknown
// until that unlock, exactly as before.
async function refreshTenantPolicy(): Promise<void> {
  const tokenAtStart = currentToken;
  if (!tokenAtStart) return;
  try {
    const res = await swFetch(EXT_API_PATH.VAULT_STATUS);
    // A disconnect or reconnect during the round-trip cleared (or replaced)
    // the policy; writing this response would revive the old connection's.
    if (!res.ok || currentToken !== tokenAtStart) return;
    const data = (await res.json()) as {
      vaultAutoLockMinutes?: unknown;
      requireVaultTimeoutLogout?: unknown;
    };
    tenantAutoLockMinutes = typeof data.vaultAutoLockMinutes === "number"
      ? data.vaultAutoLockMinutes
      : null;
    requireVaultTimeoutLogout = typeof data.requireVaultTimeoutLogout === "boolean"
      ? data.requireVaultTimeoutLogout
      : null;
    persistState();
  } catch {
    // Network or parse failure: keep the policy unknown until unlock.
  }
}

function clearToken(reason: DisconnectReason = DISCONNECT_REASON.MANUAL): void {
  connectionGeneration += 1;
  bumpVaultEpoch();
  currentToken = null;
  tokenExpiresAt = null;
  currentCnfJkt = null;
  currentIssuerUrl = null;
  clearTenantPolicy();
  clearVault();
  chrome.alarms.clear(ALARM_TOKEN_REFRESH);
  // A TTL alarm left armed would fire later and overwrite `reason` with EXPIRED.
  chrome.alarms.clear(ALARM_TOKEN_TTL);
  clearSession().catch(() => {});
  void recordDisconnectReason(reason);
  void updateBadge();
}

/**
 * End the connection `generation` names because the server answered
 * PASSKEY_REQUIRED. Every later call — refreshes included — would get the same
 * refusal until the user registers a passkey, so keeping the token would only
 * leave the extension looking connected while nothing works. The recorded
 * reason makes the popup say why and link to the passkey page; reconnecting
 * after registering clears it (applyToken). The token is revoked best-effort
 * (self-revocation is exempt from the passkey gate), since it would otherwise
 * come back to life, unheld, once a passkey is registered.
 */
function endConnectionForPasskeyRequirement(generation: number): void {
  // A reconnect since the refused request belongs to a different connection.
  if (connectionGeneration !== generation || currentToken === null) return;
  const token = currentToken;
  const issuerUrl = currentIssuerUrl;
  clearToken(DISCONNECT_REASON.PASSKEY_REQUIRED);
  void revokeTokenOnServerWith({ getCurrentToken: () => token }, issuerUrl);
}

/**
 * The configured server URL changed. Whatever token exists stops being usable
 * synchronously, before any await — an in-flight hydration must not restore it
 * into memory meanwhile — whether or not its issuer is known (settings can be
 * lost while the session token survives). The token is revoked best-effort at
 * the server that issued it, recorded with it. A token whose issuer is unknown
 * is not revoked anywhere: the previous configured URL may be a different
 * server, and sending the token there is the leak this binding closes.
 */
function endConnectionForServerChange(): void {
  hydrationSuperseded = true;
  const heldToken = currentToken;
  const heldIssuer = currentIssuerUrl;
  // A not-yet-hydrated SW holds the token only in session storage. Start that
  // read first (issued before clearToken's clearSession), but clear without
  // waiting for it: the SW can be torn down mid-await, which would leave the
  // token stored for the next start to restore against the new server. If the
  // read loses the race the token is simply not revoked — revocation is
  // best-effort, removal is not.
  const stored = heldToken === null ? loadSession() : null;
  clearToken(DISCONNECT_REASON.MANUAL);

  void (async () => {
    const session = stored ? await stored : null;
    const token = heldToken ?? session?.token ?? null;
    const revokeAt = heldToken !== null ? heldIssuer : session?.issuerUrl ?? null;
    if (token === null || revokeAt === null) return;
    await revokeTokenOnServerWith({ getCurrentToken: () => token }, revokeAt);
  })().catch(() => {});
}

/**
 * Install a freshly-issued token into the SW state. Single source of truth
 * for the post-issuance bookkeeping (vault relock on user/session switch,
 * alarm scheduling, persistence). The production caller is the START_CONNECT
 * handler's `setToken` callback (see `token-handler.ts`).
 *
 * There is intentionally NO `chrome.runtime.onMessage` route into this
 * function. The previous `EXT_MSG.SET_TOKEN` message has been removed to
 * shrink the SW's attack surface — a renegade content script can no longer
 * inject a token by faking a chrome runtime message. The export exists so
 * tests can bootstrap SW token state directly without driving the full
 * bridge-code + exchange round-trip; tests run in the same JS context as
 * the SW under jsdom and have unrestricted module access.
 */
export function applyToken(
  token: string,
  expiresAt: number,
  cnfJkt: string,
  issuerUrl: string,
): void {
  hydrationSuperseded = true;
  connectionGeneration += 1;
  bumpVaultEpoch();
  const tokenChanged = currentToken !== null && currentToken !== token;
  if (tokenChanged) {
    // A new token may represent a different auth session/user.
    // Force vault relock to avoid carrying unlocked state across token rotation.
    clearTenantPolicy();
    clearVault();
  }

  currentToken = token;
  tokenExpiresAt = expiresAt;
  currentCnfJkt = cnfJkt;
  currentIssuerUrl = issuerUrl;

  const delayMs = expiresAt - Date.now();
  if (delayMs > 0) {
    chrome.alarms.create(ALARM_TOKEN_TTL, { when: expiresAt });
    scheduleRefreshAlarm(expiresAt);
    persistState();
    // Fresh connection succeeded — drop any stale disconnect banner.
    void clearDisconnectReason();
  } else {
    // Already expired
    clearToken(DISCONNECT_REASON.EXPIRED);
  }

  void updateBadge();
}

function clearVault(): void {
  hydrationSuperseded = true;
  bumpVaultEpoch();
  encryptionKey = null;
  currentUserId = null;
  currentVaultSecretKeyHex = null;
  personalKeyVersion = null;
  // Zero-clear ECDH private key bytes (defense-in-depth)
  if (ecdhPrivateKeyBytes) {
    ecdhPrivateKeyBytes.fill(0);
    ecdhPrivateKeyBytes = null;
  }
  ecdhEncryptedData = null;
  teamKeyCache.clear();
  invalidateCache();
  invalidateContextMenu();
  pendingSavePrompts.clear();
  // An open HTTP auth confirmation names an entry of the vault being locked:
  // settle it as cancel and close its window.
  resetHttpAuthPrompts();
  chrome.alarms.clear(ALARM_VAULT_LOCK);
  void stopKeepalive();
  persistState();
  void updateBadge();
}

async function clearAllTabBadges(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({});
    // Use null to remove per-tab override so the global badge (×/!) becomes visible.
    // An empty string "" would set a per-tab override that hides the global badge.
    await Promise.all(
      tabs
        .filter((tab) => tab.id)
        .map((tab) => chrome.action.setBadgeText({ text: null as unknown as string, tabId: tab.id! }).catch(() => {})),
    );
  } catch {
    // ignore — best effort cleanup
  }
}

async function updateBadgeForTab(tabId: number, url: string | undefined): Promise<void> {
  if (!currentToken || !encryptionKey) return;
  const epoch = currentVaultEpoch();
  if (!cachedShowBadgeCount) {
    await chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
    return;
  }
  try {
    if (!url) {
      await chrome.action.setBadgeText({ text: "", tabId });
      return;
    }
    const host = extractHost(url);
    const ownAppPage = host ? await isOwnAppPage(url) : false;
    // A lock during isOwnAppPage: clearVault is clearing the badges; no write
    // below (not even "", which hides the global locked badge) may follow it.
    if (!isVaultEpochCurrent(epoch)) return;
    if (!host || ownAppPage) {
      await chrome.action.setBadgeText({ text: "", tabId });
      return;
    }
    // Read from cache only — never trigger network fetches from badge updates.
    // Cache is populated by FETCH_PASSWORDS (popup open) and GET_MATCHES_FOR_URL
    // (form detection). Fetching here would race with autofill operations.
    if (!cachedEntries) {
      await chrome.action.setBadgeText({ text: "", tabId });
      return;
    }
    const count = cachedEntries.filter((e) => {
      if (e.entryType !== EXT_ENTRY_TYPE.LOGIN) return false;
      if (e.urlHost && isHostMatch(e.urlHost, host)) return true;
      return (e.additionalUrlHosts ?? []).some((h) => isHostMatch(h, host));
    }).length;
    const text = count === 0 ? "" : count > 99 ? "99+" : count.toString();
    await chrome.action.setBadgeText({ text, tabId });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: "#3B82F6", tabId });
    }
  } catch {
    await chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
  }
}

async function updateBadge(): Promise<void> {
  if (!currentToken) {
    await clearAllTabBadges();
    await chrome.action.setBadgeText({ text: "×" });
    await chrome.action.setBadgeBackgroundColor({ color: "#9CA3AF" });
    return;
  }
  if (!encryptionKey) {
    await clearAllTabBadges();
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#F59E0B" });
    return;
  }
  // Connected and vault unlocked — clear stale per-tab badges.
  // Per-tab match counts will be set by tabs.onActivated / tabs.onUpdated events.
  await clearAllTabBadges();
  await chrome.action.setBadgeText({ text: "" });
}

/**
 * Surface a failed context-menu fill on the toolbar badge.
 *
 * The context menu is the one fill path with no UI of its own: the popup and the
 * content dropdown both return {ok, error} to a view that renders it, so a
 * refused fill there is visible. Without this the menu would simply do nothing —
 * indistinguishable, from the user's side, from a broken extension. The badge is
 * used rather than chrome.notifications because the latter would require a new
 * permission for a message this brief.
 *
 * The marker is transient and self-clearing; updateBadgeForTab overwrites it on
 * the next navigation or tab switch regardless.
 */
const FILL_FAILURE_BADGE_MS = 4000;

async function notifyAutofillFailure(error: string): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tab?.id;
    if (tabId === undefined) return;
    await chrome.action.setBadgeText({ text: "!", tabId });
    await chrome.action.setBadgeBackgroundColor({ color: "#EF4444", tabId });
    await chrome.action.setTitle({ title: humanizeError(error), tabId });
    setTimeout(() => {
      void chrome.action.setTitle({ title: "", tabId }).catch(() => {});
      void updateBadgeForTab(tabId, tab?.url);
    }, FILL_FAILURE_BADGE_MS);
  } catch {
    // Badge is best-effort feedback; never let it break the click path.
  }
}

// ── Session persistence & token refresh ──────────────────────

/** Fire-and-forget persist of token state to chrome.storage.session */
function persistState(): void {
  if (currentToken && tokenExpiresAt && currentCnfJkt) {
    persistSession({
      token: currentToken,
      expiresAt: tokenExpiresAt,
      userId: currentUserId ?? undefined,
      vaultSecretKey: currentVaultSecretKeyHex ?? undefined,
      ecdhEncrypted: ecdhEncryptedData ?? undefined,
      tenantAutoLockMinutes,
      requireVaultTimeoutLogout,
      tokenCnfJkt: currentCnfJkt,
      personalKeyVersion: personalKeyVersion ?? undefined,
      issuerUrl: currentIssuerUrl ?? undefined,
    }).catch(() => {});
  }
}

// The in-memory fields hydrate assigned before it found the stored session
// unusable; clearing only storage would leave them for the SW's lifetime.
function discardRestoredSession(): void {
  bumpVaultEpoch();
  currentToken = null;
  tokenExpiresAt = null;
  currentIssuerUrl = null;
  currentUserId = null;
  currentVaultSecretKeyHex = null;
  personalKeyVersion = null;
  clearTenantPolicy();
}

/** Restore in-memory state from chrome.storage.session on SW startup */
async function hydrateFromSession(): Promise<void> {
  const state = await loadSession();
  if (!state) return;

  if (Date.now() >= state.expiresAt) {
    // SW restarted to find a stored session already past expiry — the TTL alarm
    // may have been lost when the SW was torn down. Record EXPIRED so the popup
    // still explains the disconnect.
    await clearSession();
    await recordDisconnectReason(DISCONNECT_REASON.EXPIRED);
    // The TTL alarm that woke this SW no-ops without a token, so the badge left
    // from before suspension would keep showing "connected".
    chrome.alarms.clear(ALARM_TOKEN_REFRESH);
    void updateBadge();
    return;
  }

  // A mutator may have run during the bounded message wait (awaitHydrationBounded)
  // while this slow hydration was still awaiting storage. It owns the authoritative
  // state now — bail rather than overwrite it. Re-checked after each later await.
  if (hydrationSuperseded) return;

  currentToken = state.token;
  tokenExpiresAt = state.expiresAt;
  currentIssuerUrl = state.issuerUrl ?? null;
  currentUserId = state.userId ?? null;
  currentVaultSecretKeyHex = state.vaultSecretKey ?? null;
  // Restore tenant-policy auto-lock so the options UI sees the override
  // even if the vault hasn't been re-unlocked in this SW lifetime.
  tenantAutoLockMinutes = state.tenantAutoLockMinutes ?? null;
  requireVaultTimeoutLogout = state.requireVaultTimeoutLogout ?? null;
  // Restore personal key version so saves after SW restart are stamped correctly.
  personalKeyVersion = state.personalKeyVersion ?? null;

  // Verify the persisted cnfJkt matches the current IDB DPoP key.
  // Mismatch → the key was reset mid-session; clear state so the user reconnects.
  try {
    const idbJkt = await getDpopThumbprint();
    if (hydrationSuperseded) return;
    if (state.tokenCnfJkt !== idbJkt) {
      discardRestoredSession();
      await clearSession();
      return;
    }
    currentCnfJkt = state.tokenCnfJkt;
  } catch {
    // A mutator that ran meanwhile owns the state now; do not clear it.
    if (hydrationSuperseded) return;
    // If DPoP key retrieval fails, clear state to be safe.
    discardRestoredSession();
    await clearSession();
    return;
  }

  // Only once the stored token is confirmed usable (cnfJkt matches the DPoP key).
  // Either field unknown (e.g. a session persisted before the logout policy
  // existed) → refetch; the response rewrites both together.
  if (tenantAutoLockMinutes === null || requireVaultTimeoutLogout === null) {
    void refreshTenantPolicy();
  }

  if (currentVaultSecretKeyHex) {
    try {
      const secretKey = hexDecode(currentVaultSecretKeyHex);
      const derived = await deriveEncryptionKey(secretKey);
      secretKey.fill(0);
      // An explicit LOCK_VAULT / CLEAR_TOKEN ran while we derived — do NOT
      // resurrect the vault key the user just cleared.
      if (hydrationSuperseded) return;
      encryptionKey = derived;
    } catch {
      if (hydrationSuperseded) return;
      encryptionKey = null;
      currentVaultSecretKeyHex = null;
      persistState();
    }

    // Restore ECDH private key for team features
    if (state.ecdhEncrypted && currentVaultSecretKeyHex) {
      try {
        const secretKeyForEcdh = hexDecode(currentVaultSecretKeyHex!);
        const ecdhWrappingKey = await deriveEcdhWrappingKey(secretKeyForEcdh);
        secretKeyForEcdh.fill(0);
        const unwrapped = await unwrapEcdhPrivateKey(
          state.ecdhEncrypted,
          ecdhWrappingKey,
        );
        if (hydrationSuperseded) return;
        ecdhPrivateKeyBytes = unwrapped;
        ecdhEncryptedData = state.ecdhEncrypted;
      } catch {
        if (hydrationSuperseded) return;
        ecdhPrivateKeyBytes = null;
        ecdhEncryptedData = null;
      }
    }
  }

  // Re-create TTL expiry alarm
  chrome.alarms.create(ALARM_TOKEN_TTL, { when: state.expiresAt });
  // Schedule refresh
  scheduleRefreshAlarm(state.expiresAt);

  // Restore vault auto-lock alarm and keepalive if vault is unlocked
  if (encryptionKey) {
    const effectiveLock = await getEffectiveAutoLockMinutes();
    if (hydrationSuperseded) return;
    if (effectiveLock > 0) {
      chrome.alarms.create(ALARM_VAULT_LOCK, { delayInMinutes: effectiveLock });
    }
    void startKeepalive(() => !hydrationSuperseded && encryptionKey !== null);
  }

  void updateBadge();
}

function scheduleRefreshAlarm(expiresAt: number): void {
  const now = Date.now();
  // Adaptive buffer: normally refresh 2 min before expiry, but if the
  // total TTL is shorter than 2 × the buffer, refresh at the half-life
  // instead. Prevents a refresh loop when tenant policy sets a short TTL
  // (e.g., 1 min): without this clamp, every newly-issued token would
  // immediately fall inside the 2-min window and trigger another refresh.
  const ttl = Math.max(0, expiresAt - now);
  const buffer = Math.min(REFRESH_BUFFER_MS, Math.floor(ttl / 2));
  const refreshAt = expiresAt - buffer;
  // Floor the refresh time to at least a few seconds in the future so
  // we never schedule an alarm in the past (Chrome coerces that to "now"
  // and we'd loop anyway).
  const effectiveRefreshAt = Math.max(refreshAt, now + MIN_RETRY_HEADROOM_MS);
  chrome.alarms.create(ALARM_TOKEN_REFRESH, { when: effectiveRefreshAt });
}

async function attemptTokenRefresh(): Promise<void> {
  const generation = connectionGeneration;
  // The refresh response arrives after awaits: a logout, disconnect or server
  // change in the meantime ended this connection, and its answer must neither
  // bring the token back nor end (or re-arm alarms for) a newer connection.
  const isSameConnection = () => connectionGeneration === generation;
  await attemptTokenRefreshWith({
    getCurrentToken: () => currentToken,
    getTokenExpiresAt: () => tokenExpiresAt,
    getIssuerUrl: () => currentIssuerUrl,
    setToken: (token, expiresAt) => {
      if (!isSameConnection()) return;
      currentToken = token;
      tokenExpiresAt = expiresAt;
      persistState();
    },
    // Carry forward cnfJkt from refresh response (server preserves binding per C10).
    setCnfJkt: (cnfJkt) => {
      if (!isSameConnection()) return;
      currentCnfJkt = cnfJkt;
    },
    // A refresh that the server rejects (401/403/404) means the session is no
    // longer valid — record it as REVOKED, not the default MANUAL.
    clearToken: () => {
      if (isSameConnection()) clearToken(DISCONNECT_REASON.REVOKED);
    },
    endForPasskeyRequirement: () => endConnectionForPasskeyRequirement(generation),
    scheduleRefreshAlarm: (expiresAt) => {
      if (isSameConnection()) scheduleRefreshAlarm(expiresAt);
    },
    createTtlAlarm: (when) => {
      if (isSameConnection()) chrome.alarms.create(ALARM_TOKEN_TTL, { when });
    },
  });
}

async function revokeCurrentTokenOnServer(): Promise<void> {
  await revokeTokenOnServerWith(
    { getCurrentToken: () => currentToken },
    currentIssuerUrl,
  );
}

// ── Refresh single-flight (C5 extension technical approach) ──────────────
// Every refresh caller (the ALARM_TOKEN_REFRESH alarm, the lazy expiry checks
// in GET_TOKEN/GET_STATUS, and the 401-retry in swFetch) awaits the SAME
// promise instead of racing independent refresh calls. A caller that arrives
// while a refresh is already running adopts its result — e.g. the alarm's
// refresh updates currentToken/tokenExpiresAt before a concurrent lazy-expiry
// check re-reads them, instead of that check wrongly clearing a token that
// was about to be renewed. SW termination drops this promise together with
// whatever request was in flight; no cross-restart state is needed, since a
// lost request either gets retried within C5's replay grace window or falls
// back to the next scheduled refresh with the old (still-valid) token.
let inflightRefresh: Promise<boolean> | null = null;

async function refreshTokenSingleFlight(): Promise<boolean> {
  if (!inflightRefresh) {
    inflightRefresh = (async () => {
      await attemptTokenRefresh();
      return currentToken !== null;
    })().finally(() => {
      inflightRefresh = null;
    });
  }
  return inflightRefresh;
}

async function isOwnAppPage(url: string): Promise<boolean> {
  let pageUrl: URL;
  try {
    pageUrl = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(pageUrl.protocol)) return false;

  const { serverUrl } = await chrome.storage.local.get("serverUrl");
  // A server URL the rule refuses (plain http off localhost) is no server.
  if (!isAllowedServerUrl(serverUrl)) {
    return false;
  }
  let base: URL;
  try {
    base = new URL(serverUrl);
  } catch {
    return false;
  }
  if (pageUrl.origin !== base.origin) {
    return false;
  }
  const bp = base.pathname || "/";
  if (pageUrl.pathname !== bp && !pageUrl.pathname.startsWith(bp.endsWith("/") ? bp : `${bp}/`)) {
    return false;
  }

  // This is our own app — suppress inline suggestions, auto-save banner, etc.
  return true;
}

// Harden session storage visibility on SW startup (best-effort).
void configureSessionStorageAccess();

// Hydrate on SW startup
const hydrationPromise = hydrateFromSession().catch(() => {});

// Upper bound a message handler's wait for hydration. hydrateFromSession()
// reads IndexedDB + runs crypto; if any of that wedges, an unbounded
// `await hydrationPromise` in handleMessage blocks GET_STATUS forever and the
// popup spins on its loading state with no Lock/Sign-out buttons. Cap the wait
// so handlers proceed (in a not-yet-hydrated state) rather than hang — the
// popup retries and a later message re-checks once hydration settles. The
// alarm path keeps the unbounded await (a delayed token refresh is harmless,
// and proceeding early there could wrongly clear a token mid-hydration).
const HYDRATION_TIMEOUT_MS = 5 * MS_PER_SECOND;

function awaitHydrationBounded(): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, HYDRATION_TIMEOUT_MS);
  });
  return Promise.race([hydrationPromise, timeout]).finally(() => clearTimeout(timer));
}

// Initialize setting caches on SW startup
getSettings().then((s) => {
  const v = validateSettings(s);
  cachedShowBadgeCount = v.showBadgeCount;
  cachedEnableContextMenu = v.enableContextMenu;
  cachedEnableInlineSuggestions = v.enableInlineSuggestions;
  cachedClipboardClearSeconds = v.clipboardClearSeconds;
  cachedAutoCopyTotp = v.autoCopyTotp;
  cachedShowSavePrompt = v.showSavePrompt;
  cachedShowUpdatePrompt = v.showUpdatePrompt;
  cachedVaultTimeoutAction = v.vaultTimeoutAction;
});

// ── Context menu ─────────────────────────────────────────────

initContextMenu({
  getCachedSnapshot,
  getCacheVersion: () => cacheVersion,
  isHostMatch,
  extractHost,
  isConnected: () => currentToken !== null,
  isVaultUnlocked: () => encryptionKey !== null,
  isContextMenuEnabled: async () => cachedEnableContextMenu,
  performAutofill: (entryId, tabId, origin, teamId) =>
    performAutofillForEntry(entryId, tabId, origin, undefined, teamId),
  notifyFillFailure: (error) => {
    void notifyAutofillFailure(error);
  },
});

// ── Login save ──────────────────────────────────────────────

initLoginSave({
  getEncryptionKey: () => encryptionKey,
  getCurrentUserId: () => currentUserId,
  getKeyVersion: () => personalKeyVersion ?? 1,
  getCachedEntries,
  isHostMatch,
  extractHost,
  swFetch,
  invalidateCache,
});

initPasskeyProvider({
  getEncryptionKey: () => encryptionKey,
  getCurrentUserId: () => currentUserId,
  getKeyVersion: () => personalKeyVersion ?? 1,
  getCachedEntries,
  swFetch,
  invalidateCache,
});

// HTTP authentication (#905). Registered synchronously at the top level so a
// challenge that wakes the SW finds its listener; every step is guarded, so a
// browser or mock without the optional APIs still starts the SW.
try {
  initHttpAuth({
    isVaultUnlocked: () => encryptionKey !== null && currentUserId !== null,
    currentUserId: () => (encryptionKey !== null ? currentUserId : null),
    awaitHydrationBounded,
    currentVaultEpoch,
    isVaultEpochCurrent,
    fetchAndDecryptEntry,
    getEntryOverview: async (entryId, teamId) => {
      const entry = (await getCachedEntries()).find(
        (e) => e.id === entryId && (e.teamId ?? undefined) === teamId,
      );
      return entry ? { title: entry.title, username: entry.username, entryType: entry.entryType } : null;
    },
    openPrompt,
  });
  registerPromptListeners();
  installHttpAuthLifecycle();
} catch (err) {
  warnBackground("http-auth-listener-register-failed", classifyError(err));
}

// Register MAIN world WebAuthn interceptor via scripting API.
// Only the scripting API can inject into MAIN world while bypassing page CSP.
// Called once at module top-level; unregister-first avoids "Duplicate script ID" errors.
void (async () => {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: ["webauthn-interceptor"] }).catch(() => {});
    await chrome.scripting.registerContentScripts([{
      id: "webauthn-interceptor",
      matches: ["https://*/*", "http://localhost/*"],
      js: ["src/content/webauthn-interceptor.js"],
      runAt: "document_start",
      world: "MAIN" as chrome.scripting.ExecutionWorld,
      allFrames: true,
    }]);
  } catch (err) {
    warnBackground("webauthn-interceptor-register-failed", classifyError(err));
  }
})();

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenu();
});
chrome.runtime.onStartup.addListener(() => {
  setupContextMenu();
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  chrome.tabs.get(activeInfo.tabId).then((tab) => {
    updateContextMenuForTab(tab.id!, tab.url);
    void updateBadgeForTab(tab.id!, tab.url);
  }).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") {
    // Clear stale badge count during navigation
    chrome.action.setBadgeText({ text: "", tabId }).catch(() => {});
  }
  if (changeInfo.status === "complete") {
    updateContextMenuForTab(tabId, tab.url);
    void updateBadgeForTab(tabId, tab.url);

    // Push pending save prompt to the new page after navigation.
    // Use a short delay to give content scripts (document_idle) time to load.
    // Do NOT delete from the map before confirming delivery — the pull
    // mechanism (CHECK_PENDING_SAVE) acts as a fallback if push fails.
    const pending = pendingSavePrompts.get(tabId);
    if (pending) {
      if (Date.now() - pending.timestamp >= PENDING_SAVE_TTL_MS) {
        pendingSavePrompts.delete(tabId);
      } else {
        // Security: only push to pages on the same host as the original login.
        // Prevents sending plain-text password to unrelated domains after
        // cross-origin redirects (e.g., OAuth flows).
        if (!tab.url || httpOriginOf(tab.url) !== pending.frameOrigin) {
          pendingSavePrompts.delete(tabId);
          return;
        }
        setTimeout(async () => {
          // A newer login replaced this prompt while the timer ran: that one
          // schedules its own push.
          if (pendingSavePrompts.get(tabId) !== pending) return;
          // Re-check prompt preferences at delivery time
          if (pending.action === "save" && !cachedShowSavePrompt) {
            pendingSavePrompts.delete(tabId);
            return;
          }
          if (pending.action === "update" && !cachedShowUpdatePrompt) {
            pendingSavePrompts.delete(tabId);
            return;
          }
          // The host was checked when the tab completed, but the top frame can
          // navigate during this delay. Pin the document it holds now, check
          // that one, and address the password to it alone: a document that
          // replaces it later cannot receive it. Top frame only — the banner is
          // top-frame UI and the password must never reach a subframe.
          let probed: ProbedDocument;
          try {
            probed = await probeDocument({ tabId, frameIds: [0] });
          } catch {
            // No single document to pin: leave the prompt for the pull
            // (CHECK_PENDING_SAVE), which checks the asking document's host.
            return;
          }
          // A lock (clearVault empties the map) or a newer login during the
          // probe: this prompt — the typed password and a vault title — is no
          // longer one to deliver.
          if (pendingSavePrompts.get(tabId) !== pending) return;
          if (probed.origin !== pending.frameOrigin) {
            pendingSavePrompts.delete(tabId);
            return;
          }
          chrome.tabs.sendMessage(tabId, {
            type: PSSO_SHOW_SAVE_BANNER,
            host: pending.host,
            username: pending.username,
            password: pending.password,
            action: pending.action,
            existingEntryId: pending.existingEntryId,
            existingTitle: pending.existingTitle,
          }, { documentId: probed.documentId }).then(() => {
            // Delivered successfully — remove from pending
            pendingSavePrompts.delete(tabId);
          }).catch(() => {
            // Content script not ready — leave in map for pull mechanism
          });
        }, 500);
      }
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingSavePrompts.delete(tabId);
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  // C6: a context-menu click is user activity — re-arm the vault-lock alarm.
  void registerActivity();
  handleContextMenuClick(info, tab);
});

// ── Alarm: auto-clear on expiry ──────────────────────────────

chrome.alarms.onAlarm.addListener((alarm) => {
  // MV3: SW may have just woken up to handle this alarm. Wait for hydrateFromSession()
  // to populate currentToken / tokenExpiresAt / cachedVaultTimeoutAction from
  // chrome.storage.session before running handlers — otherwise getCurrentToken()
  // returns null and attemptTokenRefresh() silently early-returns, dropping the
  // refresh entirely.
  (async () => {
    await hydrationPromise;
    // No token: the connection already ended and recorded its own reason (a
    // clear that raced the alarm's removal); EXPIRED would overwrite it.
    if (alarm.name === ALARM_TOKEN_TTL && currentToken !== null) {
      clearToken(DISCONNECT_REASON.EXPIRED);
    }
    if (alarm.name === ALARM_VAULT_LOCK) {
      if (getEffectiveVaultTimeoutAction() === TimeoutAction.LOGOUT) {
        await revokeCurrentTokenOnServer();
        clearToken(DISCONNECT_REASON.TIMEOUT_LOGOUT);
      } else {
        clearVault();
      }
    }
    if (alarm.name === ALARM_TOKEN_REFRESH) {
      await refreshTokenSingleFlight();
    }
    if (alarm.name === ALARM_CLEAR_CLIPBOARD) {
      if (Date.now() - lastClipboardCopyTime >= cachedClipboardClearSeconds * MS_PER_SECOND) {
        await copyToClipboard("");
      }
    }
  })().catch(() => {});
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.serverUrl) {
    const { oldValue, newValue } = changes.serverUrl;
    if (oldValue !== newValue) {
      endConnectionForServerChange();
    }
    if (newValue) {
      registerTokenBridgeScript(String(newValue)).catch(() => {});
    }
  }
  // Update in-memory caches
  if (changes.showBadgeCount) cachedShowBadgeCount = changes.showBadgeCount.newValue !== false;
  if (changes.enableContextMenu) cachedEnableContextMenu = changes.enableContextMenu.newValue !== false;
  if (changes.enableInlineSuggestions) cachedEnableInlineSuggestions = changes.enableInlineSuggestions.newValue !== false;
  if (changes.autoCopyTotp) cachedAutoCopyTotp = changes.autoCopyTotp.newValue !== false;
  if (changes.showSavePrompt) cachedShowSavePrompt = changes.showSavePrompt.newValue !== false;
  if (changes.showUpdatePrompt) cachedShowUpdatePrompt = changes.showUpdatePrompt.newValue !== false;
  if (changes.clipboardClearSeconds) {
    const raw = changes.clipboardClearSeconds.newValue;
    if (typeof raw === "number" && raw > 0) cachedClipboardClearSeconds = raw;
  }
  if (changes.vaultTimeoutAction) {
    // @types/chrome 0.2.x types newValue as unknown; narrow to string before
    // the membership test validates it against the TimeoutAction values.
    const raw = changes.vaultTimeoutAction.newValue;
    if (typeof raw === "string" && (Object.values(TimeoutAction) as string[]).includes(raw)) {
      cachedVaultTimeoutAction = raw as TimeoutAction;
    }
  }
  // Context menu toggle
  if (changes.enableContextMenu) {
    if (!cachedEnableContextMenu) {
      // Routed through the menu module so the teardown joins the same
      // serialization chain as every rebuild; a bare removeAll here would wipe
      // the parent out from under an in-flight create batch.
      disableContextMenu().catch(() => {});
    } else {
      setupContextMenu();
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs[0]?.id) updateContextMenuForTab(tabs[0].id, tabs[0].url);
      });
    }
  }
  // Badge toggle — refresh active tab badge
  if (changes.showBadgeCount) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]?.id) void updateBadgeForTab(tabs[0].id, tabs[0].url);
    });
  }
  // Clipboard clear delay — reschedule alarm if a copy is pending
  if (changes.clipboardClearSeconds && lastClipboardCopyTime > 0) {
    chrome.alarms.clear(ALARM_CLEAR_CLIPBOARD).catch(() => {});
    chrome.alarms.create(ALARM_CLEAR_CLIPBOARD, {
      delayInMinutes: Math.max((cachedClipboardClearSeconds * 2) / 60, 1),
    });
  }
  // Auto-lock minutes
  if (changes.autoLockMinutes) {
    if (!encryptionKey) return;
    // Tenant policy takes precedence — ignore local setting changes
    if (tenantAutoLockMinutes != null && tenantAutoLockMinutes > 0) return;
    const newValue = changes.autoLockMinutes.newValue;
    if (typeof newValue !== "number" || !Number.isFinite(newValue)) return;
    chrome.alarms.clear(ALARM_VAULT_LOCK);
    if (newValue > 0) {
      chrome.alarms.create(ALARM_VAULT_LOCK, { delayInMinutes: newValue });
    }
  }
});

async function registerTokenBridgeScript(serverUrl: string): Promise<void> {
  let origin: string;
  try {
    origin = new URL(serverUrl).origin;
  } catch {
    return;
  }
  try {
    await chrome.scripting.unregisterContentScripts({
      ids: [TOKEN_BRIDGE_SCRIPT_ID],
    });
  } catch {
    // ignore
  }
  // Never bridge a token into a server the server-URL rule refuses.
  if (!isAllowedServerUrl(serverUrl)) return;
  const allowed = await chrome.permissions.contains({
    origins: [`${origin}/*`],
  });
  if (!allowed) return;
  await chrome.scripting.registerContentScripts([
    {
      id: TOKEN_BRIDGE_SCRIPT_ID,
      matches: [`${origin}/*`],
      js: ["src/content/token-bridge.js"],
      runAt: "document_start",
    },
  ]);
}

// Exported so tests can wait for it: left pending across a module reset, it
// would register on the next test's freshly installed chrome mock.
export const tokenBridgeRegistration: Promise<void> = getSettings()
  .then(({ serverUrl }) => registerTokenBridgeScript(serverUrl))
  .catch(() => {});

chrome.commands.onCommand.addListener(async (command) => {
  // C6: a keyboard shortcut is user activity — re-arm the vault-lock alarm.
  void registerActivity();

  if (command === CMD_TRIGGER_AUTOFILL) {
    if (!currentToken || !encryptionKey || !currentUserId) return;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) return;
    if (!extractHost(tab.url)) return;

    try {
      await chrome.tabs.sendMessage(tab.id, { type: PSSO_TRIGGER_INLINE_SUGGESTIONS });
    } catch {
      // Ensure content script is present on already-open tabs, then retry.
      const tabId = tab.id;
      try {
        await injectContentBundleAndResend({ tabId, allFrames: true }, () =>
          chrome.tabs.sendMessage(tabId, { type: PSSO_TRIGGER_INLINE_SUGGESTIONS }),
        );
      } catch {
        // ignore on restricted pages
      }
    }
    return;
  }

  if (command === CMD_LOCK_VAULT) {
    clearVault();
    return;
  }

  if (command === CMD_COPY_PASSWORD || command === CMD_COPY_USERNAME) {
    if (!currentToken || !encryptionKey || !currentUserId) {
      return;
    }
    const key = encryptionKey;
    const userId = currentUserId;
    const epoch = currentVaultEpoch();

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.url) {
      return;
    }

    const tabHost = extractHost(tab.url);
    if (!tabHost) {
      return;
    }

    try {
      const entries = await getCachedEntries();
      const match = entries.find(
        (e) => e.entryType === EXT_ENTRY_TYPE.LOGIN && (
          (e.urlHost && isHostMatch(e.urlHost, tabHost)) ||
          (e.additionalUrlHosts ?? []).some((h) => isHostMatch(h, tabHost))
        ),
      );
      if (!match) {
        return;
      }

      // Fetch full blob to get password/username
      let blob: { password?: string | null; username?: string | null };

      if (match.teamId) {
        const result = await fetchAndDecryptTeamBlob(match.teamId, match.id);
        if (!result) return;
        blob = result.blob as typeof blob;
      } else {
        const res = await swFetch(extApiPath.passwordById(match.id));
        if (!res.ok) return;

        const data = (await res.json()) as {
          encryptedBlob: { ciphertext: string; iv: string; authTag: string };
          aadVersion?: number;
          id: string;
        };

        const aad =
          (data.aadVersion ?? 0) >= 1
            ? buildPersonalEntryAAD(userId, data.id, VAULT_TYPE.BLOB)
            : undefined;
        const plaintext = await decryptData(data.encryptedBlob, key, aad);
        // Narrow: V8 embeds a window of the INPUT in a JSON.parse SyntaxError, and
        // the input here is decrypted vault plaintext. GCM authenticates the
        // plaintext; it does not make it JSON.
        try {
          blob = JSON.parse(plaintext) as typeof blob;
        } catch {
          warnBackground("copy-command-failed", "syntax-error");
          return;
        }
      }

      const value =
        command === CMD_COPY_PASSWORD
          ? blob.password ?? null
          : blob.username ?? null;
      if (!value) return;

      // Copy via offscreen document (no page DOM manipulation, no focus stealing)
      await copyToClipboard(value, () => assertVaultEpoch(epoch));

      await scheduleClipboardClear(cachedClipboardClearSeconds);
    } catch (err) {
      // Locked while the command ran: nothing was copied, nothing to report.
      if (err instanceof VaultLockedError) return;
      warnBackground("copy-command-failed", classifyError(err));
    }
  }
});

/**
 * Where a request carrying the current token goes: the server that issued it.
 * The configured URL is read only to notice that it changed under a held
 * token — storage.onChanged can run after a read that already sees the new
 * value — and then the connection ends instead of the token going anywhere.
 */
async function tokenServerUrl(): Promise<string> {
  const issuer = currentIssuerUrl;
  // A token without a recorded issuer is never sent anywhere.
  if (issuer === null) throw new Error("NO_TOKEN");
  const { serverUrl } = await getSettings();
  if (currentIssuerUrl !== issuer) throw new Error("NO_TOKEN");
  if (serverUrl !== issuer) {
    endConnectionForServerChange();
    throw new Error("NO_TOKEN");
  }
  return issuer;
}

/**
 * `opts.epoch`: the vault epoch the caller's request belongs to. Asserted after
 * this function's own awaits, immediately before each send — the body of a
 * write is encrypted for the vault state it was built in, so it must never go
 * out after a lock or under another connection. Every member that writes passes
 * one.
 */
async function swFetch(
  path: string,
  init?: RequestInit,
  opts: { epoch?: number } = {},
): Promise<Response> {
  const generation = connectionGeneration;
  const res = await swFetchWithExpiryRetry(path, init, opts);
  // The caller still sees the 403 and fails its request as before; ending the
  // connection is what stops the next ones.
  if (await isPasskeyRequiredResponse(res)) {
    endConnectionForPasskeyRequirement(generation);
  }
  return res;
}

async function swFetchWithExpiryRetry(
  path: string,
  init: RequestInit | undefined,
  opts: { epoch?: number },
): Promise<Response> {
  const assertFresh = () => {
    if (opts.epoch !== undefined) assertVaultEpoch(opts.epoch);
  };
  if (!currentToken) {
    throw new Error("NO_TOKEN");
  }
  const generationAtStart = connectionGeneration;
  const serverUrl = await tokenServerUrl();
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new Error("INVALID_SERVER_URL");
  }
  // http://*/* is an optional host permission (HTTP auth), so a granted
  // origin no longer implies an allowed server: apply the server-URL rule.
  if (!isAllowedServerUrl(serverUrl)) {
    throw new Error("HTTPS_REQUIRED");
  }
  const allowed = await chrome.permissions.contains({
    origins: [`${parsed.origin}/*`],
  });
  if (!allowed) {
    throw new Error("PERMISSION_DENIED");
  }

  assertFresh();
  // The issuer was resolved before the awaits above: a disconnect and
  // reconnect meanwhile would pair the new token with the old issuer.
  if (connectionGeneration !== generationAtStart || currentIssuerUrl !== serverUrl) {
    throw new Error("NO_TOKEN");
  }
  const tokenUsed = currentToken;
  const generationUsed = connectionGeneration;
  const res = await swFetchAuthenticated(path, init, serverUrl, tokenUsed, assertFresh);

  // 401 retry (C5 extension technical approach): the token may have expired
  // between issuance and this call. Attempt a single-flight refresh and, on
  // success, retry ONCE with the new token. Only when the token is at or near
  // its expiry: routes answer every auth failure with a generic 401, and a
  // refresh cannot fix a rejected proof or a revoked token — it only rotates
  // the token. Never for the refresh endpoint itself — attemptTokenRefreshWith
  // already owns that call directly.
  // Never resend under a different connection: the request (e.g. a create
  // whose body is encrypted to the previous account) belongs to the one that
  // built it.
  if (
    res.status === 401 &&
    path !== EXT_API_PATH.EXTENSION_TOKEN_REFRESH &&
    connectionGeneration === generationUsed
  ) {
    // Rotated by a concurrent refresh (e.g. the alarm) while this request was
    // in flight: the 401 is for the old token, so retry with the current one.
    if (currentToken !== null && currentToken !== tokenUsed) {
      assertFresh();
      return swFetchAuthenticated(path, init, serverUrl, currentToken, assertFresh);
    }
    const nearExpiry = tokenExpiresAt !== null && Date.now() >= tokenExpiresAt - REFRESH_BUFFER_MS;
    if (nearExpiry) {
      const refreshed = await refreshTokenSingleFlight();
      if (refreshed && currentToken && connectionGeneration === generationUsed) {
        assertFresh();
        return swFetchAuthenticated(path, init, serverUrl, currentToken, assertFresh);
      }
    }
  }

  return res;
}

/**
 * C2 consumer: after a locally-verified unlock, tell the server so it can
 * record presence for the token family (bounds the family's idle timeout —
 * see docs/archive/review/long-lived-client-login-plan.md). Fire-and-forget
 * and never blocks or fails the local unlock — the GCM/artifact check already
 * proved the passphrase. Uses swFetchAuthenticated directly (not swFetch) so
 * a 401 here is observed and logged as-is rather than silently retried: per
 * C2 every outcome is distinguishable by status alone, and a 401 on THIS
 * route always means a token/DPoP-layer failure, never a wrong passphrase.
 */
async function recordUnlockPresence(authHash: string, epoch: number): Promise<void> {
  if (!currentToken) return;
  const generation = connectionGeneration;
  try {
    const serverUrl = await tokenServerUrl();
    // The hash proves the unlock this epoch committed; after a lock or a
    // reconnect it would be posted under a token it does not belong to.
    if (!isVaultEpochCurrent(epoch) || !currentToken) return;
    const res = await swFetchAuthenticated(
      EXT_API_PATH.VAULT_UNLOCK_VERIFY,
      { method: "POST", body: JSON.stringify({ authHash }) },
      serverUrl,
      currentToken,
      () => assertVaultEpoch(epoch),
    );
    if (res.ok) {
      // Presence moved forward, so a refresh can now extend the token's
      // expiry (refreshes stop scheduling themselves once it is capped).
      // Wait out any refresh already in flight: it may have read presence
      // before this verify committed, and adopting its result would miss the
      // extension.
      void (async () => {
        if (inflightRefresh) await inflightRefresh.catch(() => false);
        await refreshTokenSingleFlight();
      })();
      return;
    }
    if (res.status === 422) {
      warnBackground("vault-unlock-verify-mismatch", "unknown");
    } else if (res.status === 401) {
      warnBackground("vault-unlock-verify-token-failure", "unknown");
    } else if (await isPasskeyRequiredResponse(res)) {
      endConnectionForPasskeyRequirement(generation);
    } else if (res.status === 403) {
      warnBackground("vault-unlock-verify-account-locked", "unknown");
    } else if (res.status === 429) {
      warnBackground("vault-unlock-verify-rate-limited", "unknown");
    } else {
      warnBackground("vault-unlock-verify-failed", "unknown");
    }
  } catch (err) {
    // A lock before the send is not a network failure; nothing was sent.
    if (err instanceof VaultLockedError) return;
    warnBackground("vault-unlock-verify-network-error", classifyError(err));
  }
}

type RawEntry = {
  id: string;
  encryptedOverview: { ciphertext: string; iv: string; authTag: string };
  entryType: string;
  aadVersion?: number;
  urlHost?: string;
  deletedAt?: string | null;
  isArchived?: boolean;
};

async function decryptOverviews(raw: RawEntry[]): Promise<DecryptedEntry[]> {
  if (!encryptionKey || !currentUserId) throw new VaultLockedError();
  // Decrypt with the key and user this call started under, not whatever the
  // globals hold after the next await.
  const key = encryptionKey;
  const userId = currentUserId;
  const epoch = currentVaultEpoch();
  const active = raw.filter((item) => !item.deletedAt && !item.isArchived && ACTIONABLE_TYPES.has(item.entryType));
  const entries: DecryptedEntry[] = [];
  for (const item of active) {
    const aad =
      (item.aadVersion ?? 0) >= 1
        ? buildPersonalEntryAAD(userId, item.id, VAULT_TYPE.OVERVIEW)
        : undefined;
    try {
      const plaintext = await decryptData(
        item.encryptedOverview,
        key,
        aad
      );
      const overview = JSON.parse(plaintext) as {
        title?: string;
        username?: string;
        urlHost?: string;
        additionalUrlHosts?: string[];
        cardholderName?: string;
        fullName?: string;
        relyingPartyId?: string;
        credentialId?: string;
        creationDate?: string;
      };
      const additionalUrlHosts = Array.isArray(overview.additionalUrlHosts)
        ? overview.additionalUrlHosts.filter((h) => typeof h === "string" && h)
        : [];
      entries.push({
        id: item.id,
        title: overview.title ?? "",
        username:
          overview.username ??
          overview.cardholderName ??
          overview.fullName ??
          "",
        urlHost: overview.urlHost ?? "",
        ...(additionalUrlHosts.length > 0 && { additionalUrlHosts }),
        entryType: item.entryType,
        ...(overview.relyingPartyId && { relyingPartyId: overview.relyingPartyId }),
        ...(overview.credentialId && { credentialId: overview.credentialId }),
        ...(overview.creationDate && { creationDate: overview.creationDate }),
      });
    } catch {
      // Skip entries that fail to decrypt/parse
    }
  }
  assertVaultEpoch(epoch);
  return entries;
}

// ── Team types ──────────────────────────────────────────────────

type RawTeamEntry = {
  id: string;
  entryType: string;
  encryptedOverview: string;
  overviewIv: string;
  overviewAuthTag: string;
  aadVersion?: number;
  teamKeyVersion: number;
  itemKeyVersion?: number;
  encryptedItemKey?: string;
  itemKeyIv?: string;
  itemKeyAuthTag?: string;
  deletedAt?: string | null;
  isArchived?: boolean;
};

// ── Team key management ─────────────────────────────────────────

/** The teamKeyCache key. userId keeps one user's team keys from another's. */
function teamKeyCacheKey(userId: string, teamId: string, keyVersion: number | undefined): string {
  return `${userId}:${teamId}:${keyVersion}`;
}

async function getTeamEncryptionKey(
  teamId: string,
  keyVersion?: number,
): Promise<CryptoKey | null> {
  if (!ecdhPrivateKeyBytes || !currentUserId) return null;
  // The user, ECDH key and vault state this call started under; the cache
  // write and the return are checked against them after the awaits below.
  const userId = currentUserId;
  const ecdhKeyBytes = ecdhPrivateKeyBytes;
  const epoch = currentVaultEpoch();

  // Check cache first when keyVersion is known (avoids redundant network request)
  if (keyVersion != null) {
    const earlyKey = teamKeyCacheKey(userId, teamId, keyVersion);
    const earlyCached = teamKeyCache.get(earlyKey);
    if (earlyCached && Date.now() - earlyCached.cachedAt < TEAM_KEY_CACHE_TTL_MS) {
      return earlyCached.key;
    }
  }

  // Fetch member key from server
  const queryParam = keyVersion != null ? `?keyVersion=${keyVersion}` : "";
  const res = await swFetch(`${extApiPath.teamMemberKey(teamId)}${queryParam}`);
  if (!res.ok) return null;

  const memberKey = (await res.json()) as {
    encryptedTeamKey: string;
    teamKeyIv: string;
    teamKeyAuthTag: string;
    ephemeralPublicKey: string;
    hkdfSalt: string;
    keyVersion: number;
    wrapVersion: number;
  };

  const cacheKey = teamKeyCacheKey(userId, teamId, memberKey.keyVersion);

  // Check cache
  const cached = teamKeyCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < TEAM_KEY_CACHE_TTL_MS) {
    return cached.key;
  }

  // Import ECDH private key and unwrap team key
  const memberPrivateKey = await importEcdhPrivateKey(ecdhKeyBytes);

  const ctx: TeamKeyWrapContext = {
    teamId,
    toUserId: userId,
    keyVersion: memberKey.keyVersion,
    wrapVersion: memberKey.wrapVersion,
  };

  const encrypted: EncryptedData = {
    ciphertext: memberKey.encryptedTeamKey,
    iv: memberKey.teamKeyIv,
    authTag: memberKey.teamKeyAuthTag,
  };

  const teamKeyBytes = await unwrapTeamKey(
    encrypted,
    memberKey.ephemeralPublicKey,
    memberPrivateKey,
    memberKey.hkdfSalt,
    ctx,
  );

  const teamEncKey = await deriveTeamEncryptionKey(teamKeyBytes);
  teamKeyBytes.fill(0);
  // A lock during the awaits above: neither cache nor return the key.
  assertVaultEpoch(epoch);

  // LRU eviction if cache is full
  if (teamKeyCache.size >= MAX_TEAM_KEY_CACHE) {
    let oldestKey: string | undefined;
    let oldestTime = Infinity;
    for (const [k, v] of teamKeyCache) {
      if (v.cachedAt < oldestTime) {
        oldestTime = v.cachedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) teamKeyCache.delete(oldestKey);
  }

  teamKeyCache.set(cacheKey, { key: teamEncKey, cachedAt: Date.now() });
  return teamEncKey;
}

// ── Team overview decryption ────────────────────────────────────

async function decryptTeamOverviews(
  teamId: string,
  teamName: string,
  raw: RawTeamEntry[],
): Promise<DecryptedEntry[]> {
  const active = raw.filter(
    (item) => !item.deletedAt && !item.isArchived && ACTIONABLE_TYPES.has(item.entryType),
  );
  const userId = currentUserId;
  const epoch = currentVaultEpoch();
  // A stale cached team key is refetched once per key version per call — not
  // once per undecryptable entry, which would cost a member-key round trip for
  // every corrupt entry on every refill.
  const invalidatedKeys = new Set<string>();

  async function decryptSingleEntry(item: RawTeamEntry): Promise<DecryptedEntry | null> {
    const itemKeyVersion = item.itemKeyVersion ?? 0;
    let decryptionKey: CryptoKey | null;

    if (itemKeyVersion >= 1) {
      // ItemKey required but missing — skip entry
      if (!item.encryptedItemKey || !item.itemKeyIv || !item.itemKeyAuthTag) return null;
      const teamEncKey = await getTeamEncryptionKey(teamId, item.teamKeyVersion);
      if (!teamEncKey) return null;
      const itemKeyWrapAAD = buildItemKeyWrapAAD(teamId, item.id, item.teamKeyVersion);
      const itemKeyBytes = await unwrapItemKey(
        { ciphertext: item.encryptedItemKey, iv: item.itemKeyIv, authTag: item.itemKeyAuthTag },
        teamEncKey,
        itemKeyWrapAAD,
      );
      decryptionKey = await deriveItemEncryptionKey(itemKeyBytes);
      itemKeyBytes.fill(0);
    } else {
      decryptionKey = await getTeamEncryptionKey(teamId, item.teamKeyVersion);
    }

    if (!decryptionKey) return null;
    const plaintext = await openTeamEntryField(
      { ciphertext: item.encryptedOverview, iv: item.overviewIv, authTag: item.overviewAuthTag },
      decryptionKey,
      { teamId, entryId: item.id, vaultType: "overview", itemKeyVersion },
    );
    const overview = JSON.parse(plaintext) as {
      title?: string;
      username?: string;
      urlHost?: string;
      additionalUrlHosts?: string[];
      cardholderName?: string;
      fullName?: string;
    };
    const additionalUrlHosts = Array.isArray(overview.additionalUrlHosts)
      ? overview.additionalUrlHosts.filter((h) => typeof h === "string" && h)
      : [];
    return {
      id: item.id,
      title: overview.title ?? "",
      username: overview.username ?? overview.cardholderName ?? overview.fullName ?? "",
      urlHost: overview.urlHost ?? "",
      ...(additionalUrlHosts.length > 0 && { additionalUrlHosts }),
      entryType: item.entryType,
      teamId,
      teamName,
    };
  }

  const entries: DecryptedEntry[] = [];
  for (const item of active) {
    try {
      const result = await decryptSingleEntry(item);
      if (result) entries.push(result);
    } catch (err) {
      if (err instanceof VaultLockedError) throw err;
      // Invalidate the cached team key (the key getTeamEncryptionKey stored)
      // and retry once.
      const cacheKey = userId ? teamKeyCacheKey(userId, teamId, item.teamKeyVersion) : null;
      if (cacheKey && teamKeyCache.has(cacheKey) && !invalidatedKeys.has(cacheKey)) {
        invalidatedKeys.add(cacheKey);
        teamKeyCache.delete(cacheKey);
        try {
          const result = await decryptSingleEntry(item);
          if (result) entries.push(result);
        } catch (retryErr) {
          if (retryErr instanceof VaultLockedError) throw retryErr;
          // Second attempt failed — skip this entry
        }
      }
    }
  }
  assertVaultEpoch(epoch);
  return entries;
}

// ── Fetch all team entries ──────────────────────────────────────

async function fetchAllTeamEntries(): Promise<DecryptedEntry[]> {
  if (!encryptionKey) throw new VaultLockedError();
  // Unlocked without an ECDH key (no team membership set up): no team entries.
  if (!ecdhPrivateKeyBytes || !currentUserId) return [];
  const epoch = currentVaultEpoch();

  try {
    const teamsRes = await swFetch(EXT_API_PATH.TEAMS);
    if (!teamsRes.ok) return [];

    const teams = (await teamsRes.json()) as Array<{ id: string; name: string }>;
    const limitedTeams = teams.slice(0, MAX_TEAMS);

    const results = await Promise.allSettled(
      limitedTeams.map(async (team) => {
        const res = await swFetch(extApiPath.teamPasswords(team.id));
        if (!res.ok) return [];
        const raw = (await res.json()) as RawTeamEntry[];
        return decryptTeamOverviews(team.id, team.name, raw);
      }),
    );

    const entries: DecryptedEntry[] = [];
    for (const result of results) {
      if (result.status === "fulfilled") {
        entries.push(...result.value);
      } else if (result.reason instanceof VaultLockedError) {
        throw result.reason;
      }
    }
    assertVaultEpoch(epoch);
    return entries;
  } catch (err) {
    if (err instanceof VaultLockedError) throw err;
    return [];
  }
}

// ── Team entry blob decryption helper ───────────────────────────

async function fetchAndDecryptTeamBlob(
  teamId: string,
  entryId: string,
): Promise<{ blob: Record<string, unknown>; overview: Record<string, unknown>; entryType: string } | null> {
  const epoch = currentVaultEpoch();
  const res = await swFetch(extApiPath.teamPasswordById(teamId, entryId));
  if (!res.ok) return null;

  const data = (await res.json()) as {
    id: string;
    entryType: string;
    encryptedBlob: string;
    blobIv: string;
    blobAuthTag: string;
    encryptedOverview: string;
    overviewIv: string;
    overviewAuthTag: string;
    aadVersion?: number;
    teamKeyVersion: number;
    itemKeyVersion?: number;
    encryptedItemKey?: string;
    itemKeyIv?: string;
    itemKeyAuthTag?: string;
  };

  const itemKeyVersion = data.itemKeyVersion ?? 0;
  let decryptionKey: CryptoKey | null;

  if (itemKeyVersion >= 1) {
    if (!data.encryptedItemKey || !data.itemKeyIv || !data.itemKeyAuthTag) return null;
    const teamEncKey = await getTeamEncryptionKey(teamId, data.teamKeyVersion);
    // No team key because the vault locked meanwhile is "locked", not "not found".
    assertVaultEpoch(epoch);
    if (!teamEncKey) return null;
    const itemKeyWrapAAD = buildItemKeyWrapAAD(teamId, data.id, data.teamKeyVersion);
    const itemKeyBytes = await unwrapItemKey(
      { ciphertext: data.encryptedItemKey, iv: data.itemKeyIv, authTag: data.itemKeyAuthTag },
      teamEncKey,
      itemKeyWrapAAD,
    );
    decryptionKey = await deriveItemEncryptionKey(itemKeyBytes);
    itemKeyBytes.fill(0);
  } else {
    decryptionKey = await getTeamEncryptionKey(teamId, data.teamKeyVersion);
  }

  assertVaultEpoch(epoch);
  if (!decryptionKey) return null;

  const blobPlain = await openTeamEntryField(
    { ciphertext: data.encryptedBlob, iv: data.blobIv, authTag: data.blobAuthTag },
    decryptionKey,
    { teamId, entryId: data.id, vaultType: "blob", itemKeyVersion },
  );

  const overviewPlain = await openTeamEntryField(
    { ciphertext: data.encryptedOverview, iv: data.overviewIv, authTag: data.overviewAuthTag },
    decryptionKey,
    { teamId, entryId: data.id, vaultType: "overview", itemKeyVersion },
  );

  // Same narrowing as the personal path: a JSON.parse SyntaxError carries a window
  // of decrypted team plaintext, and these errors reach both the copy-command catch
  // and — via normalizeErrorCode → humanizeError — a rendered popup toast. null is
  // already this function's documented failure return and every caller branches on it.
  // A lock during the decrypts above: the plaintext belongs to a vault that is gone.
  assertVaultEpoch(epoch);
  try {
    return {
      blob: JSON.parse(blobPlain) as Record<string, unknown>,
      overview: JSON.parse(overviewPlain) as Record<string, unknown>,
      entryType: data.entryType,
    };
  } catch {
    return null;
  }
}

// ── Entry fetch and decrypt (autofill, HTTP auth) ───────────────

type DecryptedEntryBlob = {
  url?: string | null;
  password?: string | null;
  username?: string | null;
  loginId?: string | null;
  userId?: string | null;
  email?: string | null;
  customFields?: Array<{ label?: string; value?: string; type?: string }>;
  totp?: { secret: string; algorithm?: string; digits?: number; period?: number };
  // CREDIT_CARD fields
  cardholderName?: string | null;
  cardNumber?: string | null;
  expiryMonth?: string | null;
  expiryYear?: string | null;
  cvv?: string | null;
  // IDENTITY fields
  fullName?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  middleName?: string | null;
  familyNameKana?: string | null;
  givenNameKana?: string | null;
  address?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
  phone?: string | null;
  dateOfBirth?: string | null;
  nationality?: string | null;
  idNumber?: string | null;
};
type DecryptedEntryOverview = {
  username?: string | null;
  urlHost?: string | null;
  additionalUrlHosts?: string[] | null;
};

/** Why fetchAndDecryptEntry produced no entry; a server error code passes through. */
type EntryAccessError = "VAULT_LOCKED" | "FETCH_FAILED" | "INVALID_ENTRY" | (string & {});

type EntryAccessResult =
  | {
      ok: true;
      blob: DecryptedEntryBlob;
      overview: DecryptedEntryOverview;
      entryType: string;
    }
  | { ok: false; error: EntryAccessError };

/**
 * Fetch one entry (personal, or the team's when `teamId` is given) and decrypt
 * its blob and overview, for the vault state `epoch` names. A lock at any point
 * up to the return answers VAULT_LOCKED, which outranks every other failure.
 * Decrypt failures other than a lock propagate, as they did inline in
 * performAutofillForEntry.
 */
export async function fetchAndDecryptEntry(
  entryId: string,
  teamId: string | undefined,
  epoch: number,
): Promise<EntryAccessResult> {
  const lockedResult = { ok: false, error: "VAULT_LOCKED" } as const;
  const vaultKey = encryptionKey;
  const vaultUserId = currentUserId;
  if (!vaultKey || !vaultUserId || !isVaultEpochCurrent(epoch)) return lockedResult;

  let blobPlain: string;
  let overviewPlain: string;
  let entryType: string;

  if (teamId) {
    // Team entry — use team API + team crypto
    let result: Awaited<ReturnType<typeof fetchAndDecryptTeamBlob>>;
    try {
      result = await fetchAndDecryptTeamBlob(teamId, entryId);
    } catch (err) {
      if (err instanceof VaultLockedError) return lockedResult;
      throw err;
    }
    if (!result) {
      if (!isVaultEpochCurrent(epoch)) return lockedResult;
      return { ok: false, error: "FETCH_FAILED" };
    }
    blobPlain = JSON.stringify(result.blob);
    overviewPlain = JSON.stringify(result.overview);
    entryType = result.entryType;
  } else {
    // Personal entry
    const res = await swFetch(extApiPath.passwordById(entryId));
    if (!res.ok) {
      const body = await readApiErrorBody(res);
      if (!isVaultEpochCurrent(epoch)) return lockedResult;
      return { ok: false, error: body?.error || "FETCH_FAILED" };
    }
    const data = (await res.json()) as {
      encryptedBlob: { ciphertext: string; iv: string; authTag: string };
      encryptedOverview: { ciphertext: string; iv: string; authTag: string };
      aadVersion?: number;
      id: string;
      entryType: string;
    };

    // Dual-field path: blob and overview each need their own AAD (BLOB vs
    // OVERVIEW) — never share one, or the app-written overview won't decrypt.
    const useAad = (data.aadVersion ?? 0) >= 1;
    const blobAad = useAad
      ? buildPersonalEntryAAD(vaultUserId, data.id, VAULT_TYPE.BLOB)
      : undefined;
    const overviewAad = useAad
      ? buildPersonalEntryAAD(vaultUserId, data.id, VAULT_TYPE.OVERVIEW)
      : undefined;
    blobPlain = await decryptData(data.encryptedBlob, vaultKey, blobAad);
    overviewPlain = await decryptData(
      data.encryptedOverview,
      vaultKey,
      overviewAad,
    );
    entryType = data.entryType;
  }
  // A lock during the fetch or the decrypts: every return below, failures
  // included, belongs to a vault that is gone.
  if (!isVaultEpochCurrent(epoch)) return lockedResult;

  // Narrow: a JSON.parse SyntaxError embeds a window of its input, and the
  // callers surface the message through normalizeErrorCode into a rendered
  // popup toast. normalizeErrorCode now refuses free-form messages, and this
  // narrowing is the second layer — the parse failure is not diagnosable from
  // its message anyway.
  try {
    return {
      ok: true,
      blob: JSON.parse(blobPlain) as DecryptedEntryBlob,
      overview: JSON.parse(overviewPlain) as DecryptedEntryOverview,
      entryType,
    };
  } catch {
    return { ok: false, error: "INVALID_ENTRY" };
  }
}

/** Whether a fill listener's answer reports at least one written field. */
function isFilledAnswer(answer: unknown): boolean {
  if (typeof answer !== "object" || answer === null) return false;
  const filled = (answer as { filled?: unknown }).filled;
  return typeof filled === "number" && Number.isInteger(filled) && filled > 0;
}

async function performAutofillForEntry(
  entryId: string,
  tabId: number,
  origin: AutofillRequestOrigin,
  targetHint?: AutofillTargetHint,
  teamId?: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!encryptionKey || !currentUserId) {
    return { ok: false, error: "VAULT_LOCKED" };
  }
  // The vault state this fill belongs to. Every delivery below asserts it right
  // before the payload leaves: a lock during a probe, an inject or a resend
  // sleep must stop the credential, not just the next fetch.
  const epoch = currentVaultEpoch();
  const lockedResult = { ok: false, error: "VAULT_LOCKED" } as const;

  // Every delivery of the decrypted payload goes to one document whose host was
  // checked, addressed by documentId so a navigation in between cannot receive
  // it: the content sender's own document, or a document probed before the
  // first send (context menu, popup CC/Identity) or before the fallback (popup
  // LOGIN). The one exception is the popup LOGIN first send, which is broadcast
  // tab-wide so a login form inside an iframe fills; each frame checks its own
  // host against allowedHosts / topFrameOrigin (isFrameAllowedToFill).
  //
  // The frame a probe reads. A content request names its document; the context
  // menu names the clicked frame; the popup names no frame, so the top frame.
  // Never `allFrames`: that would inject the decrypted credential into every
  // frame, including a cross-origin third-party iframe whose page JS could read
  // the filled value.
  const probeTarget: chrome.scripting.InjectionTarget =
    origin.kind === AUTOFILL_REQUEST_KIND.CONTENT
      ? { tabId, documentIds: [origin.documentId] }
      : {
          tabId,
          frameIds: [origin.kind === AUTOFILL_REQUEST_KIND.CONTEXT_MENU ? origin.frameId : 0],
        };
  // Pin the document the request is bound to. A content request accepts only its
  // own document: if that one is gone, the fill fails rather than following the
  // frame to a document the user never picked from.
  const pinDocument = async (): Promise<ProbedDocument | null> => {
    try {
      const probed = await probeDocument(probeTarget);
      if (
        origin.kind === AUTOFILL_REQUEST_KIND.CONTENT &&
        probed.documentId !== origin.documentId
      ) {
        return null;
      }
      return probed;
    } catch {
      return null;
    }
  };
  const sendToDocument = (payload: unknown, documentId: string): Promise<unknown> => {
    assertVaultEpoch(epoch);
    return chrome.tabs.sendMessage(tabId, payload, { documentId });
  };

  const access = await fetchAndDecryptEntry(entryId, teamId, epoch);
  if (!access.ok) return { ok: false, error: access.error };
  const { blob, overview, entryType } = access;

  // Hosts this entry is bound to. Sent to the content script so each frame can
  // self-verify its host before writing the password (the popup LOGIN fill is
  // broadcast to every frame).
  const entryHosts = [
    overview.urlHost ?? "",
    ...(overview.additionalUrlHosts ?? []),
  ].filter((h): h is string => typeof h === "string" && h.length > 0);

  // Hosts the entry was saved for over plain http: its url and its url-type
  // custom fields whose scheme is http:. Matching is by host only, so without
  // this an https entry would also fill the same host's http page, which a
  // network attacker can serve. An insecure page gets a LOGIN only on one of
  // these, and never a card or an identity.
  const entryHttpHosts = [
    blob.url,
    ...(Array.isArray(blob.customFields) ? blob.customFields : [])
      .filter((f) => f.type?.toLowerCase() === "url")
      .map((f) => f.value),
  ]
    .map((value) => {
      if (typeof value !== "string") return null;
      try {
        return new URL(value).protocol === "http:" ? extractHost(value) : null;
      } catch {
        return null;
      }
    })
    .filter((h): h is string => typeof h === "string" && h.length > 0);
  const refusedAsInsecure = (pageUrl: string): boolean => {
    if (!isInsecureHttpUrl(pageUrl)) return false;
    if (entryType !== EXT_ENTRY_TYPE.LOGIN) return true;
    const pageHost = extractHost(pageUrl);
    return !pageHost || !entryHttpHosts.some((h) => isHostMatch(h, pageHost));
  };
  // A probed document is checked on its URL and on its effective origin, which
  // an about:blank or srcdoc frame inherits from its creator.
  const refusesInsecureDocument = (probed: ProbedDocument): boolean =>
    refusedAsInsecure(probed.url) || refusedAsInsecure(probed.origin);
  const insecureRefusedResult = { ok: false, error: "INSECURE_PAGE_FILL_REFUSED" } as const;
  // The page the request names is known before any send: the popup's
  // expectedOrigin, or the content sender's own URL.
  const requestPageUrl =
    origin.kind === AUTOFILL_REQUEST_KIND.POPUP
      ? origin.expectedOrigin
      : origin.kind === AUTOFILL_REQUEST_KIND.CONTENT
        ? origin.senderUrl
        : null;
  if (requestPageUrl !== null && refusedAsInsecure(requestPageUrl)) {
    return { ok: false, error: "INSECURE_PAGE_FILL_REFUSED" };
  }

  // Origin re-binding for content-driven fills: when the caller does not trust
  // the entryId's origin — the content-script path, and the context menu, whose
  // items are persisted browser state that outlives the navigation they were
  // built for — a LOGIN password must only be released to a page whose host
  // matches the entry's own host(s). This mirrors the passkey path's
  // isSenderAuthorizedForRpId defense-in-depth and closes the gap where host
  // filtering lived only in the untrusted content-side dropdown.
  // CC/Identity are user-picked and hostless by design, so scope to LOGIN.
  // The popup is exempt: the user picked the entry for the page the popup
  // showed, and the delivery is bound to that page's origin instead.
  if (
    origin.kind !== AUTOFILL_REQUEST_KIND.POPUP &&
    entryType === EXT_ENTRY_TYPE.LOGIN
  ) {
    const senderHost = origin.senderHost;
    const matches = entryHosts.some((h) => isHostMatch(h, senderHost));
    if (!matches) {
      return { ok: false, error: "ORIGIN_MISMATCH" };
    }
  }

  // Whether a probed document may receive this entry. LOGIN: a document on one
  // of the entry's hosts, or, for the popup, on the exact origin the user saw.
  // CC/Identity are hostless by design and have no content-side gate, so the
  // document must be the requester's: on the sender host, or on the popup's
  // exact origin. An insecure http document is refused first, unless it is a
  // LOGIN's http host (C4).
  const acceptsDocument = (probed: ProbedDocument): boolean => {
    if (refusesInsecureDocument(probed)) return false;
    if (
      origin.kind === AUTOFILL_REQUEST_KIND.POPUP &&
      probed.origin === origin.expectedOrigin
    ) {
      return true;
    }
    const probedHost = extractHost(probed.origin);
    if (!probedHost) return false;
    if (entryType === EXT_ENTRY_TYPE.LOGIN) {
      return entryHosts.some((h) => isHostMatch(h, probedHost));
    }
    return origin.kind !== AUTOFILL_REQUEST_KIND.POPUP && probedHost === origin.senderHost;
  };

  // Delivers `payload` to one document and judges its answer. Only a
  // no-receiver rejection (no listener in that document yet: the manifest
  // content script never ran, or the page is outside its scope) injects the
  // fill's receiver into that document and resends. Any other rejection may
  // follow a delivery, so it is never re-delivered; the "message port closed"
  // rejection is a delivery nobody answered. Success is an answer with
  // filled > 0. A lock is checked before every failure return.
  //
  // `pinned` is the document already probed for this delivery; without one the
  // fallback probes the request's frame first, and that document must still
  // pass the host rule (the frame may have navigated since the request).
  const deliverToDocument = async (
    payload: unknown,
    documentId: string,
    pinned: ProbedDocument | null,
  ): Promise<{ ok: boolean; error?: string }> => {
    let answer: unknown;
    try {
      answer = await sendToDocument(payload, documentId);
    } catch (err) {
      if (!isVaultEpochCurrent(epoch)) return lockedResult;
      if (!isNoAnswerError(err)) {
        if (!isNoReceiverError(err)) return { ok: false, error: "AUTOFILL_FAILED" };
        const target = pinned ?? (await pinDocument());
        if (!isVaultEpochCurrent(epoch)) return lockedResult;
        if (!target || !acceptsDocument(target)) return { ok: false, error: "AUTOFILL_INJECT_FAILED" };
        try {
          await injectFillBundleInto(tabId, target);
          answer = await resendUntilReceived(() => sendToDocument(payload, target.documentId));
        } catch (resendErr) {
          // Inject-and-resend is the only fallback: a document the bundle
          // cannot reach (outside the fill scope, or no listener after the
          // resends) gets nothing.
          if (!isVaultEpochCurrent(epoch)) return lockedResult;
          if (!isNoAnswerError(resendErr)) return { ok: false, error: "AUTOFILL_INJECT_FAILED" };
        }
      }
    }
    // A frame that wrote nothing, no answer, or a malformed one is not a fill.
    if (!isFilledAnswer(answer)) {
      if (!isVaultEpochCurrent(epoch)) return lockedResult;
      return { ok: false, error: "AUTOFILL_NOTHING_FILLED" };
    }
    return { ok: true };
  };

  // CC/Identity delivery: one pinned document only, never a frame or the tab.
  // A content request is already bound to its document; any other request
  // probes its frame first and checks the document it found.
  const deliverToRequester = async (
    payload: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (origin.kind === AUTOFILL_REQUEST_KIND.CONTENT) {
      return deliverToDocument(payload, origin.documentId, null);
    }
    const pinned = await pinDocument();
    if (!isVaultEpochCurrent(epoch)) return lockedResult;
    if (!pinned) return { ok: false, error: "AUTOFILL_INJECT_FAILED" };
    if (refusesInsecureDocument(pinned)) return insecureRefusedResult;
    if (!acceptsDocument(pinned)) return { ok: false, error: "ORIGIN_MISMATCH" };
    return deliverToDocument(payload, pinned.documentId, pinned);
  };

  // ── Credit Card autofill path ──
  // autofill-cc-lib.ts is bundled in form-detector.ts (manifest content_scripts),
  // so the AUTOFILL_CC_FILL listener is already present — no executeScript needed
  // on the happy path (mirrors the LOGIN path below).
  if (entryType === EXT_ENTRY_TYPE.CREDIT_CARD) {
    const cardNumber = blob.cardNumber ?? "";
    if (!cardNumber) {
      return { ok: false, error: "NO_CARD_NUMBER" };
    }
    const ccPayload = {
      type: EXT_MSG.AUTOFILL_CC_FILL,
      cardholderName: blob.cardholderName ?? "",
      cardNumber,
      expiryMonth: blob.expiryMonth ?? "",
      expiryYear: blob.expiryYear ?? "",
      cvv: blob.cvv ?? "",
    };
    return deliverToRequester(ccPayload);
  }

  // ── Identity autofill path ──
  // autofill-identity-lib.ts is bundled in form-detector.ts (manifest
  // content_scripts), so the AUTOFILL_IDENTITY_FILL listener is already present.
  if (entryType === EXT_ENTRY_TYPE.IDENTITY) {
    const identityPayload = {
      type: EXT_MSG.AUTOFILL_IDENTITY_FILL,
      fullName: blob.fullName ?? "",
      givenName: blob.givenName ?? "",
      familyName: blob.familyName ?? "",
      familyNameKana: blob.familyNameKana ?? "",
      givenNameKana: blob.givenNameKana ?? "",
      // Structured addressLine1 is the canonical source; legacy entries store
      // the monolithic `address` instead.
      address: blob.addressLine1 ?? blob.address ?? "",
      addressLine2: blob.addressLine2 ?? "",
      city: blob.city ?? "",
      state: blob.state ?? "",
      postalCode: blob.postalCode ?? "",
      country: blob.country ?? "",
      phone: blob.phone ?? "",
      email: blob.email ?? "",
      dateOfBirth: blob.dateOfBirth ?? "",
      nationality: blob.nationality ?? "",
    };
    return deliverToRequester(identityPayload);
  }

  // ── LOGIN autofill path (original logic) ──
  const password = blob.password ?? null;
  const username =
    overview.username ??
    blob.username ??
    blob.loginId ??
    blob.userId ??
    blob.email ??
    "";

  const customFields = Array.isArray(blob.customFields) ? blob.customFields : [];

  // Generic text custom fields for autofill by input id/name matching
  const textCustomFields = customFields
    .filter((f) => (!f.type || f.type.toLowerCase() === "text") && f.label && f.value)
    .map(({ label, value }) => ({ label: label!, value: value! }));

  const serializableTargetHint = targetHint
    ? {
        ...(typeof targetHint.id === "string" && targetHint.id
          ? { id: targetHint.id }
          : {}),
        ...(typeof targetHint.name === "string" && targetHint.name
          ? { name: targetHint.name }
          : {}),
        ...(typeof targetHint.type === "string" && targetHint.type
          ? { type: targetHint.type }
          : {}),
        ...(typeof targetHint.autocomplete === "string" &&
        targetHint.autocomplete
          ? { autocomplete: targetHint.autocomplete }
          : {}),
      }
    : null;

  let totpCode: string | undefined;
  if (blob.totp?.secret) {
    try {
      totpCode = generateTOTPCode(blob.totp);
    } catch {
      // TOTP generation failure must not block username/password autofill
    }
  }

  if (!password && !totpCode) {
    return { ok: false, error: "NO_PASSWORD" };
  }

  // autofill-lib.ts is bundled in form-detector.ts (manifest content_scripts),
  // so the AUTOFILL_FILL listener is already present — no executeScript needed.
  const loginPayload = {
    type: AUTOFILL_FILL,
    username,
    ...(password ? { password } : {}),
    ...(totpCode ? { totpCode } : {}),
    ...(serializableTargetHint ? { targetHint: serializableTargetHint } : {}),
    ...(textCustomFields.length ? { customFields: textCustomFields } : {}),
    // Each receiving frame checks its own host against these before writing,
    // and the top frame also its origin against topFrameOrigin (popup only).
    ...(entryHosts.length ? { allowedHosts: entryHosts } : {}),
    // An insecure http frame also needs its host among these (absent denies).
    allowedHttpHosts: entryHttpHosts,
    ...(origin.kind === AUTOFILL_REQUEST_KIND.POPUP
      ? { topFrameOrigin: origin.expectedOrigin }
      : {}),
  };
  // A content request goes to its own document, a context-menu click to the
  // clicked frame's probed document. Every failure returns before the TOTP
  // copy, so a fill that never landed copies no code.
  if (origin.kind === AUTOFILL_REQUEST_KIND.CONTENT) {
    const delivered = await deliverToDocument(loginPayload, origin.documentId, null);
    if (!delivered.ok) return delivered;
  } else if (origin.kind === AUTOFILL_REQUEST_KIND.CONTEXT_MENU) {
    const pinned = await pinDocument();
    // A lock during the probe outranks what the probe found.
    if (!isVaultEpochCurrent(epoch)) return lockedResult;
    if (!pinned) return { ok: false, error: "AUTOFILL_INJECT_FAILED" };
    if (refusesInsecureDocument(pinned)) return insecureRefusedResult;
    if (!acceptsDocument(pinned)) return { ok: false, error: "ORIGIN_MISMATCH" };
    const delivered = await deliverToDocument(loginPayload, pinned.documentId, pinned);
    if (!delivered.ok) return delivered;
  } else {
    // The popup broadcasts so a login form inside an iframe fills; only a
    // frame that passed its gate and found a target at T0 answers, and the
    // first answer wins.
    let broadcastAnswer: unknown;
    try {
      assertVaultEpoch(epoch);
      broadcastAnswer = await chrome.tabs.sendMessage(tabId, loginPayload);
    } catch (err) {
      if (!isVaultEpochCurrent(epoch)) return lockedResult;
      if (!isNoReceiverError(err) && !isNoAnswerError(err)) {
        return { ok: false, error: "AUTOFILL_FAILED" };
      }
    }
    // No frame filled. Chrome rejects a broadcast with no receiver only when
    // NO frame has a listener, so an iframe that has one ends the broadcast
    // quietly while the top document may have none (a plain http page, or an
    // orphaned tab after an extension reload). One send pinned to the top
    // frame's probed document decides, and only its no-receiver rejection
    // injects there and resends.
    if (!isFilledAnswer(broadcastAnswer)) {
      const pinned = await pinDocument();
      if (!isVaultEpochCurrent(epoch)) return lockedResult;
      if (!pinned || !acceptsDocument(pinned)) return { ok: false, error: "AUTOFILL_INJECT_FAILED" };
      const delivered = await deliverToDocument(loginPayload, pinned.documentId, pinned);
      if (!delivered.ok) return delivered;
    }
  }

  // Auto-copy TOTP to clipboard after successful LOGIN autofill
  if (totpCode && entryType === EXT_ENTRY_TYPE.LOGIN) {
    if (cachedAutoCopyTotp) {
      try {
        await copyToClipboard(totpCode, () => assertVaultEpoch(epoch));
        await scheduleClipboardClear(cachedClipboardClearSeconds);
      } catch (err) {
        // The fill already landed; a lock since then only cancels the copy.
        if (!(err instanceof VaultLockedError)) throw err;
      }
    }
  }

  return { ok: true };
}

// ── Inline match resolution (shared by LOGIN / CC / IDENTITY) ────

type InlineMatchKind = "login" | "credit_card" | "identity";

interface InlineMatchResult {
  entries: DecryptedEntry[];
  vaultLocked: boolean;
  suppressInline: boolean;
  disconnected?: boolean;
}

/**
 * Content-supplied identifiers reach an authenticated API path; bound their
 * charset/length as defense-in-depth (the id is also URL-encoded into the path).
 */
const CONTENT_ID_RE = RECORD_ID_RE;

function isValidContentId(value: unknown): value is string {
  return typeof value === "string" && CONTENT_ID_RE.test(value);
}

/**
 * The page URL an inline suggestion request is matched against, from the
 * browser-set MessageSender only — a content script cannot choose which host's
 * entries it learns. It reproduces what the detectors used to send,
 * `window.top?.location?.href ?? window.location.href`: the top document's URL
 * when the sender can read it (it is the top frame, or a subframe on the same
 * origin), else the sender's own URL.
 *
 * AUTOFILL_FROM_CONTENT binds secret release to the frame's own `sender.url`
 * instead. The two agree on the host whenever the same-origin case below fires
 * (same origin implies same host); the top-URL fallback here exists only so
 * suggestions in a same-origin iframe stay what they were.
 *
 * Null when the sender has no URL: not a content script, refused for every kind.
 */
function resolveSenderMatchUrl(sender: chrome.runtime.MessageSender): string | null {
  if (!sender.url) return null;
  if (sender.frameId === 0) return sender.url;
  const topUrl = sender.tab?.url;
  if (topUrl && sender.origin) {
    try {
      if (new URL(topUrl).origin === sender.origin) return topUrl;
    } catch {
      // An unparseable tab URL is not a same-origin top; use the sender's own.
    }
  }
  return sender.url;
}

/**
 * The URL a passkey request is authorized against: the requesting frame's own
 * document URL, from the browser-set MessageSender. Never `sender.tab.url` —
 * the WebAuthn bridge runs in every frame, so the top tab's URL would let a
 * cross-origin subframe list, sign for and register passkeys of the site that
 * embeds it, and pass a clientDataJSON claiming that site's origin.
 */
function passkeySenderUrl(sender: chrome.runtime.MessageSender): string | undefined {
  return isPasskeySubframe(sender) ? undefined : sender.url;
}

/**
 * Passkeys are served to the top frame only. A subframe's ceremony would need
 * `crossOrigin: true`, a verified `topOrigin` and the embedder's
 * publickey-credentials Permissions Policy, none of which the bridge can
 * attest; it is left to the browser's own authenticator instead.
 */
function isPasskeySubframe(sender: chrome.runtime.MessageSender): boolean {
  return sender.frameId !== 0;
}

/** The http(s) origin of `url`, or null for any other scheme or a bad URL. */
function httpOriginOf(url: string): string | null {
  try {
    const { protocol, origin } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? origin : null;
  } catch {
    return null;
  }
}

/**
 * True when either the sending frame or the tab's top document is this app.
 * Both are checked so neither an app page in a subframe nor a subframe inside
 * the app is offered credential save/update or passkey UI.
 */
async function isOwnAppSender(sender: chrome.runtime.MessageSender): Promise<boolean> {
  if (sender.url && await isOwnAppPage(sender.url)) return true;
  return !!sender.tab?.url && await isOwnAppPage(sender.tab.url);
}

/**
 * Shared gate + filter for inline suggestion requests. LOGIN keeps the host
 * match (and the `!tabHost` early-return); CC/IDENTITY filter purely by entry
 * type with no host match and MUST still return entries on hostless pages.
 * Badge update + cache population side effects stay LOGIN-only (caller's job).
 */
async function resolveInlineMatches(
  kind: InlineMatchKind,
  effectiveUrl: string,
): Promise<InlineMatchResult> {
  if (!cachedEnableInlineSuggestions) {
    return { entries: [], vaultLocked: false, suppressInline: true };
  }
  if (await isOwnAppPage(effectiveUrl)) {
    return { entries: [], vaultLocked: false, suppressInline: true };
  }
  if (!currentToken) {
    return { entries: [], vaultLocked: false, disconnected: true, suppressInline: false };
  }
  if (!encryptionKey || !currentUserId) {
    return { entries: [], vaultLocked: true, suppressInline: false };
  }
  const locked: InlineMatchResult = { entries: [], vaultLocked: true, suppressInline: false };
  const epoch = currentVaultEpoch();
  // The entries this vault state can see, or null once it has ended.
  const entriesForThisVault = async (): Promise<DecryptedEntry[] | null> => {
    try {
      const entries = await getCachedEntries();
      return isVaultEpochCurrent(epoch) ? entries : null;
    } catch (err) {
      if (err instanceof VaultLockedError) return null;
      throw err;
    }
  };

  if (kind === "login") {
    const tabHost = extractHost(effectiveUrl);
    // LOGIN-only: no host means no possible host match.
    if (!tabHost) {
      return { entries: [], vaultLocked: false, suppressInline: false };
    }
    const entries = await entriesForThisVault();
    if (!entries) return locked;
    const matches = entries.filter((e) => {
      if (e.entryType !== EXT_ENTRY_TYPE.LOGIN) return false;
      if (e.urlHost && isHostMatch(e.urlHost, tabHost)) return true;
      return (e.additionalUrlHosts ?? []).some((h) => isHostMatch(h, tabHost));
    });
    return { entries: matches, vaultLocked: false, suppressInline: false };
  }

  // CC / IDENTITY: URL-independent — no host match, no `!tabHost` early-return.
  const targetType =
    kind === "credit_card" ? EXT_ENTRY_TYPE.CREDIT_CARD : EXT_ENTRY_TYPE.IDENTITY;
  const entries = await entriesForThisVault();
  if (!entries) return locked;
  const matches = entries.filter((e) => e.entryType === targetType);
  return { entries: matches, vaultLocked: false, suppressInline: false };
}

// ── Message handler ──────────────────────────────────────────

/**
 * Whether the message came from one of this extension's own pages (popup,
 * options, offscreen). MessageSender.url is set by the browser; a content
 * script reports the page's URL, and another extension's page its own
 * extension URL. Keyed on the URL, not on `sender.tab`: the options page opens
 * in a tab.
 */
function isExtensionPageSender(sender: chrome.runtime.MessageSender): boolean {
  return typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
}

async function handleMessage(
  message: ExtensionMessage,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response: ExtensionResponse) => void,
): Promise<void> {
  // Messages that release secrets, take an arbitrary tabId or change vault /
  // token state are for extension pages only. Refused before anything else —
  // hydration, activity registration, the handler — so a content script in any
  // frame gets a failure and causes nothing.
  if (EXTENSION_PAGE_ONLY_MESSAGES.has(message.type) && !isExtensionPageSender(_sender)) {
    respondWithFailure(message, sendResponse);
    return;
  }

  // Wait for session hydration to complete before processing any message.
  // This prevents race conditions where the SW restarts and messages arrive
  // before in-memory state (token, encryptionKey) is restored. Bounded so a
  // wedged hydrate can't hang GET_STATUS and strand the popup spinner.
  await awaitHydrationBounded();

  // C6: register activity so a live conversation with the extension keeps
  // postponing the vault-lock alarm. Two sources:
  //  - any message from a trusted extension page (popup, options) — sender.url
  //    is browser-set, not attacker-controlled. KEEPALIVE_PING is excluded:
  //    the offscreen document sends it every 25s purely to keep the SW alive
  //    while the vault is unlocked, and counting it would mean the alarm
  //    could never fire.
  //  - a content-script fill/copy request the content script only sends from
  //    a trusted user gesture (userGesture: true — see form-detector-lib.ts).
  //    A page-triggerable message without that field must NOT extend it.
  //  The HTTP auth confirmation window's GET/DECIDE are excluded too: a
  //  challenge (which the page answers) must not keep the vault unlocked.
  const isExtensionPageMessage =
    message.type !== EXT_MSG.KEEPALIVE_PING &&
    message.type !== EXT_MSG.HTTP_AUTH_PROMPT_GET &&
    message.type !== EXT_MSG.HTTP_AUTH_PROMPT_DECIDE &&
    isExtensionPageSender(_sender);
  const isTrustedContentActivity =
    message.type === EXT_MSG.AUTOFILL_FROM_CONTENT && message.userGesture === true;
  if (isExtensionPageMessage || isTrustedContentActivity) {
    void registerActivity();
  }

  switch (message.type) {
    case EXT_MSG.START_CONNECT: {
      // Web app asked the extension to initiate the bridge-code + exchange
      // flow. The SW signs DPoP, calls the credentialed bridge-code endpoint,
      // exchanges the code for a token, and persists the result. No token,
      // bridge code, or DPoP key material is ever exposed to MAIN-world JS
      // (content script forwards only the request/response envelope).
      const result = await startConnect({
        setToken: (token, expiresAt, cnfJkt, issuerUrl) => applyToken(token, expiresAt, cnfJkt, issuerUrl),
      });
      if (result.ok) void refreshTenantPolicy();
      const response: ExtensionResponse = {
        type: EXT_MSG.START_CONNECT,
        ok: result.ok,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      };
      sendResponse(response);
      return;
    }

    case EXT_MSG.GET_TOKEN: {
      if (tokenExpiresAt && Date.now() >= tokenExpiresAt) {
        // Lazy expiry check (C5): a concurrent alarm-triggered refresh may
        // already be in flight — await the SAME promise so a refresh that
        // was seconds from succeeding isn't clobbered by an eager clear.
        await refreshTokenSingleFlight();
      }
      if (tokenExpiresAt && Date.now() >= tokenExpiresAt) {
        clearToken(DISCONNECT_REASON.EXPIRED);
      }
      // The issuer travels with the token: a caller outside the SW (the options
      // page's key reset) must send it there and nowhere else.
      sendResponse({ type: EXT_MSG.GET_TOKEN, token: currentToken, issuerUrl: currentIssuerUrl });
      return;
    }

    case EXT_MSG.CLEAR_TOKEN: {
      await revokeCurrentTokenOnServer();
      clearToken(DISCONNECT_REASON.MANUAL);
      sendResponse({ type: EXT_MSG.CLEAR_TOKEN, ok: true });
      return;
    }

    case EXT_MSG.RESET_DPOP_KEY: {
      // The Options page just called deleteIdbKey(); drop the SW's in-memory
      // cached keyPromise so the next loadOrGenerate() reads the (now-empty)
      // IDB and generates a fresh key. Without this the SW would sign the
      // NEXT bridge-code exchange's DPoP proof with the stale key, binding
      // the freshly issued token to a cnf_jkt the Options page can no longer
      // produce — making subsequent /key/reset calls 401 with
      // DPOP_CNF_JKT_MISMATCH.
      resetInMemoryKeyCache();
      sendResponse({ type: EXT_MSG.RESET_DPOP_KEY, ok: true });
      return;
    }

    case EXT_MSG.KEEPALIVE_PING:
      // No-op — receiving the message keeps the SW alive
      return;

    case EXT_MSG.GET_STATUS: {
      // When we clear the token lazily HERE, recordDisconnectReason() is a
      // fire-and-forget storage write; reading it back in the same turn could
      // race and return null. Track the reason locally so the response always
      // carries it for the just-expired case, independent of the storage write.
      let lazyExpiredReason: DisconnectReason | null = null;
      if (tokenExpiresAt && Date.now() >= tokenExpiresAt) {
        // Lazy expiry check (C5): share the in-flight refresh promise with
        // the alarm/other callers rather than racing an independent clear.
        await refreshTokenSingleFlight();
      }
      if (tokenExpiresAt && Date.now() >= tokenExpiresAt) {
        clearToken(DISCONNECT_REASON.EXPIRED);
        lazyExpiredReason = DISCONNECT_REASON.EXPIRED;
      }
      // Only meaningful when disconnected — explains why the popup shows the
      // Connect prompt (expired vs revoked vs manual) and lets it forewarn
      // about possible re-authentication. Prefer the locally-determined reason
      // for a lazy expiry; otherwise read the persisted reason.
      const disconnectReason =
        currentToken !== null
          ? null
          : lazyExpiredReason ?? (await readDisconnectReason());
      sendResponse({
        type: EXT_MSG.GET_STATUS,
        hasToken: currentToken !== null,
        expiresAt: tokenExpiresAt,
        vaultUnlocked: encryptionKey !== null,
        disconnectReason,
        // Tenant-policy override for auto-lock. Null when the tenant has
        // not set a value, or while the connect/restore policy fetch has not
        // completed (or failed) and no unlock has supplied it yet. UI uses
        // this to disable the local setting.
        tenantAutoLockMinutes,
        // Tenant-policy override forcing "logout" as the vault-timeout
        // action (C10). Same null-until-known semantics as above.
        requireVaultTimeoutLogout,
        // The unlocked vault's account (null while locked), so the options
        // page can tell its own HTTP auth bindings from another account's.
        userId: encryptionKey !== null ? currentUserId : null,
      });
      return;
    }

    case EXT_MSG.UNLOCK_VAULT: {
      if (!currentToken) {
        sendResponse({
          type: EXT_MSG.UNLOCK_VAULT,
          ok: false,
          error: "NO_TOKEN",
        });
        return;
      }

      // The vault/connection state this unlock started in. Nothing below is
      // committed if a lock, reconnect or token change happened meanwhile —
      // otherwise one account's key could be installed under another's token.
      const unlockEpoch = currentVaultEpoch();
      const respondLocked = () =>
        sendResponse({ type: EXT_MSG.UNLOCK_VAULT, ok: false, error: "VAULT_LOCKED" });
      try {
        const res = await swFetch(EXT_API_PATH.VAULT_UNLOCK_DATA);
        if (!res.ok) {
          const body = await readApiErrorBody(res);
          sendResponse({
            type: EXT_MSG.UNLOCK_VAULT,
            ok: false,
            error: body?.error || "UNLOCK_FAILED",
          });
          return;
        }

        const data = await res.json();
        const wrappingKey = await deriveWrappingKey(
          message.passphrase,
          hexDecode(data.accountSalt)
        );

        let secretKey: Uint8Array;
        try {
          secretKey = await unwrapSecretKey(
            {
              ciphertext: data.encryptedSecretKey,
              iv: data.secretKeyIv,
              authTag: data.secretKeyAuthTag,
            },
            wrappingKey
          );
        } catch {
          sendResponse({
            type: EXT_MSG.UNLOCK_VAULT,
            ok: false,
            error: "INVALID_PASSPHRASE",
          });
          return;
        }

        const encKey = await deriveEncryptionKey(secretKey);
        // Held locally until the passphrase is verified and the commit below.
        const secretKeyHex = Array.from(secretKey)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");

        // C2: derive the presence-verification hash from the same secretKey
        // before zeroing it. Cheap and local (HKDF + SHA-256); the actual POST
        // to the server only happens after local verification succeeds below,
        // so a wrong passphrase never reaches the network. Zeroed immediately
        // after use — only the resulting one-way hash (already the wire
        // format sent to the server) is held afterward.
        const authKeyBytes = await deriveAuthKeyBytes(secretKey);
        secretKey.fill(0);
        const authHash = await computeAuthHash(authKeyBytes);
        authKeyBytes.fill(0);

        if (data.verificationArtifact) {
          const ok = await verifyKey(encKey, data.verificationArtifact);
          if (!ok) {
            sendResponse({
              type: EXT_MSG.UNLOCK_VAULT,
              ok: false,
              error: "INVALID_PASSPHRASE",
            });
            return;
          }
        }

        if (!isVaultEpochCurrent(unlockEpoch)) {
          respondLocked();
          return;
        }
        // Authoritative unlock state — a slow startup hydration must not
        // overwrite it (or relock by racing in its own null write).
        hydrationSuperseded = true;
        currentVaultSecretKeyHex = secretKeyHex;
        encryptionKey = encKey;
        const commitSeq = ++unlockCommitSeq;
        // After this commit, an epoch change means the state above belongs to a
        // vault that has moved on. Every bump today also clears the vault; this
        // makes that structural instead of relying on it — but only while no
        // later unlock has committed over it.
        const abandonCommittedUnlock = () => {
          if (unlockCommitSeq === commitSeq && encryptionKey !== null) clearVault();
          respondLocked();
        };
        currentUserId = data.userId || null;
        personalKeyVersion = typeof data.keyVersion === "number" ? data.keyVersion : 1;
        // Store tenant policy auto-lock override from server
        tenantAutoLockMinutes = typeof data.vaultAutoLockMinutes === "number"
          ? data.vaultAutoLockMinutes
          : null;
        // Store tenant policy vault-timeout-logout override from server (C10)
        requireVaultTimeoutLogout = typeof data.requireVaultTimeoutLogout === "boolean"
          ? data.requireVaultTimeoutLogout
          : null;

        // Local unlock is now authoritative (GCM/artifact check passed).
        // Record presence server-side — fire-and-forget, never blocks or
        // fails the local unlock (S1).
        void recordUnlockPresence(authHash, unlockEpoch);

        // Unwrap ECDH private key for team key derivation (if available)
        if (data.encryptedEcdhPrivateKey && data.ecdhPrivateKeyIv && data.ecdhPrivateKeyAuthTag) {
          try {
            const secretKeyForEcdh = hexDecode(secretKeyHex);
            const ecdhWrappingKey = await deriveEcdhWrappingKey(secretKeyForEcdh);
            secretKeyForEcdh.fill(0);
            const ecdhEnc = {
              ciphertext: data.encryptedEcdhPrivateKey,
              iv: data.ecdhPrivateKeyIv,
              authTag: data.ecdhPrivateKeyAuthTag,
            };
            const unwrapped = await unwrapEcdhPrivateKey(ecdhEnc, ecdhWrappingKey);
            if (!isVaultEpochCurrent(unlockEpoch)) {
              unwrapped.fill(0);
              abandonCommittedUnlock();
              return;
            }
            ecdhPrivateKeyBytes = unwrapped;
            ecdhEncryptedData = ecdhEnc;
          } catch {
            // A lock meanwhile: the state is no longer this unlock's to clear.
            if (!isVaultEpochCurrent(unlockEpoch)) {
              abandonCommittedUnlock();
              return;
            }
            // ECDH key not available — team features silently unavailable
            ecdhPrivateKeyBytes = null;
            ecdhEncryptedData = null;
          }
        }

        persistState();
        const effectiveLock = await getEffectiveAutoLockMinutes();
        // Locked while reading the policy: no lock alarm or keepalive for a
        // vault that is no longer unlocked, and no "ok".
        if (!isVaultEpochCurrent(unlockEpoch)) {
          abandonCommittedUnlock();
          return;
        }
        if (effectiveLock > 0) {
          chrome.alarms.create(ALARM_VAULT_LOCK, {
            delayInMinutes: effectiveLock,
          });
        }
        void startKeepalive(() => isVaultEpochCurrent(unlockEpoch));

        sendResponse({ type: EXT_MSG.UNLOCK_VAULT, ok: true });
        invalidateContextMenu();
        void updateBadge();
      } catch (err) {
        sendResponse({
          type: EXT_MSG.UNLOCK_VAULT,
          ok: false,
          error: normalizeErrorCode(err, "UNLOCK_FAILED"),
        });
      }
      return;
    }

    case EXT_MSG.LOCK_VAULT: {
      clearVault();
      sendResponse({ type: EXT_MSG.LOCK_VAULT, ok: true });
      return;
    }

    case EXT_MSG.FETCH_PASSWORDS: {
      if (!encryptionKey || !currentUserId) {
        sendResponse({
          type: EXT_MSG.FETCH_PASSWORDS,
          entries: null,
          error: "VAULT_LOCKED",
        });
        return;
      }

      try {
        // VaultLockedError → "VAULT_LOCKED" through normalizeErrorCode below.
        const entries = await fetchFreshEntries(currentVaultEpoch());

        // Update cache so inline suggestions stay in sync with popup.
        setCachedEntries(entries);
        sendResponse({ type: EXT_MSG.FETCH_PASSWORDS, entries });
        // Update badge count now that cache is populated
        void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
          if (tab?.id) void updateBadgeForTab(tab.id, tab.url);
        }).catch(() => {});
      } catch (err) {
        sendResponse({
          type: EXT_MSG.FETCH_PASSWORDS,
          entries: null,
          error: normalizeErrorCode(err, "FETCH_FAILED"),
        });
      }
      return;
    }

    case EXT_MSG.COPY_PASSWORD: {
      if (!encryptionKey || !currentUserId) {
        sendResponse({
          type: EXT_MSG.COPY_PASSWORD,
          password: null,
          error: "VAULT_LOCKED",
        });
        return;
      }
      const copyKey = encryptionKey;
      const copyUserId = currentUserId;
      const copyEpoch = currentVaultEpoch();

      try {
        let password: string | null = null;

        if (message.teamId) {
          // Team entry
          const result = await fetchAndDecryptTeamBlob(message.teamId, message.entryId);
          if (!result) {
            sendResponse({ type: EXT_MSG.COPY_PASSWORD, password: null, error: "FETCH_FAILED" });
            return;
          }
          password = (result.blob.password as string) ?? null;
        } else {
          // Personal entry
          const res = await swFetch(extApiPath.passwordById(message.entryId));
          if (!res.ok) {
            const body = await readApiErrorBody(res);
            sendResponse({
              type: EXT_MSG.COPY_PASSWORD,
              password: null,
              error: body?.error || "FETCH_FAILED",
            });
            return;
          }

          const data = (await res.json()) as {
            encryptedBlob: { ciphertext: string; iv: string; authTag: string };
            aadVersion?: number;
            id: string;
          };

          const aad =
            (data.aadVersion ?? 0) >= 1
              ? buildPersonalEntryAAD(copyUserId, data.id, VAULT_TYPE.BLOB)
              : undefined;
          const plaintext = await decryptData(
            data.encryptedBlob,
            copyKey,
            aad
          );
          try {
            const blob = JSON.parse(plaintext) as { password?: string | null };
            password = blob.password ?? null;
          } catch {
            password = null;
          }
        }

        if (!password) {
          sendResponse({
            type: EXT_MSG.COPY_PASSWORD,
            password: null,
            error: "NO_PASSWORD",
          });
          return;
        }

        assertVaultEpoch(copyEpoch);
        sendResponse({ type: EXT_MSG.COPY_PASSWORD, password });
      } catch (err) {
        sendResponse({
          type: EXT_MSG.COPY_PASSWORD,
          password: null,
          error: normalizeErrorCode(err, "FETCH_FAILED"),
        });
      }
      return;
    }

    case EXT_MSG.COPY_TOTP: {
      if (!encryptionKey || !currentUserId) {
        sendResponse({
          type: EXT_MSG.COPY_TOTP,
          code: null,
          error: "VAULT_LOCKED",
        });
        return;
      }
      const copyKey = encryptionKey;
      const copyUserId = currentUserId;
      const copyEpoch = currentVaultEpoch();

      try {
        let totp: { secret: string; algorithm?: string; digits?: number; period?: number } | null = null;

        if (message.teamId) {
          // Team entry
          const result = await fetchAndDecryptTeamBlob(message.teamId, message.entryId);
          if (!result) {
            sendResponse({ type: EXT_MSG.COPY_TOTP, code: null, error: "FETCH_FAILED" });
            return;
          }
          const blobTotp = result.blob.totp as { secret: string; algorithm?: string; digits?: number; period?: number } | undefined;
          totp = blobTotp ?? null;
        } else {
          // Personal entry
          const res = await swFetch(extApiPath.passwordById(message.entryId));
          if (!res.ok) {
            const body = await readApiErrorBody(res);
            sendResponse({
              type: EXT_MSG.COPY_TOTP,
              code: null,
              error: body?.error || "FETCH_FAILED",
            });
            return;
          }

          const data = (await res.json()) as {
            encryptedBlob: { ciphertext: string; iv: string; authTag: string };
            aadVersion?: number;
            id: string;
          };

          const aad =
            (data.aadVersion ?? 0) >= 1
              ? buildPersonalEntryAAD(copyUserId, data.id, VAULT_TYPE.BLOB)
              : undefined;
          const plaintext = await decryptData(
            data.encryptedBlob,
            copyKey,
            aad,
          );
          try {
            const blob = JSON.parse(plaintext) as {
              totp?: { secret: string; algorithm?: string; digits?: number; period?: number };
            };
            totp = blob.totp ?? null;
          } catch {
            totp = null;
          }
        }

        if (!totp?.secret) {
          sendResponse({
            type: EXT_MSG.COPY_TOTP,
            code: null,
            error: "NO_TOTP",
          });
          return;
        }

        let code: string;
        try {
          code = generateTOTPCode(totp);
        } catch {
          sendResponse({
            type: EXT_MSG.COPY_TOTP,
            code: null,
            error: "INVALID_TOTP",
          });
          return;
        }
        assertVaultEpoch(copyEpoch);
        sendResponse({ type: EXT_MSG.COPY_TOTP, code });
      } catch (err) {
        sendResponse({
          type: EXT_MSG.COPY_TOTP,
          code: null,
          error: err instanceof VaultLockedError ? "VAULT_LOCKED" : "FETCH_FAILED",
        });
      }
      return;
    }

    // One handler for all three: the payloads are identical and
    // performAutofillForEntry already dispatches on the entry's own type, so
    // the only thing that differed between these cases was the echoed
    // response `type`. Same shape as the sibling GET_*_MATCHES_FOR_URL trio
    // behind resolveInlineMatches.
    case EXT_MSG.AUTOFILL:
    case EXT_MSG.AUTOFILL_CREDIT_CARD:
    case EXT_MSG.AUTOFILL_IDENTITY: {
      const responseType = message.type;
      // The popup names the exact origin it showed the user; the fill goes only
      // to a top document on that origin. Refuse anything that is not an
      // http(s) origin before any fetch or decrypt.
      const expectedOrigin = parseHttpOrigin(message.expectedOrigin);
      if (!expectedOrigin) {
        sendResponse({ type: responseType, ok: false, error: "ORIGIN_MISMATCH" });
        return;
      }
      try {
        const result = await performAutofillForEntry(
          message.entryId,
          message.tabId,
          { kind: AUTOFILL_REQUEST_KIND.POPUP, expectedOrigin },
          undefined,
          message.teamId,
        );
        sendResponse({
          type: responseType,
          ok: result.ok,
          error: result.error,
        });
      } catch (err) {
        sendResponse({
          type: responseType,
          ok: false,
          error: normalizeErrorCode(err, "AUTOFILL_FAILED"),
        });
      }
      return;
    }

    case EXT_MSG.GET_MATCHES_FOR_URL: {
      const effectiveUrl = resolveSenderMatchUrl(_sender);
      if (!effectiveUrl) {
        sendResponse({
          type: EXT_MSG.GET_MATCHES_FOR_URL,
          entries: [],
          vaultLocked: false,
          suppressInline: false,
        });
        return;
      }
      try {
        const result = await resolveInlineMatches("login", effectiveUrl);
        sendResponse({ type: EXT_MSG.GET_MATCHES_FOR_URL, ...result });
        // LOGIN-only side effect (success path only): badge counts host-matched
        // logins. Mirror the original exactly — fired only after a successful
        // host-matched filter (gates passed AND a non-null host), never on the
        // suppressed / disconnected / locked / hostless branches.
        if (
          !result.disconnected &&
          !result.suppressInline &&
          !result.vaultLocked &&
          extractHost(effectiveUrl) &&
          _sender.tab?.id
        ) {
          void updateBadgeForTab(_sender.tab.id, effectiveUrl);
        }
      } catch {
        sendResponse({
          type: EXT_MSG.GET_MATCHES_FOR_URL,
          entries: [],
          vaultLocked: false,
          suppressInline: false,
        });
      }
      return;
    }

    case EXT_MSG.GET_CC_MATCHES_FOR_URL: {
      const effectiveUrl = resolveSenderMatchUrl(_sender);
      if (!effectiveUrl) {
        sendResponse({
          type: EXT_MSG.GET_CC_MATCHES_FOR_URL,
          entries: [],
          vaultLocked: false,
          suppressInline: false,
        });
        return;
      }
      try {
        const result = await resolveInlineMatches("credit_card", effectiveUrl);
        sendResponse({ type: EXT_MSG.GET_CC_MATCHES_FOR_URL, ...result });
      } catch {
        sendResponse({
          type: EXT_MSG.GET_CC_MATCHES_FOR_URL,
          entries: [],
          vaultLocked: false,
          suppressInline: false,
        });
      }
      return;
    }

    case EXT_MSG.GET_IDENTITY_MATCHES_FOR_URL: {
      const effectiveUrl = resolveSenderMatchUrl(_sender);
      if (!effectiveUrl) {
        sendResponse({
          type: EXT_MSG.GET_IDENTITY_MATCHES_FOR_URL,
          entries: [],
          vaultLocked: false,
          suppressInline: false,
        });
        return;
      }
      try {
        const result = await resolveInlineMatches("identity", effectiveUrl);
        sendResponse({ type: EXT_MSG.GET_IDENTITY_MATCHES_FOR_URL, ...result });
      } catch {
        sendResponse({
          type: EXT_MSG.GET_IDENTITY_MATCHES_FOR_URL,
          entries: [],
          vaultLocked: false,
          suppressInline: false,
        });
      }
      return;
    }

    case EXT_MSG.AUTOFILL_FROM_CONTENT: {
      if (!encryptionKey || !currentUserId) {
        sendResponse({
          type: EXT_MSG.AUTOFILL_FROM_CONTENT,
          ok: false,
          error: "VAULT_LOCKED",
        });
        return;
      }

      // C9: bound content-supplied identifiers before they reach the authed
      // fetch path. teamId is optional — reject only when present-and-invalid.
      if (
        !isValidContentId(message.entryId) ||
        (message.teamId !== undefined && !isValidContentId(message.teamId))
      ) {
        sendResponse({
          type: EXT_MSG.AUTOFILL_FROM_CONTENT,
          ok: false,
          error: "INVALID_ID",
        });
        return;
      }

      try {
        const tabId = _sender.tab?.id;
        if (!tabId) {
          sendResponse({
            type: EXT_MSG.AUTOFILL_FROM_CONTENT,
            ok: false,
            error: "NO_TAB",
          });
          return;
        }
        // Re-bind LOGIN password release to the SENDER FRAME's host — the
        // entryId came from an untrusted content script (host filtering in the
        // content dropdown is not a security boundary). Use `_sender.url` (the
        // browser-set document URL of the frame identified by `_sender.frameId`)
        // rather than `_sender.tab.url` (the top-level tab URL): content scripts
        // run in all frames, so a cross-origin subframe's fill must be checked
        // against that subframe's own origin, and a legitimate login form inside
        // a cross-origin iframe (embedded SSO/payment widgets) must match on its
        // frame host, not the top page's. Fail closed if the frame origin is
        // unknown: a content-driven fill with no resolvable origin must not
        // release a password.
        const senderUrl = _sender.url;
        const senderHost = senderUrl ? extractHost(senderUrl) : null;
        // Every delivery goes to the sender's own document (the one whose
        // _sender.url was just checked), never to whatever its frame holds by
        // the time the entry is decrypted. No documentId, no fill.
        const documentId = _sender.documentId;
        if (!senderUrl || !senderHost || !documentId) {
          sendResponse({
            type: EXT_MSG.AUTOFILL_FROM_CONTENT,
            ok: false,
            error: "ORIGIN_MISMATCH",
          });
          return;
        }
        const result = await performAutofillForEntry(
          message.entryId,
          tabId,
          { kind: AUTOFILL_REQUEST_KIND.CONTENT, documentId, senderUrl, senderHost },
          message.targetHint,
          message.teamId,
        );
        sendResponse({
          type: EXT_MSG.AUTOFILL_FROM_CONTENT,
          ok: result.ok,
          error: result.error,
        });
      } catch (err) {
        sendResponse({
          type: EXT_MSG.AUTOFILL_FROM_CONTENT,
          ok: false,
          error: normalizeErrorCode(err, "AUTOFILL_FAILED"),
        });
      }
      return;
    }

    case EXT_MSG.LOGIN_DETECTED: {
      try {
        // The submitting frame's URL from the browser-set sender — never
        // message.url, and never the top tab's URL for a cross-origin
        // subframe, which would let that frame match and save under the
        // embedding site's host.
        const senderUrl = resolveSenderMatchUrl(_sender);
        if (!senderUrl) {
          sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" });
          return;
        }
        // Never offer to save credentials entered on our own app
        if (await isOwnAppSender(_sender)) {
          sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" });
          return;
        }
        const result = await handleLoginDetected(
          senderUrl,
          message.username,
          message.password,
        );

        // Check prompt preferences at detection time
        if (result.action !== "none") {
          if (result.action === "save" && !cachedShowSavePrompt) {
            sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" });
            return;
          }
          if (result.action === "update" && !cachedShowUpdatePrompt) {
            sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" });
            return;
          }
        }

        // Store pending save for this tab. After form submit the page
        // typically navigates, so the sendResponse callback on the content
        // script side may never fire. The tabs.onUpdated handler will push
        // the save banner to the new page.
        const senderTabId = _sender.tab?.id;
        if (senderTabId && result.action !== "none") {
          let host: string;
          try {
            host = new URL(senderUrl).hostname;
          } catch {
            host = senderUrl;
          }
          // Bind the pending credential to the submitting frame's origin so no
          // other origin's document can later pull or receive it.
          const frameOrigin = _sender.url ? httpOriginOf(_sender.url) : null;
          if (!frameOrigin) {
            sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" });
            return;
          }
          // Evict oldest entry if at capacity
          if (pendingSavePrompts.size >= MAX_PENDING_SAVES && !pendingSavePrompts.has(senderTabId)) {
            const oldestKey = pendingSavePrompts.keys().next().value;
            if (oldestKey !== undefined) pendingSavePrompts.delete(oldestKey);
          }
          pendingSavePrompts.set(senderTabId, {
            host,
            frameOrigin,
            username: message.username,
            password: message.password,
            action: result.action,
            existingEntryId: result.existingEntryId,
            existingTitle: result.existingTitle,
            timestamp: Date.now(),
          });
        }

        sendResponse({
          type: EXT_MSG.LOGIN_DETECTED,
          action: result.action,
          existingEntryId: result.existingEntryId,
          existingTitle: result.existingTitle,
        });
      } catch {
        sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" });
      }
      return;
    }

    case EXT_MSG.SAVE_LOGIN: {
      // Clear pending save — user acted on the banner (page didn't navigate)
      if (_sender.tab?.id) pendingSavePrompts.delete(_sender.tab.id);
      try {
        // The saving frame's URL, as for LOGIN_DETECTED — don't trust message.url
        const senderUrl = resolveSenderMatchUrl(_sender);
        if (!senderUrl) {
          sendResponse({ type: EXT_MSG.SAVE_LOGIN, ok: false, error: "NO_TAB" });
          return;
        }
        // Defense-in-depth: refuse to save credentials from our own app
        if (await isOwnAppSender(_sender)) {
          sendResponse({ type: EXT_MSG.SAVE_LOGIN, ok: false, error: "OWN_APP" });
          return;
        }
        // Derive title from trusted sender URL instead of message.title
        // to prevent content-script spoofing.
        const title = (() => {
          try { return new URL(senderUrl).hostname; } catch { return senderUrl; }
        })();
        const result = await handleSaveLogin(
          senderUrl,
          title,
          message.username,
          message.password,
        );
        sendResponse({ type: EXT_MSG.SAVE_LOGIN, ok: result.ok, error: result.error });
      } catch {
        sendResponse({ type: EXT_MSG.SAVE_LOGIN, ok: false, error: "SAVE_FAILED" });
      }
      return;
    }

    case EXT_MSG.UPDATE_LOGIN: {
      if (_sender.tab?.id) pendingSavePrompts.delete(_sender.tab.id);
      try {
        const senderUrl = resolveSenderMatchUrl(_sender);
        if (!senderUrl) {
          sendResponse({ type: EXT_MSG.UPDATE_LOGIN, ok: false, error: "NO_TAB" });
          return;
        }
        // Defense-in-depth: refuse to update credentials from our own app
        if (await isOwnAppSender(_sender)) {
          sendResponse({ type: EXT_MSG.UPDATE_LOGIN, ok: false, error: "OWN_APP" });
          return;
        }
        // The entry must belong to the updating frame's host: a frame may only
        // overwrite a credential it could have been offered.
        const result = await handleUpdateLogin(
          senderUrl,
          message.entryId,
          message.password,
        );
        sendResponse({ type: EXT_MSG.UPDATE_LOGIN, ok: result.ok, error: result.error });
      } catch {
        sendResponse({ type: EXT_MSG.UPDATE_LOGIN, ok: false, error: "UPDATE_FAILED" });
      }
      return;
    }

    case EXT_MSG.DISMISS_SAVE_PROMPT: {
      if (_sender.tab?.id) pendingSavePrompts.delete(_sender.tab.id);
      sendResponse({ type: EXT_MSG.DISMISS_SAVE_PROMPT, ok: true });
      return;
    }

    case EXT_MSG.PASSKEY_GET_MATCHES: {
      // UX suppression only — isSenderAuthorizedForRpId in passkey-provider.ts
      // remains the security boundary for passkey operations. It is fed the
      // requesting frame's own URL (see passkeySenderUrl).
      const senderUrl = passkeySenderUrl(_sender);
      if (isPasskeySubframe(_sender) || await isOwnAppSender(_sender)) {
        sendResponse({ type: EXT_MSG.PASSKEY_GET_MATCHES, entries: [], vaultLocked: false, suppressed: true } as ExtensionResponse);
        return;
      }
      const result = await handlePasskeyGetMatches(message.rpId, senderUrl);
      sendResponse({ type: EXT_MSG.PASSKEY_GET_MATCHES, ...result } as ExtensionResponse);
      return;
    }

    case EXT_MSG.PASSKEY_CHECK_DUPLICATE: {
      const senderUrl = passkeySenderUrl(_sender);
      if (isPasskeySubframe(_sender) || await isOwnAppSender(_sender)) {
        sendResponse({ type: EXT_MSG.PASSKEY_CHECK_DUPLICATE, entries: [], suppressed: true } as ExtensionResponse);
        return;
      }
      const result = await handlePasskeyCheckDuplicate(message.rpId, message.userName, senderUrl);
      sendResponse({ type: EXT_MSG.PASSKEY_CHECK_DUPLICATE, ...result } as ExtensionResponse);
      return;
    }

    case EXT_MSG.PASSKEY_SIGN_ASSERTION: {
      try {
        const result = await handlePasskeySignAssertion(
          message.entryId,
          message.clientDataJSON,
          message.teamId,
          passkeySenderUrl(_sender),
        );
        sendResponse({ type: EXT_MSG.PASSKEY_SIGN_ASSERTION, ...result } as ExtensionResponse);
      } catch {
        sendResponse({ type: EXT_MSG.PASSKEY_SIGN_ASSERTION, ok: false, error: "SIGN_FAILED" } as ExtensionResponse);
      }
      return;
    }

    case EXT_MSG.PASSKEY_CREATE_CREDENTIAL: {
      const senderUrl = passkeySenderUrl(_sender);
      if (isPasskeySubframe(_sender) || await isOwnAppSender(_sender)) {
        sendResponse({ type: EXT_MSG.PASSKEY_CREATE_CREDENTIAL, ok: false, suppressed: true } as ExtensionResponse);
        return;
      }
      try {
        const result = await handlePasskeyCreateCredential({
          rpId: message.rpId,
          rpName: message.rpName,
          userId: message.userId,
          userName: message.userName,
          userDisplayName: message.userDisplayName,
          excludeCredentialIds: message.excludeCredentialIds,
          clientDataJSON: message.clientDataJSON,
          replaceEntryId: message.replaceEntryId,
          senderUrl,
        });
        sendResponse({ type: EXT_MSG.PASSKEY_CREATE_CREDENTIAL, ...result } as ExtensionResponse);
      } catch {
        sendResponse({ type: EXT_MSG.PASSKEY_CREATE_CREDENTIAL, ok: false, error: "CREATE_FAILED" } as ExtensionResponse);
      }
      return;
    }

    case EXT_MSG.HTTP_AUTH_REGISTER: {
      let result: Awaited<ReturnType<typeof registerHttpAuthBinding>>;
      try {
        result = await registerHttpAuthBinding(message);
      } finally {
        // The popup's intent is done with on every outcome.
        await clearPendingIntent(message.nonce);
      }
      sendResponse(
        result.ok
          ? { type: EXT_MSG.HTTP_AUTH_REGISTER, ok: true }
          : { type: EXT_MSG.HTTP_AUTH_REGISTER, ok: false, error: result.error },
      );
      return;
    }

    case EXT_MSG.HTTP_AUTH_REMOVE: {
      const result = await removeHttpAuthBinding(message.origin);
      sendResponse(
        result.ok
          ? { type: EXT_MSG.HTTP_AUTH_REMOVE, ok: true }
          : { type: EXT_MSG.HTTP_AUTH_REMOVE, ok: false, error: result.error },
      );
      return;
    }

    case EXT_MSG.HTTP_AUTH_PROMPT_GET: {
      sendResponse({ type: EXT_MSG.HTTP_AUTH_PROMPT_GET, prompt: getPromptView(message.promptId) });
      return;
    }

    case EXT_MSG.HTTP_AUTH_PROMPT_DECIDE: {
      sendResponse({
        type: EXT_MSG.HTTP_AUTH_PROMPT_DECIDE,
        ok: decidePrompt(message.promptId, message.decision),
      });
      return;
    }

    case EXT_MSG.CHECK_PENDING_SAVE: {
      const tabId = _sender.tab?.id;
      if (!tabId) {
        sendResponse({ type: EXT_MSG.CHECK_PENDING_SAVE, action: "none" });
        return;
      }
      const pending = pendingSavePrompts.get(tabId);
      if (pending && Date.now() - pending.timestamp < PENDING_SAVE_TTL_MS) {
        // Security: release the pending credential only to the SAME FRAME ORIGIN
        // that submitted the login. Gating on the top-tab host alone would let a
        // cross-origin subframe pull a sibling frame's freshly-typed password.
        // A stale pending is NOT deleted on a frame-origin mismatch — a sibling
        // frame's poll must not consume the legit frame's pending credential.
        if (!_sender.url || httpOriginOf(_sender.url) !== pending.frameOrigin) {
          sendResponse({ type: EXT_MSG.CHECK_PENDING_SAVE, action: "none" });
          return;
        }
        pendingSavePrompts.delete(tabId);
        sendResponse({
          type: EXT_MSG.CHECK_PENDING_SAVE,
          action: pending.action,
          host: pending.host,
          username: pending.username,
          password: pending.password,
          existingEntryId: pending.existingEntryId,
          existingTitle: pending.existingTitle,
        });
      } else {
        if (pending) pendingSavePrompts.delete(tabId);
        sendResponse({ type: EXT_MSG.CHECK_PENDING_SAVE, action: "none" });
      }
      return;
    }
  }
}

/**
 * The failure response for `message`'s type. It has no side effect and never
 * releases a secret: used when a handler throws, and when a message is refused
 * for its sender. Each branch returns the correct response shape for the
 * message type.
 */
function respondWithFailure(
  message: ExtensionMessage,
  sendResponse: (response: ExtensionResponse) => void,
): void {
  try {
    switch (message.type) {
      case EXT_MSG.START_CONNECT:
        sendResponse({ type: EXT_MSG.START_CONNECT, ok: false, errorCode: "GENERIC_FAILURE" } as ExtensionResponse);
        break;
      case EXT_MSG.GET_STATUS:
        sendResponse({ type: EXT_MSG.GET_STATUS, hasToken: false, expiresAt: null, vaultUnlocked: false } as ExtensionResponse);
        break;
      case EXT_MSG.GET_TOKEN:
        sendResponse({ type: EXT_MSG.GET_TOKEN, token: null, issuerUrl: null } as ExtensionResponse);
        break;
      case EXT_MSG.GET_MATCHES_FOR_URL:
        sendResponse({ type: EXT_MSG.GET_MATCHES_FOR_URL, entries: [], vaultLocked: !!currentToken && !encryptionKey, disconnected: !currentToken, suppressInline: false } as ExtensionResponse);
        break;
      case EXT_MSG.GET_CC_MATCHES_FOR_URL:
        sendResponse({ type: EXT_MSG.GET_CC_MATCHES_FOR_URL, entries: [], vaultLocked: !!currentToken && !encryptionKey, disconnected: !currentToken, suppressInline: false } as ExtensionResponse);
        break;
      case EXT_MSG.GET_IDENTITY_MATCHES_FOR_URL:
        sendResponse({ type: EXT_MSG.GET_IDENTITY_MATCHES_FOR_URL, entries: [], vaultLocked: !!currentToken && !encryptionKey, disconnected: !currentToken, suppressInline: false } as ExtensionResponse);
        break;
      case EXT_MSG.FETCH_PASSWORDS:
        sendResponse({ type: EXT_MSG.FETCH_PASSWORDS, entries: null, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.COPY_PASSWORD:
        sendResponse({ type: EXT_MSG.COPY_PASSWORD, password: null, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.COPY_TOTP:
        sendResponse({ type: EXT_MSG.COPY_TOTP, code: null, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.LOGIN_DETECTED:
        sendResponse({ type: EXT_MSG.LOGIN_DETECTED, action: "none" } as ExtensionResponse);
        break;
      case EXT_MSG.SAVE_LOGIN:
        sendResponse({ type: EXT_MSG.SAVE_LOGIN, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.UPDATE_LOGIN:
        sendResponse({ type: EXT_MSG.UPDATE_LOGIN, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.CHECK_PENDING_SAVE:
        sendResponse({ type: EXT_MSG.CHECK_PENDING_SAVE, action: "none" } as ExtensionResponse);
        break;
      case EXT_MSG.AUTOFILL_CREDIT_CARD:
        sendResponse({ type: EXT_MSG.AUTOFILL_CREDIT_CARD, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.AUTOFILL_IDENTITY:
        sendResponse({ type: EXT_MSG.AUTOFILL_IDENTITY, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.PASSKEY_GET_MATCHES:
        sendResponse({ type: EXT_MSG.PASSKEY_GET_MATCHES, entries: [], vaultLocked: true } as ExtensionResponse);
        break;
      case EXT_MSG.PASSKEY_CHECK_DUPLICATE:
        sendResponse({ type: EXT_MSG.PASSKEY_CHECK_DUPLICATE, entries: [], vaultLocked: true } as ExtensionResponse);
        break;
      case EXT_MSG.PASSKEY_SIGN_ASSERTION:
        sendResponse({ type: EXT_MSG.PASSKEY_SIGN_ASSERTION, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.PASSKEY_CREATE_CREDENTIAL:
        sendResponse({ type: EXT_MSG.PASSKEY_CREATE_CREDENTIAL, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.HTTP_AUTH_PROMPT_GET:
        sendResponse({ type: EXT_MSG.HTTP_AUTH_PROMPT_GET, prompt: null, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      case EXT_MSG.HTTP_AUTH_PROMPT_DECIDE:
        sendResponse({ type: EXT_MSG.HTTP_AUTH_PROMPT_DECIDE, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
        break;
      default:
        sendResponse({ type: message.type, ok: false, error: "INTERNAL_ERROR" } as ExtensionResponse);
    }
  } catch {
    // sendResponse may already have been called or the port may be closed
  }
}

chrome.runtime.onMessage.addListener(
  (
    message: ExtensionMessage,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: ExtensionResponse) => void,
  ) => {
    handleMessage(message, _sender, sendResponse).catch(() => {
      // Failsafe: ensure sendResponse is called even on unexpected errors
      // to prevent the caller (popup/content script) from hanging.
      respondWithFailure(message, sendResponse);
    });
    return true;
  },
);

