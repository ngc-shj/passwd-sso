import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ALARM_VAULT_LOCK,
  ALARM_TOKEN_REFRESH,
  ALARM_TOKEN_TTL,
  CMD_LOCK_VAULT,
  CMD_TRIGGER_AUTOFILL,
  CONTENT_ALLOWED_MESSAGES,
  EXT_ENTRY_TYPE,
  EXT_MSG,
  EXTENSION_PAGE_ONLY_MESSAGES,
  DISCONNECT_REASON_KEY,
} from "../lib/constants";
import { DISCONNECT_REASON } from "../lib/disconnect-reason";
import { humanizeError } from "../lib/error-messages";
import { BUNDLE_RESEND_ATTEMPTS } from "../background/content-bundle";
import { FILL_LISTENERS_FILE } from "../background/fill-listeners-file";
import { DEBOUNCE_MS } from "../background/context-menu";
import { EXT_API_PATH, extApiPath } from "../lib/api-paths";
import { createKeyedDecryptMock } from "./helpers/keyed-decrypt-mock";
import {
  deferred,
  holdBundleInjection,
  holdDecrypt,
  holdFetch,
  holdNextCall,
  holdProbe,
  holdSettingsRead,
} from "./helpers/deferred";
import {
  createExecuteScriptMock,
  documentIdFor,
  probeOrigin,
} from "./helpers/execute-script-mock";
import type { SessionState } from "../lib/session-storage";

const PASSWORD_BY_ID_PREFIX = extApiPath.passwordById("");

// Static 43-char base64url JKT used across all DPoP-related tests
const STATIC_TEST_JKT = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

const sessionStorageMocks = vi.hoisted(() => ({
  persistSession: vi.fn().mockResolvedValue(undefined),
  loadSession: vi.fn().mockResolvedValue(null),
  clearSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../lib/session-storage", () => sessionStorageMocks);

const dpopKeyMocks = vi.hoisted(() => ({
  getDpopThumbprint: vi.fn().mockResolvedValue("abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"),
  signDpopProof: vi.fn().mockResolvedValue("fake.dpop.proof"),
  getOrGenerateDpopKeyPair: vi.fn().mockResolvedValue({
    publicJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
    sign: vi.fn().mockResolvedValue(new ArrayBuffer(64)),
  }),
  resetInMemoryKeyCache: vi.fn(),
}));

vi.mock("../lib/dpop-key", () => dpopKeyMocks);

const cryptoMocks = vi.hoisted(() => ({
  deriveWrappingKey: vi.fn().mockResolvedValue("wrap-key"),
  unwrapSecretKey: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
  deriveEncryptionKey: vi.fn().mockResolvedValue("enc-key"),
  deriveAuthKeyBytes: vi.fn().mockResolvedValue(new Uint8Array([4, 5, 6])),
  computeAuthHash: vi.fn().mockResolvedValue("fake-auth-hash"),
  verifyKey: vi.fn().mockResolvedValue(true),
  decryptData: vi.fn().mockResolvedValue(
    JSON.stringify({ title: "Example", username: "alice", urlHost: "example.com" })
  ),
  // Only login-save.ts / passkey-provider.ts call this (SAVE_LOGIN,
  // UPDATE_LOGIN, passkey registration) — the return shape just needs to
  // look like an EncryptedData blob.
  encryptData: vi.fn().mockResolvedValue({ ciphertext: "enc", iv: "iv", authTag: "tag" }),
  buildPersonalEntryAAD: vi.fn().mockReturnValue(new Uint8Array([1, 2])),
  hexDecode: vi.fn().mockReturnValue(new Uint8Array([0, 1])),
  VAULT_TYPE: { BLOB: "blob", OVERVIEW: "overview" },
}));

vi.mock("../lib/crypto", () => cryptoMocks);

type MessageHandler = (
  message: unknown,
  sender: unknown,
  sendResponse: (resp: unknown) => void
) => boolean | void;

let messageHandlers: MessageHandler[] = [];
let alarmHandlers: Array<(alarm: { name: string }) => void> = [];
let chromeMock: ReturnType<typeof installChromeMock> | null = null;
let storageChangeHandlers: Array<
  (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
> = [];
let commandHandlers: Array<(command: string) => void | Promise<void>> = [];
let tabActivatedHandlers: Array<(activeInfo: { tabId: number; windowId: number }) => void> = [];
let tabUpdatedHandlers: Array<(tabId: number, changeInfo: { status?: string }, tab: { id?: number; url?: string }) => void> = [];
let contextMenuClickHandlers: Array<
  (info: Record<string, unknown>, tab: Record<string, unknown> | undefined) => void
> = [];

// decryptData is keyed on its input ciphertext rather than call order: UNLOCK_VAULT
// fires an unawaited context-menu rebuild (invalidateContextMenu -> debounced
// doUpdateMenu -> getCachedEntries -> decryptOverviews) that also calls decryptData
// for the overview ciphertext. With a positional mockResolvedValueOnce queue, that
// extra call can steal the slot a test set up for its own blob/overview decrypt,
// depending on real-clock timing (the menu rebuild is a real 200ms setTimeout) —
// an order/timing-dependent failure, not a wrong-but-valid substitution. Keying on
// the ciphertext removes the race entirely: every caller of decryptData for a given
// ciphertext gets the same deterministic answer regardless of who called it or when.
const DEFAULT_OVERVIEW_PLAINTEXT = JSON.stringify({
  title: "Example",
  username: "alice",
  urlHost: "example.com",
});
const keyedDecrypt = createKeyedDecryptMock(cryptoMocks.decryptData);
const setDecryptedPlaintext = keyedDecrypt.set;

// Content-bundle loader paths as CRXJS emits them (dist/manifest.json for
// production; `<id>-loader.js` for the dev server).
const PROD_LOADER = "assets/form-detector.ts-loader-D6NUAxWB.js";
const DEV_LOADER = "src/content/form-detector.ts-loader.js";
function manifestWithContentScripts(js: string[]) {
  return {
    manifest_version: 3,
    name: "__MSG_extName__",
    version: "0.0.0",
    content_scripts: [
      {
        js,
        matches: ["https://*/*", "http://localhost/*"],
        run_at: "document_idle",
        all_frames: true,
      },
    ],
  };
}
const NO_RECEIVER = "Could not establish connection. Receiving end does not exist.";

// URL each frame's document reports to the content-bundle probe, and the frames
// an allFrames probe answers for. Reset with every chrome mock.
let probeUrls: Record<number, string> = {};
let probeOrigins: Record<number, string> = {};
let probeFrames: number[] = [0];

function installChromeMock() {
  probeUrls = {};
  probeOrigins = {};
  probeFrames = [0];
  messageHandlers = [];
  alarmHandlers = [];
  storageChangeHandlers = [];
  commandHandlers = [];
  tabActivatedHandlers = [];
  tabUpdatedHandlers = [];
  contextMenuClickHandlers = [];

  const chromeMock = {
    runtime: {
      onMessage: {
        addListener: (fn: MessageHandler) => {
          messageHandlers.push(fn);
        },
      },
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      sendMessage: vi.fn().mockResolvedValue({ ok: true }),
      getContexts: vi.fn().mockResolvedValue([]),
      getURL: vi.fn((path: string) => `chrome-extension://test-extension-id/${path}`),
      getManifest: vi.fn(() => manifestWithContentScripts([PROD_LOADER])),
    },
    offscreen: {
      createDocument: vi.fn().mockResolvedValue(undefined),
      hasDocument: vi.fn().mockResolvedValue(false),
      Reason: { CLIPBOARD: "CLIPBOARD" },
    },
    alarms: {
      onAlarm: {
        addListener: (fn: (alarm: { name: string }) => void) => {
          alarmHandlers.push(fn);
        },
      },
      create: vi.fn(),
      clear: vi.fn(),
    },
    scripting: {
      executeScript: createExecuteScriptMock(
        (frameId) => probeUrls[frameId] ?? "https://example.com/login",
        () => probeFrames,
        (frameId) =>
          probeOrigins[frameId] ?? probeOrigin(probeUrls[frameId] ?? "https://example.com/login"),
      ),
      registerContentScripts: vi.fn().mockResolvedValue(undefined),
      unregisterContentScripts: vi.fn().mockResolvedValue(undefined),
    },
    tabs: {
      // A fill listener answers the fields it wrote; one means the fill landed.
      sendMessage: vi.fn().mockResolvedValue({ filled: 1 }),
      get: vi.fn().mockResolvedValue({ id: 1, url: "https://github.com" }),
      query: vi.fn().mockResolvedValue([{ id: 1, url: "https://github.com" }]),
      onActivated: {
        addListener: (fn: (activeInfo: { tabId: number; windowId: number }) => void) => {
          tabActivatedHandlers.push(fn);
        },
      },
      onUpdated: {
        addListener: (fn: (tabId: number, changeInfo: { status?: string }, tab: { id?: number; url?: string }) => void) => {
          tabUpdatedHandlers.push(fn);
        },
      },
      onRemoved: { addListener: vi.fn() },
    },
    action: {
      setBadgeText: vi.fn().mockResolvedValue(undefined),
      setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
      // Records the fill-failure title (humanizeError of the result's code).
      // Rejecting keeps notifyAutofillFailure from arming its badge-reset
      // timer, which would otherwise fire into a later test's chrome mock.
      setTitle: vi.fn().mockRejectedValue(new Error("setTitle stub")),
    },
    contextMenus: {
      create: vi.fn((_props: unknown, cb?: () => void) => cb?.()),
      removeAll: vi.fn((cb?: () => void) => cb?.()),
      onClicked: {
        addListener: (
          fn: (info: Record<string, unknown>, tab: Record<string, unknown> | undefined) => void,
        ) => {
          contextMenuClickHandlers.push(fn);
        },
      },
    },
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
    },
    storage: {
      local: {
        get: vi
          .fn()
          .mockResolvedValue({ serverUrl: "https://localhost:3000", autoLockMinutes: 15 }),
      },
      session: (() => {
        // Store-backed so disconnect-reason record/read round-trips work
        // (the session-storage module itself is mocked separately above).
        const store: Record<string, unknown> = {};
        return {
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(store, obj);
          }),
          remove: vi.fn(async (key: string) => {
            delete store[key];
          }),
          setAccessLevel: vi.fn().mockResolvedValue(undefined),
        };
      })(),
      onChanged: {
        addListener: (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
          storageChangeHandlers.push(fn);
        },
      },
    },
    commands: {
      onCommand: {
        addListener: (fn: (command: string) => void | Promise<void>) => {
          commandHandlers.push(fn);
        },
      },
    },
  };

  vi.stubGlobal("chrome", chromeMock);
  return chromeMock;
}

// executeScript calls by role: the location probe (a func with no args), the
// bundle (files), and "func" for a func injected with args — the only shape
// that could carry a credential into a page, which no fill path may use.
function injectionKinds(): string[] {
  return (chromeMock!.scripting.executeScript.mock.calls as unknown[][]).map((c) => {
    const injection = c[0] as object;
    if ("files" in injection) {
      return (injection as { files: string[] }).files.includes(FILL_LISTENERS_FILE) ? "fill-only" : "bundle";
    }
    return "args" in injection ? "func" : "probe";
  });
}

// executeScript calls whose args carry `secret` in any form.
function injectionsCarrying(secret: string): unknown[] {
  return (chromeMock!.scripting.executeScript.mock.calls as unknown[][])
    .map((c) => c[0] as { args?: unknown[] })
    .filter((injection) => JSON.stringify(injection.args ?? []).includes(secret));
}

let bgModule: typeof import("../background/index") | null = null;
async function loadBackground() {
  bgModule = await import("../background/index");
  // Settle the module-load registration so it cannot land on the next test's chrome mock.
  await bgModule.tokenBridgeRegistration;
}
function applyToken(token: string, expiresAt: number, cnfJkt: string, issuerUrl = "https://localhost:3000"): void {
  if (!bgModule) throw new Error("loadBackground() must be called before applyToken()");
  bgModule.applyToken(token, expiresAt, cnfJkt, issuerUrl);
}

// A fire-and-forget chain from an earlier test's (already replaced) module
// instance can still call the current global fetch mock. Tests that count
// calls scope them by the token their own module sends.
function bearerOf(init: unknown): string {
  return new Headers((init as RequestInit | undefined)?.headers).get("Authorization") ?? "";
}
// Compare origins, not prefixes: "https://old.example.com.evil" starts with
// "https://old.example.com".
function isAtOrigin(url: unknown, origin: string): boolean {
  return new URL(String(url)).origin === origin;
}

function callsWith(
  mock: { mock: { calls: unknown[][] } },
  pathPart: string,
  token: string,
): number {
  return mock.mock.calls.filter(
    ([url, init]) => String(url).includes(pathPart) && bearerOf(init).includes(token),
  ).length;
}

// The default sender for every plain sendMessage() call: an extension page
// (popup), matching what every C5 extension-page-only message (UNLOCK_VAULT,
// GET_STATUS, AUTOFILL, ...) now requires. Content-origin messages go through
// sendMessageWithSender with an explicit content sender instead.
function extensionPageSender(): { url: string } {
  return { url: chrome.runtime.getURL("popup/index.html") };
}

function sendMessage(message: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    const handler = messageHandlers[0];
    handler(message, extensionPageSender(), (resp) => resolve(resp));
  });
}

function sendMessageWithSender(message: unknown, sender: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    const handler = messageHandlers[0];
    handler(message, sender, (resp) => resolve(resp));
  });
}

// FILE-LEVEL hook, deliberately outside every describe: the keyed decryptData
// implementation and its response map are module-scope state, so installing
// them from only one describe's beforeEach would leak the last flow test's
// map entries into the other nine describes (which run clearAllMocks only —
// call history, not implementations). Outer hooks run before inner ones, so
// a describe that re-establishes its own decryptData (e.g. "tab event badge
// updates") deterministically wins over this default.
beforeEach(() => {
  keyedDecrypt.install({ "11": DEFAULT_OVERVIEW_PLAINTEXT });
});

// Each test loads a fresh background module; an earlier instance's pending
// menu debounce would otherwise fire into the next test's chrome mock. Tear
// the current instance's menu down so no test starts with one in flight.
afterEach(async () => {
  if (!bgModule) return;
  const contextMenu = await import("../background/context-menu");
  await contextMenu.disableContextMenu();
});


// Long enough for the context menu's debounced rebuild and its async chain to run.
const settleMenu = () => new Promise((r) => setTimeout(r, DEBOUNCE_MS * 2));
describe("background message flow", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(PASSWORD_BY_ID_PREFIX)) {
          return {
            ok: true,
            json: async () => ({
              id: "pw-1",
              encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
              encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
              aadVersion: 1,
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [
              {
                id: "pw-1",
                encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
                entryType: EXT_ENTRY_TYPE.LOGIN,
                aadVersion: 1,
              },
            ],
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();
  });

  it("unlocks the vault and reports vaultUnlocked status", async () => {
    applyToken("t", Date.now() + 60_000, "");

    const res = await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    expect(res).toEqual({ type: "UNLOCK_VAULT", ok: true });

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ type: "GET_STATUS", vaultUnlocked: true })
    );
    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.objectContaining({ delayInMinutes: 15 })
    );

    // Keepalive: offscreen document ensured + start-keepalive sent
    expect(chromeMock?.offscreen.hasDocument).toHaveBeenCalled();
    expect(chromeMock?.offscreen.createDocument).toHaveBeenCalled();
    expect(chromeMock?.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ target: "offscreen", type: "start-keepalive" })
    );
  });

  it("GET_STATUS responds even when session hydration hangs (bounded wait — popup never strands)", async () => {
    // Reload the SW with a hydrate that never settles (e.g. a wedged IndexedDB
    // read). Without the bounded wait, handleMessage would await forever and
    // GET_STATUS never returns — the popup spins on its loading state.
    vi.resetModules();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    try {
      await loadBackground();

      const respPromise = sendMessage({ type: "GET_STATUS" });
      // Drive past HYDRATION_TIMEOUT_MS so the bounded wait releases.
      await vi.advanceTimersByTimeAsync(5_000);
      const status = await respPromise;

      expect(status).toEqual(
        expect.objectContaining({
          type: "GET_STATUS",
          hasToken: false,
          vaultUnlocked: false,
          expiresAt: null,
        }),
      );
    } finally {
      vi.useRealTimers();
      sessionStorageMocks.loadSession.mockResolvedValue(null);
    }
  });

  it("does not resurrect the vault key when LOCK_VAULT runs during a slow hydration (S1 race)", async () => {
    // Startup hydration restores a vault that WOULD derive encryptionKey, but
    // it is slow (parked at deriveEncryptionKey). The bounded message wait lets
    // LOCK_VAULT proceed and clear the vault; the late-completing hydration must
    // NOT re-derive the key the user just locked.
    vi.resetModules();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValue({
      token: "hydrated-tok",
      expiresAt: 9_999_999_999_999,
      userId: "user-1",
      vaultSecretKey: "00",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
      tenantAutoLockMinutes: null,
      personalKeyVersion: 1,
    } as unknown as SessionState);
    let releaseDerive!: (k: unknown) => void;
    cryptoMocks.deriveEncryptionKey.mockReturnValue(
      new Promise((r) => {
        releaseDerive = r;
      }),
    );
    vi.useFakeTimers();
    try {
      await loadBackground();
      await vi.advanceTimersByTimeAsync(0); // park hydration at deriveEncryptionKey

      // LOCK_VAULT proceeds after the 5s bounded wait, clearing the vault.
      const lockResp = sendMessage({ type: "LOCK_VAULT" });
      await vi.advanceTimersByTimeAsync(5_000);
      await lockResp;

      // Hydration's deriveEncryptionKey now resolves — the guard must bail.
      releaseDerive("enc-key");
      await vi.advanceTimersByTimeAsync(0);

      const status = await sendMessage({ type: "GET_STATUS" });
      expect(status).toEqual(
        expect.objectContaining({ type: "GET_STATUS", vaultUnlocked: false }),
      );
    } finally {
      vi.useRealTimers();
      sessionStorageMocks.loadSession.mockResolvedValue(null);
      cryptoMocks.deriveEncryptionKey.mockResolvedValue("enc-key");
    }
  });

  it("sends stop-keepalive on LOCK_VAULT", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    (chromeMock?.runtime.sendMessage as ReturnType<typeof vi.fn>).mockClear();

    await sendMessage({ type: "LOCK_VAULT" });

    expect(chromeMock?.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ target: "offscreen", type: "stop-keepalive" })
    );
  });

  it("configures storage.session access level to trusted contexts on startup", async () => {
    expect(chromeMock?.storage.session.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
  });

  it("relocks vault when token value changes", async () => {
    applyToken("t-1", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const before = await sendMessage({ type: "GET_STATUS" });
    expect(before).toEqual(
      expect.objectContaining({ type: "GET_STATUS", hasToken: true, vaultUnlocked: true }),
    );

    applyToken("t-2", Date.now() + 60_000, "");

    const after = await sendMessage({ type: "GET_STATUS" });
    expect(after).toEqual(
      expect.objectContaining({ type: "GET_STATUS", hasToken: true, vaultUnlocked: false }),
    );
    expect(chromeMock?.alarms.clear).toHaveBeenCalledWith(ALARM_VAULT_LOCK);
  });

  it("returns error on invalid passphrase", async () => {
    cryptoMocks.unwrapSecretKey.mockRejectedValueOnce(new Error("bad passphrase"));
    applyToken("t", Date.now() + 60_000, "");

    const res = await sendMessage({ type: "UNLOCK_VAULT", passphrase: "bad" });
    expect(res).toEqual(
      expect.objectContaining({ type: "UNLOCK_VAULT", ok: false })
    );
  });

  it("removes persisted vault secret on LOCK_VAULT", async () => {
    applyToken("t", Date.now() + 60_000, STATIC_TEST_JKT);
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    await sendMessage({ type: "LOCK_VAULT" });

    // After LOCK_VAULT, persistSession should have been called with a token but no vault fields
    const calls = sessionStorageMocks.persistSession.mock.calls;
    const lastState = calls[calls.length - 1]?.[0] as SessionState | undefined;
    expect(lastState).toBeDefined();
    expect(typeof lastState?.token).toBe("string");
    expect(lastState?.userId).toBeUndefined();
    expect(lastState?.vaultSecretKey).toBeUndefined();
  });

  it("does not create auto-lock alarm when disabled", async () => {
    chromeMock?.storage.local.get.mockResolvedValue({
      serverUrl: "https://localhost:3000",
      autoLockMinutes: 0,
    });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    expect(chromeMock?.alarms.create).not.toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.anything()
    );
  });

  it("updates auto-lock timer when settings change", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const handler = storageChangeHandlers[0];
    handler({ autoLockMinutes: { newValue: 5 } }, "local");
    expect(chromeMock?.alarms.clear).toHaveBeenCalledWith(ALARM_VAULT_LOCK);
    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.objectContaining({ delayInMinutes: 5 })
    );
  });

  it("clears auto-lock timer when set to 0", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const handler = storageChangeHandlers[0];
    handler({ autoLockMinutes: { newValue: 0 } }, "local");
    expect(chromeMock?.alarms.clear).toHaveBeenCalledWith(ALARM_VAULT_LOCK);
  });

  it("ignores auto-lock changes while vault is locked", async () => {
    const handler = storageChangeHandlers[0];
    handler({ autoLockMinutes: { newValue: 5 } }, "local");
    expect(chromeMock?.alarms.create).not.toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.anything()
    );
  });

  // The vault-lock alarm branches on cachedVaultTimeoutAction: LOGOUT clears the
  // token (hasToken → false), the default LOCK only clears the vault (token
  // kept). These exercise the onChanged narrowing that caches the action —
  // "logout" is accepted, and a non-member / non-string value must be rejected
  // so the cache stays on the safe LOCK default.
  it("caches vaultTimeoutAction=logout so the lock alarm logs the session out", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    storageChangeHandlers[0]({ vaultTimeoutAction: { newValue: "logout" } }, "local");
    alarmHandlers[0]({ name: ALARM_VAULT_LOCK });
    await new Promise((r) => setTimeout(r, 50));

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ hasToken: false }));
  });

  it("rejects a non-member vaultTimeoutAction and keeps the LOCK default", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    storageChangeHandlers[0]({ vaultTimeoutAction: { newValue: "delete" } }, "local");
    alarmHandlers[0]({ name: ALARM_VAULT_LOCK });
    await new Promise((r) => setTimeout(r, 50));

    // LOCK path only clears the vault, so the token is retained.
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ hasToken: true }));
  });

  it("rejects a non-string vaultTimeoutAction and keeps the LOCK default", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    storageChangeHandlers[0]({ vaultTimeoutAction: { newValue: 5 } }, "local");
    alarmHandlers[0]({ name: ALARM_VAULT_LOCK });
    await new Promise((r) => setTimeout(r, 50));

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ hasToken: true }));
  });

  it("registers token bridge content script on startup", async () => {
    expect(chromeMock?.scripting.unregisterContentScripts).toHaveBeenCalled();
    expect(chromeMock?.scripting.registerContentScripts).toHaveBeenCalled();
  });

  it("skips token bridge registration when permission is denied", async () => {
    vi.resetModules();
    chromeMock = installChromeMock();
    // Every call, not just the first: swFetch makes the same permissions.contains
    // call, and a fire-and-forget chain left from an earlier test can reach this
    // mock first and consume a one-shot value.
    chromeMock?.permissions.contains.mockResolvedValue(false);
    await loadBackground();
    // WebAuthn interceptor is always registered, but token bridge should not be
    const calls = chromeMock?.scripting.registerContentScripts.mock.calls ?? [];
    const tokenBridgeCalls = calls.filter((c: unknown[]) =>
      JSON.stringify(c).includes("token-bridge"),
    );
    expect(tokenBridgeCalls).toHaveLength(0);
  });

  it("updates badge when token is set and vault unlocked", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "" });
      // Per-tab overrides removed (null) so global badge becomes visible
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: null, tabId: 1 });
    });
  });

  it("clears all tab badges on vault lock", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    chromeMock?.action.setBadgeText.mockClear();

    await sendMessage({ type: "LOCK_VAULT" });

    await vi.waitFor(() => {
      // Global badge should show "!"
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "!" });
      // Per-tab overrides removed so global "!" becomes visible
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: null, tabId: 1 });
    });
  });

  it("clears all tab badges on disconnect", async () => {
    applyToken("t", Date.now() + 60_000, "");
    chromeMock?.action.setBadgeText.mockClear();

    await sendMessage({ type: "CLEAR_TOKEN" });

    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "×" });
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: null, tabId: 1 });
    });
  });

  it("handles trigger-autofill command by requesting inline suggestions", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const handler = commandHandlers[0];
    await handler(CMD_TRIGGER_AUTOFILL);
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      { type: "PSSO_TRIGGER_INLINE_SUGGESTIONS" },
    );
  });

  it("does nothing when command has no active tab url", async () => {
    chromeMock?.tabs.query.mockResolvedValueOnce([{ id: 1, url: undefined }]);
    const handler = commandHandlers[0];
    await handler(CMD_TRIGGER_AUTOFILL);
    expect(chromeMock?.scripting.executeScript).not.toHaveBeenCalled();
  });

  it("injects form detector and retries when command message has no receiver", async () => {
    chromeMock?.tabs.sendMessage
      .mockRejectedValueOnce(new Error("Could not establish connection. Receiving end does not exist."))
      .mockResolvedValueOnce({});

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const handler = commandHandlers[0];
    await handler(CMD_TRIGGER_AUTOFILL);

    // The probe covers every frame; the bundle goes to the in-scope documents.
    // (Frame 0 only here; the scope-filtered allFrames case is its own row.)
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 1, allFrames: true },
      func: expect.any(Function),
    });
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 1, documentIds: [documentIdFor(0)] },
      files: [PROD_LOADER],
    });
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("injects the shortcut's bundle only into frames inside the manifest scope", async () => {
    probeFrames = [0, 3, 5];
    probeUrls = { 3: "http://ads.example/frame", 5: "about:blank" };
    chromeMock?.tabs.sendMessage
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockResolvedValueOnce({});
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await commandHandlers[0](CMD_TRIGGER_AUTOFILL);

    const bundleCalls = chromeMock!.scripting.executeScript.mock.calls.filter(
      (c: unknown[]) => "files" in (c[0] as object),
    );
    expect(bundleCalls.map((c: unknown[]) => c[0])).toEqual([
      { target: { tabId: 1, documentIds: [documentIdFor(0)] }, files: [PROD_LOADER] },
    ]);
  });

  it("injects no shortcut bundle when an in-scope frame's document has no id", async () => {
    chromeMock!.scripting.executeScript.mockResolvedValueOnce([
      { frameId: 0, documentId: documentIdFor(0), result: { href: "https://example.com/", origin: "https://example.com" } },
      { frameId: 3, documentId: "", result: { href: "https://example.com/f", origin: "https://example.com" } },
    ]);
    chromeMock?.tabs.sendMessage.mockRejectedValueOnce(new Error(NO_RECEIVER));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await commandHandlers[0](CMD_TRIGGER_AUTOFILL);

    const bundleCalls = chromeMock!.scripting.executeScript.mock.calls.filter(
      (c: unknown[]) => "files" in (c[0] as object),
    );
    expect(bundleCalls).toHaveLength(0);
  });

  it("fetches and decrypts password overviews", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({ type: "FETCH_PASSWORDS" });
    expect(res).toEqual({
      type: "FETCH_PASSWORDS",
      entries: [
        {
          id: "pw-1",
          title: "Example",
          username: "alice",
          urlHost: "example.com",
          entryType: EXT_ENTRY_TYPE.LOGIN,
        },
      ],
    });
    expect(cryptoMocks.buildPersonalEntryAAD).toHaveBeenCalledWith(
      "user-1",
      "pw-1",
      "overview"
    );
  });

  // ── #881 C2 acceptance 7-9: setCachedEntries rebuilds on a menu-view change ──
  describe("context menu rebuild on cache change (#881 C2)", () => {
    const CHANGED_OVERVIEW_CIPHERTEXT = "22";
    type RawEntry = {
      id: string;
      encryptedOverview: { ciphertext: string; iv: string; authTag: string };
      entryType: (typeof EXT_ENTRY_TYPE)[keyof typeof EXT_ENTRY_TYPE];
      aadVersion: number;
    };
    const BASE_RAW_ENTRY: RawEntry = {
      id: "pw-1",
      encryptedOverview: { ciphertext: CHANGED_OVERVIEW_CIPHERTEXT, iv: "22", authTag: "33" },
      entryType: EXT_ENTRY_TYPE.LOGIN,
      aadVersion: 1,
    };
    const BASE_OVERVIEW = { title: "Example", username: "alice", urlHost: "example.com" };

    function stubPasswordsFetch(rawEntry: RawEntry): void {
      stubPasswordsFetchMany([rawEntry]);
    }

    function stubPasswordsFetchMany(rawEntries: RawEntry[]): void {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes(EXT_API_PATH.PASSWORDS)) {
            return { ok: true, json: async () => rawEntries };
          }
          return { ok: false, json: async () => ({}) };
        }),
      );
    }

    const SECOND_RAW_ENTRY = {
      id: "pw-2",
      encryptedOverview: { ciphertext: "44", iv: "22", authTag: "33" },
      entryType: EXT_ENTRY_TYPE.LOGIN,
      aadVersion: 1,
    };

    // Genuinely identical to the entry the default fetch stub (ciphertext
    // "11") produced: same id, same ciphertext, which the file-level
    // beforeEach keys to DEFAULT_OVERVIEW_PLAINTEXT. Reusing BASE_RAW_ENTRY
    // (ciphertext "22", unregistered here) would make pw-1 fail to decrypt
    // and get silently dropped (decryptOverviews swallows decrypt errors),
    // which would turn an intended append/shrink into an accidental replace.
    const IDENTICAL_PW1_RAW_ENTRY = {
      id: "pw-1",
      encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
      entryType: EXT_ENTRY_TYPE.LOGIN,
      aadVersion: 1,
    };

    // Clears the menu mocks before UNLOCK and waits for that rebuild's last
    // item, so a following mockClear() starts from a settled menu rather than
    // from whatever a fixed sleep happened to cover. The first FETCH_PASSWORDS
    // returns what UNLOCK already cached, so it rebuilds nothing.
    async function unlockAndSettleMenu(): Promise<void> {
      applyToken("t", Date.now() + 60_000, "");
      chromeMock!.contextMenus.create.mockClear();
      chromeMock!.contextMenus.removeAll.mockClear();
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
      await vi.waitFor(() => {
        const ids = chromeMock!.contextMenus.create.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id);
        expect(ids).toContain("psso-open-popup");
      });
      await sendMessage({ type: "FETCH_PASSWORDS" });
    }

    it("does not rebuild on an identical FETCH_PASSWORDS response", async () => {
      await unlockAndSettleMenu();
      chromeMock!.contextMenus.removeAll.mockClear();

      await sendMessage({ type: "FETCH_PASSWORDS" });
      await sendMessage({ type: "FETCH_PASSWORDS" });
      await settleMenu();

      expect(chromeMock!.contextMenus.removeAll).not.toHaveBeenCalled();
    });

    // Paired positive control for the negative test above: the identical
    // harness and sequence, but with the title actually changed, so the
    // absence of a rebuild above is a real signal and not an artifact of
    // this harness never detecting a change at all.
    it("rebuilds on a changed FETCH_PASSWORDS response, in the same harness as the identical-response test above (CR2)", async () => {
      await unlockAndSettleMenu();
      chromeMock!.contextMenus.removeAll.mockClear();

      setDecryptedPlaintext(CHANGED_OVERVIEW_CIPHERTEXT, JSON.stringify({ ...BASE_OVERVIEW, title: "Example 2" }));
      stubPasswordsFetch(BASE_RAW_ENTRY);

      await sendMessage({ type: "FETCH_PASSWORDS" });
      await sendMessage({ type: "FETCH_PASSWORDS" });

      await vi.waitFor(() => expect(chromeMock!.contextMenus.removeAll).toHaveBeenCalled());
    });

    it("rebuilds when FETCH_PASSWORDS appends a new entry to an otherwise identical prefix (CR2)", async () => {
      await unlockAndSettleMenu();
      chromeMock!.contextMenus.create.mockClear();

      setDecryptedPlaintext("44", JSON.stringify({ title: "New Site", username: "carol", urlHost: "newsite.example" }));
      chromeMock!.tabs.query.mockResolvedValue([{ id: 1, url: "https://newsite.example" }]);
      stubPasswordsFetchMany([IDENTICAL_PW1_RAW_ENTRY, SECOND_RAW_ENTRY]);

      await sendMessage({ type: "FETCH_PASSWORDS" });

      await vi.waitFor(() => {
        const ids = chromeMock!.contextMenus.create.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id);
        expect(ids).toContain("psso-login-pw-2");
      });
    });

    it("rebuilds when FETCH_PASSWORDS drops an entry from an otherwise identical prefix (CR2)", async () => {
      await unlockAndSettleMenu();

      setDecryptedPlaintext("44", JSON.stringify({ title: "New Site", username: "carol", urlHost: "newsite.example" }));
      chromeMock!.tabs.query.mockResolvedValue([{ id: 1, url: "https://newsite.example" }]);
      stubPasswordsFetchMany([IDENTICAL_PW1_RAW_ENTRY, SECOND_RAW_ENTRY]);
      await sendMessage({ type: "FETCH_PASSWORDS" });
      // pw-2 is actually rendered first, so its absence below is observable.
      await vi.waitFor(() => {
        const ids = chromeMock!.contextMenus.create.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id);
        expect(ids).toContain("psso-login-pw-2");
      });
      chromeMock!.contextMenus.create.mockClear();
      chromeMock!.contextMenus.removeAll.mockClear();

      stubPasswordsFetch(IDENTICAL_PW1_RAW_ENTRY);
      await sendMessage({ type: "FETCH_PASSWORDS" });

      await vi.waitFor(() => expect(chromeMock!.contextMenus.removeAll).toHaveBeenCalled());
      const ids = chromeMock!.contextMenus.create.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id);
      expect(ids).not.toContain("psso-login-pw-2");
    });

    it.each([
      ["id", { ...BASE_RAW_ENTRY, id: "pw-2" }, BASE_OVERVIEW],
      ["entryType", { ...BASE_RAW_ENTRY, entryType: EXT_ENTRY_TYPE.CREDIT_CARD }, BASE_OVERVIEW],
      ["title", BASE_RAW_ENTRY, { ...BASE_OVERVIEW, title: "Example 2" }],
      ["username", BASE_RAW_ENTRY, { ...BASE_OVERVIEW, username: "bob" }],
      ["urlHost", BASE_RAW_ENTRY, { ...BASE_OVERVIEW, urlHost: "example.org" }],
      ["additionalUrlHosts", BASE_RAW_ENTRY, { ...BASE_OVERVIEW, additionalUrlHosts: ["alt.example.com"] }],
    ])("rebuilds when %s changes", async (_field, rawEntry, overview) => {
      await unlockAndSettleMenu();
      chromeMock!.contextMenus.removeAll.mockClear();

      setDecryptedPlaintext(CHANGED_OVERVIEW_CIPHERTEXT, JSON.stringify(overview));
      stubPasswordsFetch(rawEntry);

      await sendMessage({ type: "FETCH_PASSWORDS" });

      await vi.waitFor(() => expect(chromeMock!.contextMenus.removeAll).toHaveBeenCalled());
    });

    it("creates a menu item for a new entry returned by FETCH_PASSWORDS, after the UNLOCK cascade settles", async () => {
      await unlockAndSettleMenu();
      chromeMock!.contextMenus.create.mockClear();

      setDecryptedPlaintext("44", JSON.stringify({ title: "New Site", username: "carol", urlHost: "newsite.example" }));
      chromeMock!.tabs.query.mockResolvedValue([{ id: 1, url: "https://newsite.example" }]);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes(EXT_API_PATH.PASSWORDS)) {
            return {
              ok: true,
              json: async () => [
                BASE_RAW_ENTRY,
                { id: "pw-2", encryptedOverview: { ciphertext: "44", iv: "22", authTag: "33" }, entryType: EXT_ENTRY_TYPE.LOGIN, aadVersion: 1 },
              ],
            };
          }
          return { ok: false, json: async () => ({}) };
        }),
      );

      await sendMessage({ type: "FETCH_PASSWORDS" });

      await vi.waitFor(() => {
        const ids = chromeMock!.contextMenus.create.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id);
        expect(ids).toContain("psso-login-pw-2");
      });
    });

    it("schedules a rebuild through invalidateCache from a successful SAVE_LOGIN, not the lock path", async () => {
      await unlockAndSettleMenu();
      chromeMock!.contextMenus.removeAll.mockClear();
      chromeMock!.contextMenus.create.mockClear();

      const res = await sendMessageWithSender(
        { type: "SAVE_LOGIN", username: "dave", password: "secret" },
        { frameId: 0, url: "https://example.org/login", tab: { id: 1, url: "https://example.org/login" } },
      );
      expect(res).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });

      // A rebuild was scheduled...
      await vi.waitFor(() => expect(chromeMock!.contextMenus.removeAll).toHaveBeenCalled());
      // ...and it is the normal rebuild, not the "vault locked" teardown —
      // invalidateCache alone must not touch encryptionKey.
      const ids = chromeMock!.contextMenus.create.mock.calls.map((c: unknown[]) => (c[0] as { id: string }).id);
      expect(ids).not.toContain("psso-login-locked");
    });

    it("a second same-host refresh within the cache TTL makes no removeAll (CR2)", async () => {
      await unlockAndSettleMenu();
      // UNLOCK_VAULT's own fire-and-forget refresh already hit
      // getCachedSnapshot's cache-MISS branch (this mutation does not touch
      // that branch) and recorded lastMenuHost="github.com" (default
      // tabs.query/tabs.get) with the correct lastMenuCacheVersion.

      // A tab activation with no URL takes the url-less reset path in
      // doUpdateMenu, which nulls lastMenuHost but leaves lastMenuCacheVersion
      // untouched — forcing the NEXT same-host refresh to actually reach
      // getCachedSnapshot instead of being skipped by the host check.
      chromeMock!.tabs.get.mockResolvedValueOnce({ id: 1, url: undefined });
      tabActivatedHandlers[0]({ tabId: 1, windowId: 1 });
      await settleMenu();
      chromeMock!.contextMenus.removeAll.mockClear();

      // First refresh back onto github.com: lastMenuHost is null, so this
      // reaches getCachedSnapshot. The cache is still warm (well within
      // CACHE_TTL_MS), so this is the cache-hit branch the mutation corrupts
      // — it records whatever version getCachedSnapshot reports.
      tabActivatedHandlers[0]({ tabId: 1, windowId: 1 });
      // A condition wait, not a delay: the default 1s bound expired under the
      // parallel pre-PR load (the debounced refresh chain took ~1.8s there).
      await vi.waitFor(() => expect(chromeMock!.contextMenus.removeAll).toHaveBeenCalled(), { timeout: 5000 });
      chromeMock!.contextMenus.removeAll.mockClear();

      // Second same-host refresh within the TTL: nothing changed, so this
      // must skip via the host+version check — using the version
      // getCachedSnapshot reported above, not the real cacheVersion directly.
      tabActivatedHandlers[0]({ tabId: 1, windowId: 1 });
      await settleMenu();

      expect(chromeMock!.contextMenus.removeAll).not.toHaveBeenCalled();
    });
  });

  it("returns error when COPY_PASSWORD called while vault locked", async () => {
    const res = await sendMessage({ type: "COPY_PASSWORD", entryId: "pw-1" });
    expect(res).toEqual({
      type: "COPY_PASSWORD",
      password: null,
      error: "VAULT_LOCKED",
    });
  });

  it("returns password for COPY_PASSWORD", async () => {
    setDecryptedPlaintext("aa", JSON.stringify({ password: "secret" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({ type: "COPY_PASSWORD", entryId: "pw-1" });
    expect(res).toEqual({
      type: "COPY_PASSWORD",
      password: "secret",
    });
  });

  it("returns error when COPY_PASSWORD fetch fails", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
        return {
          ok: true,
          json: async () => ({
            token: "refreshed-tok",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            scope: ["passwords:read", "vault:unlock-data"],
          }),
        };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
        return { ok: true, status: 200, json: async () => ({ verified: true }) };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
        return {
          ok: true,
          json: async () => ({
            userId: "user-1",
            accountSalt: "00",
            encryptedSecretKey: "aa",
            secretKeyIv: "bb",
            secretKeyAuthTag: "cc",
            verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
          }),
        };
      }
      return { ok: false, json: async () => ({ error: "NOT_FOUND" }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({ type: "COPY_PASSWORD", entryId: "pw-1" });
    expect(res).toEqual({
      type: "COPY_PASSWORD",
      password: null,
      error: "NOT_FOUND",
    });
  });

  // The origin the popup showed the user for this tab. Picked once so every
  // popup AUTOFILL* message in this describe and its payload assertions agree.
  const POPUP_ORIGIN = "https://example.com";

  it("returns error when AUTOFILL called while vault locked", async () => {
    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
  });

  it("autofills successfully", async () => {
    setDecryptedPlaintext("aa", JSON.stringify({ password: "secret" }));
    setDecryptedPlaintext("11", JSON.stringify({ username: "alice" }));

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: true });
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledWith(1, {
      type: "AUTOFILL_FILL",
      username: "alice",
      password: "secret",
      allowedHttpHosts: [],
      topFrameOrigin: POPUP_ORIGIN,
    });
  });

  it("autofills with blob username fallback when overview username is missing", async () => {
    setDecryptedPlaintext(
      "aa",
      JSON.stringify({ password: "secret", loginId: "fallback-user" }),
    );
    setDecryptedPlaintext("11", JSON.stringify({ username: null }));

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: true });
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledWith(1, {
      type: "AUTOFILL_FILL",
      username: "fallback-user",
      password: "secret",
      allowedHttpHosts: [],
      topFrameOrigin: POPUP_ORIGIN,
    });
  });

  it("includes text custom fields in autofill payload", async () => {
    setDecryptedPlaintext(
      "aa",
      JSON.stringify({
        password: "secret",
        customFields: [
          { label: "brchNum", value: "001", type: "text" },
          { label: "apiKey", value: "sk-123", type: "hidden" },
          { label: "https://example.com", value: "https://example.com", type: "url" },
        ],
      }),
    );
    setDecryptedPlaintext("11", JSON.stringify({ username: "alice" }));

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: true });
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledWith(1,
      expect.objectContaining({
        type: "AUTOFILL_FILL",
        username: "alice",
        password: "secret",
        customFields: [{ label: "brchNum", value: "001" }],
      }),
    );
  });

  // C5: the background refuses an expectedOrigin that is not a bare http(s)
  // origin before any fetch or decrypt — a missing, empty, non-http(s), or
  // full-URL value must all be refused the same way.
  it.each([
    { name: "missing", value: undefined },
    { name: "empty", value: "" },
    { name: "non-http(s)", value: "ftp://example.com" },
    { name: "a full URL (has a path)", value: "https://example.com/login" },
  ])("refuses a popup AUTOFILL whose expectedOrigin is $name", async ({ value }) => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockClear();

    const message: Record<string, unknown> = { type: "AUTOFILL", entryId: "pw-1", tabId: 1 };
    if (value !== undefined) message.expectedOrigin = value;
    const res = await sendMessage(message);

    expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "ORIGIN_MISMATCH" });
    // Exclude the unlock's own fire-and-forget token-refresh follow-up (C2
    // unlock-presence), which can land after mockClear(); it is not part of
    // this request.
    const dataCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([url]) => !String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
    );
    expect(dataCalls).toHaveLength(0);
    expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
  });

  // FR3/C4: the popup LOGIN broadcast's first send carries BOTH the entry's
  // own hosts (so a subframe can self-verify) and topFrameOrigin (so the top
  // frame accepts the exact origin the popup showed), together on one payload.
  it("popup LOGIN broadcast payload carries both allowedHosts and topFrameOrigin", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: true });
    // Two-arg form: no `documentId` / `frameId` options — a tab-wide broadcast.
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledWith(1, {
      type: "AUTOFILL_FILL",
      username: "alice",
      password: "secret",
      allowedHosts: ["example.com"],
      allowedHttpHosts: [],
      topFrameOrigin: POPUP_ORIGIN,
    });
  });

  // C3: the CC leg of the popup probe-then-pin contract. Unlike LOGIN, CC has
  // no entry-host rule at all — the ONLY check is exact origin equality
  // between the probed frame-0 document and the popup's own expectedOrigin.
  it("refuses a popup CREDIT_CARD fill when the probed origin is not an exact match (C3)", async () => {
    stubLoginFetch({ title: "Card" }, EXT_ENTRY_TYPE.CREDIT_CARD);
    setDecryptedPlaintext("aa", JSON.stringify({ cardNumber: "4111111111111111", cardholderName: "Alice" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // Same host, different port: isHostMatch would accept this, but C3's
    // popup rule is exact origin equality, so it must still be refused.
    probeUrls = { 0: "https://example.com:8443/account" };
    const res = await sendMessage({
      type: "AUTOFILL_CREDIT_CARD",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });

    expect(res).toEqual({ type: "AUTOFILL_CREDIT_CARD", ok: false, error: "ORIGIN_MISMATCH" });
    expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it("fills a popup CREDIT_CARD once the probed origin exactly matches expectedOrigin (C3 allow)", async () => {
    stubLoginFetch({ title: "Card" }, EXT_ENTRY_TYPE.CREDIT_CARD);
    setDecryptedPlaintext("aa", JSON.stringify({ cardNumber: "4111111111111111", cardholderName: "Alice" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    probeUrls = { 0: `${POPUP_ORIGIN}/account` };
    const res = await sendMessage({
      type: "AUTOFILL_CREDIT_CARD",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });

    expect(res).toEqual({ type: "AUTOFILL_CREDIT_CARD", ok: true });
    const ccCalls = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_CC_FILL",
    );
    expect(ccCalls.length).toBe(1);
    expect(ccCalls[0][2]).toEqual({ documentId: documentIdFor(0) });
  });

  it("runs no popup CREDIT_CARD fallback when the probe finds no document (C3)", async () => {
    stubLoginFetch({ title: "Card" }, EXT_ENTRY_TYPE.CREDIT_CARD);
    setDecryptedPlaintext("aa", JSON.stringify({ cardNumber: "4111111111111111", cardholderName: "Alice" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    chromeMock!.scripting.executeScript.mockResolvedValueOnce([]);
    const res = await sendMessage({
      type: "AUTOFILL_CREDIT_CARD",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });

    expect(res).toEqual({ type: "AUTOFILL_CREDIT_CARD", ok: false, error: "AUTOFILL_INJECT_FAILED" });
    expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
  });

  // C3: the Identity leg of the same popup contract.
  it("refuses a popup IDENTITY fill when the probed origin is not an exact match (C3)", async () => {
    stubLoginFetch({ title: "ID" }, EXT_ENTRY_TYPE.IDENTITY);
    setDecryptedPlaintext("aa", JSON.stringify({ fullName: "Jane Doe" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    probeUrls = { 0: "https://sub.example.com/account" };
    const res = await sendMessage({
      type: "AUTOFILL_IDENTITY",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });

    expect(res).toEqual({ type: "AUTOFILL_IDENTITY", ok: false, error: "ORIGIN_MISMATCH" });
    expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it("fills a popup IDENTITY entry once the probed origin exactly matches expectedOrigin (C3 allow)", async () => {
    stubLoginFetch({ title: "ID" }, EXT_ENTRY_TYPE.IDENTITY);
    setDecryptedPlaintext("aa", JSON.stringify({ fullName: "Jane Doe" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    probeUrls = { 0: `${POPUP_ORIGIN}/account` };
    const res = await sendMessage({
      type: "AUTOFILL_IDENTITY",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });

    expect(res).toEqual({ type: "AUTOFILL_IDENTITY", ok: true });
    const idCalls = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_IDENTITY_FILL",
    );
    expect(idCalls.length).toBe(1);
    expect(idCalls[0][2]).toEqual({ documentId: documentIdFor(0) });
  });

  // C4: a card or an identity never goes to an insecure http page. The popup
  // knows the page before any probe; localhost and 127.0.0.1 are not insecure,
  // and an https page is the control each deny row differs from by scheme.
  describe.each([
    {
      type: "AUTOFILL_CREDIT_CARD",
      entryType: EXT_ENTRY_TYPE.CREDIT_CARD,
      blob: { cardNumber: "4111111111111111", cardholderName: "Alice" },
      fillType: "AUTOFILL_CC_FILL",
    },
    {
      type: "AUTOFILL_IDENTITY",
      entryType: EXT_ENTRY_TYPE.IDENTITY,
      blob: { fullName: "Jane Doe" },
      fillType: "AUTOFILL_IDENTITY_FILL",
    },
  ])("C4 popup $type", ({ type, entryType, blob, fillType }) => {
    it.each([
      { page: "https://example.com", refused: false },
      { page: "http://example.com", refused: true },
      { page: "http://localhost:3000", refused: false },
      { page: "http://127.0.0.1:8080", refused: false },
    ])("on $page refused: $refused", async ({ page, refused }) => {
      stubLoginFetch({ title: "Entry" }, entryType);
      setDecryptedPlaintext("aa", JSON.stringify(blob));
      applyToken("t", Date.now() + 60_000, "");
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
      probeUrls = { 0: `${page}/checkout` };

      const res = await sendMessage({ type, entryId: "pw-1", tabId: 1, expectedOrigin: page });

      const fills = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
        (c: unknown[]) => (c[1] as { type?: string })?.type === fillType,
      );
      if (refused) {
        expect(res).toEqual({ type, ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
        expect(fills).toEqual([]);
        expect(chromeMock?.scripting.executeScript).not.toHaveBeenCalled();
      } else {
        expect(res).toEqual({ type, ok: true });
        expect(fills.map((c: unknown[]) => c[2])).toEqual([{ documentId: documentIdFor(0) }]);
      }
    });

    // The probed document is checked too: a popup that showed an https page
    // whose top document is now the same host over http gets nothing.
    it("refuses a probed http document behind an https expectedOrigin", async () => {
      stubLoginFetch({ title: "Entry" }, entryType);
      setDecryptedPlaintext("aa", JSON.stringify(blob));
      applyToken("t", Date.now() + 60_000, "");
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
      probeUrls = { 0: "http://example.com/checkout" };

      const res = await sendMessage({ type, entryId: "pw-1", tabId: 1, expectedOrigin: "https://example.com" });

      expect(res).toEqual({ type, ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
      expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
    });
  });

  // C7: GET_MATCHES_FOR_URL derives its URL from the browser-set MessageSender
  // (resolveSenderMatchUrl), never from message.url/topUrl. These sender shapes
  // reproduce the frame situation the old url/topUrl fields used to describe,
  // so each test still exercises the suppression logic rather than passing
  // vacuously because the (now-ignored) message field happened to be right.
  const topFrameContentSender = (url: string) => ({ frameId: 0, url, tab: { id: 1, url } });

  it("suppresses inline matches on passwd-sso origin", async () => {
    setDecryptedPlaintext(
      "11",
      JSON.stringify({
        title: "Local entry",
        username: "local-user",
        urlHost: "localhost",
      }),
    );

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessageWithSender(
      { type: "GET_MATCHES_FOR_URL" },
      topFrameContentSender("https://localhost:3000/ja/passwords/new"),
    );

    expect(res).toEqual({
      type: "GET_MATCHES_FOR_URL",
      entries: [],
      vaultLocked: false,
      suppressInline: true,
    });
  });

  it("suppresses inline matches on passwd-sso origin even when vault is locked", async () => {
    const res = await sendMessageWithSender(
      { type: "GET_MATCHES_FOR_URL" },
      topFrameContentSender("https://localhost:3000/ja/dashboard"),
    );

    expect(res).toEqual({
      type: "GET_MATCHES_FOR_URL",
      entries: [],
      vaultLocked: false,
      suppressInline: true,
    });
  });

  it("does not suppress inline matches when scheme differs from serverUrl", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessageWithSender(
      { type: "GET_MATCHES_FOR_URL" },
      topFrameContentSender("http://localhost:3000/ja/dashboard"),
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "GET_MATCHES_FOR_URL",
        vaultLocked: false,
        suppressInline: false,
      }),
    );
  });

  it("suppresses inline matches using topUrl from iframe context", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // A same-origin subframe (frameId !== 0, origin === the tab's own origin):
    // resolveSenderMatchUrl reads the top URL from sender.tab.url, exactly as
    // the content script used to read window.top.location.href. Still
    // suppressed — this is not the spoof C7 closes.
    const res = await sendMessageWithSender(
      { type: "GET_MATCHES_FOR_URL" },
      {
        frameId: 1,
        url: "about:blank",
        origin: "https://localhost:3000",
        tab: { id: 1, url: "https://localhost:3000/ja/dashboard" },
      },
    );

    expect(res).toEqual({
      type: "GET_MATCHES_FOR_URL",
      entries: [],
      vaultLocked: false,
      suppressInline: true,
    });
  });

  it("matches on the frame's own URL when a cross-origin subframe spoofs the top page (C7 closes the topUrl spoof)", async () => {
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // A cross-origin subframe (sender.origin !== origin(sender.tab.url)):
    // resolveSenderMatchUrl refuses to trust sender.tab.url for it, so it
    // falls back to the frame's own sender.url — the message's spoofed topUrl,
    // which pre-C7 code would have honoured, is never read.
    const res = await sendMessageWithSender(
      {
        type: "GET_MATCHES_FOR_URL",
        // Ignored: C7 reads only the browser-set sender, never the message.
        topUrl: "https://localhost:3000/ja/auth/signin",
      },
      {
        frameId: 1,
        url: "https://example.com/login",
        origin: "https://example.com",
        tab: { id: 1, url: "https://localhost:3000/ja/auth/signin" },
      },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "GET_MATCHES_FOR_URL",
        suppressInline: false,
      }),
    );
    const matched = (res as { entries: Array<{ id: string }> }).entries;
    expect(matched.map((e) => e.id)).toEqual(["pw-1"]);
  });

  it("does not suppress when serverUrl is missing", async () => {
    chromeMock?.storage.local.get.mockImplementation(async (arg?: unknown) => {
      if (arg === "serverUrl") return {};
      return { serverUrl: "https://localhost:3000", autoLockMinutes: 15 };
    });

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessageWithSender(
      { type: "GET_MATCHES_FOR_URL" },
      topFrameContentSender("https://localhost:3000/ja/dashboard"),
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "GET_MATCHES_FOR_URL",
        suppressInline: false,
      }),
    );
  });

  it("returns error when AUTOFILL fetch fails", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
        return {
          ok: true,
          json: async () => ({
            token: "refreshed-tok",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            scope: ["passwords:read", "vault:unlock-data"],
          }),
        };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
        return { ok: true, status: 200, json: async () => ({ verified: true }) };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
        return {
          ok: true,
          json: async () => ({
            userId: "user-1",
            accountSalt: "00",
            encryptedSecretKey: "aa",
            secretKeyIv: "bb",
            secretKeyAuthTag: "cc",
            verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
          }),
        };
      }
      return { ok: false, json: async () => ({ error: "NOT_FOUND" }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "NOT_FOUND" });
  });

  it("succeeds via sendMessage even when executeScript injection fails", async () => {
    chromeMock?.scripting.executeScript.mockRejectedValue(new Error("CSP"));
    setDecryptedPlaintext("aa", JSON.stringify({ password: "secret" }));
    setDecryptedPlaintext("11", JSON.stringify({ username: "alice" }));

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    // executeScript fails but sendMessage reaches the listener bundled in form-detector.ts
    expect(res).toEqual({ type: "AUTOFILL", ok: true });
  });

  // ── T4: IDENTITY autofill forwards postalCode + structured fields ──

  it("forwards postalCode and structured identity fields on AUTOFILL_FROM_CONTENT", async () => {
    // Personal fetch-by-id returns an IDENTITY entry.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(PASSWORD_BY_ID_PREFIX)) {
          return {
            ok: true,
            json: async () => ({
              id: "id-1",
              encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
              encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
              entryType: EXT_ENTRY_TYPE.IDENTITY,
              aadVersion: 1,
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    setDecryptedPlaintext(
      "aa",
      JSON.stringify({
        givenName: "Jane",
        familyName: "Doe",
        addressLine1: "123 Main St",
        city: "Springfield",
        state: "CA",
        postalCode: "90210",
        country: "US",
      }),
    );
    setDecryptedPlaintext("11", JSON.stringify({ username: "Jane Doe" }));

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "id-1" },
        {
          tab: { id: 1, url: "https://any-site.example/checkout" },
          url: "https://any-site.example/checkout",
          documentId: documentIdFor(0),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });

    const fillCall = chromeMock?.tabs.sendMessage.mock.calls.find(
      (c: unknown[]) =>
        (c[1] as { type?: string })?.type === "AUTOFILL_IDENTITY_FILL",
    );
    expect(fillCall).toBeDefined();
    const fillPayload = fillCall![1] as Record<string, string>;
    expect(fillPayload.postalCode).toBe("90210");
    expect(fillPayload.givenName).toBe("Jane");
    expect(fillPayload.familyName).toBe("Doe");
    expect(fillPayload.address).toBe("123 Main St");
    expect(fillPayload.city).toBe("Springfield");
    expect(fillPayload.state).toBe("CA");
    expect(fillPayload.country).toBe("US");
  });

  // ── S4: origin re-binding for content-driven LOGIN fills ──

  const stubLoginFetch = (
    overview: Record<string, unknown> = { username: "alice", urlHost: "example.com" },
    entryType: string = EXT_ENTRY_TYPE.LOGIN,
  ) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(PASSWORD_BY_ID_PREFIX)) {
          return {
            ok: true,
            json: async () => ({
              id: "pw-1",
              encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
              encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
              entryType,
              aadVersion: 1,
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    // Keyed by ciphertext (see helpers/keyed-decrypt-mock), so the sender-host
    // fail-closed tests below — which reject before consuming either decrypt —
    // never leave a stale entry for a later test to trip over.
    setDecryptedPlaintext("aa", JSON.stringify({ password: "secret", username: "alice" }));
    setDecryptedPlaintext("11", JSON.stringify(overview));
  };

  // C3: the Identity leg of the context-menu probe-then-pin contract. Mirrors
  // the CREDIT_CARD cases just above — Identity has no content-side host gate
  // either, so the probe of the clicked frame, run before the first send, is
  // what keeps a stale menu item from releasing to whatever document the
  // frame now holds.
  function stubIdentityFetch() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(PASSWORD_BY_ID_PREFIX)) {
          return {
            ok: true,
            json: async () => ({
              id: "id-1",
              encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
              encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
              entryType: EXT_ENTRY_TYPE.IDENTITY,
              aadVersion: 1,
            }),
          };
        }
        return { ok: true, json: async () => ({}) };
      }),
    );
    setDecryptedPlaintext("aa", JSON.stringify({ fullName: "Jane Doe" }));
  }

  const identityFillMessages = () =>
    (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_IDENTITY_FILL",
    );

  it("refuses an Identity fill when the probed frame is not the click host (C3)", async () => {
    stubIdentityFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    probeUrls = { 0: "https://other.example/elsewhere" };
    await clickMenuItem({
      menuItemId: `psso-id-${MENU_ENTRY_UUID}`,
      pageUrl: "https://unrelated.example/checkout",
    });

    expect(identityFillMessages().length).toBe(0);
  });

  it("fills an Identity entry once the probe confirms the click host (C3 allow)", async () => {
    stubIdentityFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    probeUrls = { 0: "https://unrelated.example/checkout" };
    await clickMenuItem({
      menuItemId: `psso-id-${MENU_ENTRY_UUID}`,
      pageUrl: "https://unrelated.example/checkout",
    });

    const calls = identityFillMessages();
    expect(calls.length).toBe(1);
    expect(calls[0][2]).toEqual({ documentId: documentIdFor(0) });
  });

  it("runs no Identity fallback when the context-menu probe finds no document", async () => {
    stubIdentityFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // The one probe the CONTEXT_MENU path issues before its first send
    // resolves to no document at all (frame navigated away mid-click).
    chromeMock!.scripting.executeScript.mockResolvedValueOnce([]);
    await clickMenuItem({
      menuItemId: `psso-id-${MENU_ENTRY_UUID}`,
      pageUrl: "https://unrelated.example/checkout",
    });

    expect(identityFillMessages()).toEqual([]);
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledTimes(1);
  });

  it("rejects a content-driven LOGIN fill when the sender host does not match the entry host", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://attacker.example/phish" },
          url: "https://attacker.example/phish",
          documentId: documentIdFor(0),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({
      type: "AUTOFILL_FROM_CONTENT",
      ok: false,
      error: "ORIGIN_MISMATCH",
    });
    // Password must never be sent to the content script on a host mismatch.
    const fillCall = chromeMock?.tabs.sendMessage.mock.calls.find(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_FILL",
    );
    expect(fillCall).toBeUndefined();
  });

  it("rejects a content-driven fill when the sender frame has no resolvable URL", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        { tab: { id: 1, url: "https://example.com/login" } },
        (resp) => resolve(resp),
      );
    });
    // No `_sender.url` (frame origin) → fail closed even though the top tab URL
    // matches: the fill is gated on the originating frame, not the top page.
    expect(res).toEqual({
      type: "AUTOFILL_FROM_CONTENT",
      ok: false,
      error: "ORIGIN_MISMATCH",
    });
  });

  // C2: `_sender.url` resolves to a host, but the browser reports no
  // `documentId` for the frame. Without one there is no document to pin the
  // delivery to, so the fill must fail closed before any fetch — distinct
  // from the "no resolvable URL" case above, which fails on the host check.
  it("rejects a content-driven fill when the sender frame has a URL but no documentId", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockClear();

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        { tab: { id: 1, url: "https://example.com/login" }, url: "https://example.com/login" },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({
      type: "AUTOFILL_FROM_CONTENT",
      ok: false,
      error: "ORIGIN_MISMATCH",
    });
    const dataCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([url]) => !String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
    );
    expect(dataCalls).toHaveLength(0);
    expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
  });

  // C2: every type of entry addresses its content-driven fill by the sender's
  // own documentId, never by frameId. LOGIN and CREDIT_CARD are pinned by
  // other tests in this file; this is the IDENTITY leg of the same contract.
  it("delivers a content-driven IDENTITY fill addressed by the sender's documentId", async () => {
    stubLoginFetch({ username: "Jane Doe" }, EXT_ENTRY_TYPE.IDENTITY);
    setDecryptedPlaintext("aa", JSON.stringify({ fullName: "Jane Doe" }));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://any-site.example/checkout" },
          url: "https://any-site.example/checkout",
          frameId: 3,
          documentId: documentIdFor(3),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ type: "AUTOFILL_IDENTITY_FILL" }),
      { documentId: documentIdFor(3) },
    );
  });

  it("re-binds to the sender FRAME origin, not the top-tab host", async () => {
    // Cross-origin subframe (attacker.example) embedded in a top page whose
    // host matches the entry (example.com). Binding to the frame origin must
    // reject even though the top-tab URL would match.
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://example.com/login" },
          url: "https://attacker.example/iframe",
          frameId: 9,
          documentId: documentIdFor(9),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({
      type: "AUTOFILL_FROM_CONTENT",
      ok: false,
      error: "ORIGIN_MISMATCH",
    });
    const fillCall = chromeMock?.tabs.sendMessage.mock.calls.find(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_FILL",
    );
    expect(fillCall).toBeUndefined();
  });

  // ── C5 layer 2: context-menu clicks reach the real origin gate ──
  //
  // The context-menu suite asserts against a ContextMenuDeps stub, which cannot
  // observe the fill mutation and would stay green if the adapter transposed two
  // of performAutofillForEntry's six positional arguments. These drive the real
  // click handler through the real guard, so the wiring itself is under test.

  const FILL_MESSAGE_TYPES = new Set(["AUTOFILL_FILL", "AUTOFILL_CC_FILL", "AUTOFILL_IDENTITY_FILL"]);
  const clickOutcomes = () =>
    (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter((c: unknown[]) =>
      FILL_MESSAGE_TYPES.has((c[1] as { type?: string })?.type ?? ""),
    ).length +
    (chromeMock?.action.setBadgeText.mock.calls ?? []).filter(
      ([arg]: unknown[]) => (arg as { text?: string })?.text === "!",
    ).length;

  const clickMenuItem = async (
    info: Record<string, unknown>,
    tab: Record<string, unknown> | undefined = { id: 1 },
  ) => {
    const handler = contextMenuClickHandlers[0];
    expect(typeof handler).toBe("function");
    const before = clickOutcomes();
    handler(info, tab);
    // The handler is void-returning and fires the fill without awaiting it.
    // A click on an entry item (login/cc/id prefix + UUID, the only shape this
    // helper is used with) ends in one observable outcome — a fill message, or
    // the failure badge notifyFillFailure sets — so wait for that outcome
    // rather than a fixed delay: a negative assertion after it is then real.
    // Other menu ids (open-popup, separators, a non-UUID suffix) have no such
    // outcome and would time out here.
    await vi.waitFor(() => {
      expect(clickOutcomes()).toBeGreaterThan(before);
    });
  };

  // parseMenuEntryId only accepts a UUID-shaped suffix, so the menu id cannot
  // reuse the content path's "pw-1" convention. The fetch stub matches any id.
  const MENU_ENTRY_UUID = "a0000000-0000-0000-0000-000000000001";

  const fillMessages = () =>
    (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_FILL",
    );

  it("releases the password when the clicked frame host matches the entry", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await clickMenuItem({
      menuItemId: `psso-login-${MENU_ENTRY_UUID}`,
      frameUrl: "https://example.com/login",
      frameId: 0,
    });

    // Allow side, pinned: the payload and the frame addressing, not `ok: true`.
    // Without this a fix that always denies would satisfy every deny test below.
    const calls = fillMessages();
    expect(calls.length).toBe(1);
    expect(calls[0][1]).toEqual(
      expect.objectContaining({ type: "AUTOFILL_FILL", username: "alice" }),
    );
    // C3: the context menu probes the clicked frame before the first send and
    // addresses it by documentId, not frameId.
    expect(calls[0][2]).toEqual({ documentId: documentIdFor(0) });
  });

  it("refuses the password when the clicked frame is a cross-origin subframe", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // The top tab matches the entry; the clicked frame does not. Binding to the
    // tab would release here, which is the defect this contract exists to close.
    await clickMenuItem(
      {
        menuItemId: `psso-login-${MENU_ENTRY_UUID}`,
        frameUrl: "https://attacker.example/iframe",
        pageUrl: "https://example.com/login",
        frameId: 9,
      },
      { id: 1, url: "https://example.com/login" },
    );

    expect(fillMessages()).toEqual([]);
  });

  it("refuses the password when the tab navigated away from the entry host", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await clickMenuItem(
      { menuItemId: `psso-login-${MENU_ENTRY_UUID}`, pageUrl: "https://elsewhere.example/x" },
      { id: 1, url: "https://elsewhere.example/x" },
    );

    expect(fillMessages()).toEqual([]);
  });

  it("refuses the password when no click URL yields a host", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await clickMenuItem({ menuItemId: `psso-login-${MENU_ENTRY_UUID}` }, { id: 1 });

    expect(fillMessages()).toEqual([]);
  });

  // AC5.4 — the subdomain oracle. Expected values are hand-written, never
  // computed from isHostMatch: comparing the predicate against itself is an
  // identity that holds for any implementation, including a broken one.
  // isHostMatch is asymmetric (t.endsWith("." + e)), so argument order is
  // load-bearing and row 2 is what detects a transposition.
  const subdomainOracle: Array<{ entry: string; frame: string; fills: boolean }> = [
    { entry: "example.com", frame: "app.example.com", fills: true },
    { entry: "app.example.com", frame: "example.com", fills: false },
    { entry: "example.com", frame: "notexample.com", fills: false },
    { entry: "example.com", frame: "example.com.evil.com", fills: false },
    { entry: "example.com", frame: "example.com", fills: true },
  ];

  for (const { entry, frame, fills } of subdomainOracle) {
    it(`${fills ? "fills" : "refuses"} for entry ${entry} clicked on ${frame}`, async () => {
      stubLoginFetch({ username: "alice", urlHost: entry });
      applyToken("t", Date.now() + 60_000, "");
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

      await clickMenuItem({
        menuItemId: `psso-login-${MENU_ENTRY_UUID}`,
        frameUrl: `https://${frame}/login`,
        frameId: 0,
      });

      expect(fillMessages().length).toBe(fills ? 1 : 0);
    });
  }

  // R2-1: the context menu probes the clicked frame before its first send, so
  // acceptsDocument's inherited-origin arm still decides whether an
  // about:blank frame (no host in its URL, its creator's origin) gets the
  // password at all. The pair pins that arm on both sides; the allow side
  // then fails at the bundle scope, as the content path does.
  const failureTitles = () =>
    (chromeMock!.action.setTitle.mock.calls as unknown[][]).map(
      (c) => (c[0] as { title?: string }).title,
    );

  it.each([
    {
      name: "fills an about:blank frame inheriting the entry's origin up to the bundle scope",
      inherited: "https://example.com",
      sends: [{ documentId: documentIdFor(4) }],
      error: "AUTOFILL_INJECT_FAILED",
    },
    {
      name: "refuses an about:blank frame inheriting another origin before any send",
      inherited: "https://evil.example",
      sends: [],
      error: "ORIGIN_MISMATCH",
    },
  ])("context menu: $name", async ({ inherited, sends, error }) => {
    // The two outcomes must read differently, or the title proves nothing.
    expect(humanizeError("AUTOFILL_INJECT_FAILED")).not.toBe(humanizeError("ORIGIN_MISMATCH"));
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    chromeMock?.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));
    probeUrls = { 4: "about:blank" };
    probeOrigins = { 4: inherited };

    // The click resolves its host from the page URL (about:blank has none).
    await clickMenuItem(
      {
        menuItemId: `psso-login-${MENU_ENTRY_UUID}`,
        frameUrl: "about:blank",
        pageUrl: "https://example.com/login",
        frameId: 4,
      },
      { id: 1, url: "https://example.com/login" },
    );

    await vi.waitFor(() => expect(failureTitles()).toEqual([humanizeError(error)]));
    expect(fillMessages().map((c: unknown[]) => c[2])).toEqual(sends);
    expect(injectionKinds()).toEqual(["probe"]);
  });

  // The first probe runs before any send; a lock while it runs outranks what
  // it then finds. A locked result sets no failure badge (the locked badge
  // already shows it), so the lock arm has no outcome to wait for: both arms
  // wait the same fixed time, and the control shows that time is enough for
  // the failure badge to appear. clickMenuItem waits for an outcome, so the
  // handler is driven directly to hold the probe.
  it.each([
    { name: "a lock during the first probe answers VAULT_LOCKED, so no failure badge", lockDuringProbe: true, titles: [] },
    {
      name: "positive control: the probe failing without a lock shows AUTOFILL_INJECT_FAILED",
      lockDuringProbe: false,
      titles: [humanizeError("AUTOFILL_INJECT_FAILED")],
    },
  ])("context menu: $name", async ({ lockDuringProbe, titles }) => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    const hold = holdProbe(chromeMock!.scripting.executeScript);

    contextMenuClickHandlers[0](
      { menuItemId: `psso-login-${MENU_ENTRY_UUID}`, frameUrl: "https://example.com/login", frameId: 0 },
      { id: 1, url: "https://example.com/login" },
    );
    await hold.reached;
    if (lockDuringProbe) await sendMessage({ type: "LOCK_VAULT" });
    hold.fail(new Error("probe failed"));
    await settleMenu();

    expect(failureTitles()).toEqual(titles);
    expect(fillMessages()).toEqual([]);
  });

  // ── C4: an http page gets only what was saved for http ──
  // Each pair differs only in the scheme the entry was saved with. The
  // insecure page is plain http on a host other than localhost / 127.0.0.1.
  const HTTP_PAGE = "http://example.com/login";
  const loginSavedWith = (saved: Record<string, unknown>) => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    setDecryptedPlaintext("aa", JSON.stringify({ password: "secret", username: "alice", ...saved }));
  };
  const SAVED_FOR = [
    { name: "an https url", saved: { url: "https://example.com/login" }, httpHosts: null },
    { name: "an http url", saved: { url: "http://example.com/login" }, httpHosts: ["example.com"] },
    {
      name: "an http url-type custom field",
      saved: {
        url: "https://example.com/login",
        customFields: [{ label: "Legacy", value: "http://example.com/old", type: "url" }],
      },
      httpHosts: ["example.com"],
    },
    // Deny rows beside the allow rows: an http url on another host, and an
    // http URL held in a text-type custom field, are not http hosts of this page.
    { name: "an http url on another host", saved: { url: "http://other.example/login" }, httpHosts: null },
    {
      name: "an http URL in a text-type custom field",
      saved: {
        url: "https://example.com/login",
        customFields: [{ label: "Legacy", value: "http://example.com/old", type: "text" }],
      },
      httpHosts: null,
    },
  ];

  it.each(SAVED_FOR)("C4 popup: a LOGIN saved with $name on an http page", async ({ saved, httpHosts }) => {
    loginSavedWith(saved);
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: "http://example.com",
    });

    if (httpHosts) {
      expect(res).toEqual({ type: "AUTOFILL", ok: true });
      expect(fillMessages().map((c: unknown[]) => (c[1] as { allowedHttpHosts?: string[] }).allowedHttpHosts)).toEqual([
        httpHosts,
      ]);
    } else {
      expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
      expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
      expect(chromeMock?.scripting.executeScript).not.toHaveBeenCalled();
    }
  });

  it.each(SAVED_FOR)("C4 context menu: a LOGIN saved with $name clicked on an http page", async ({ saved, httpHosts }) => {
    expect(humanizeError("INSECURE_PAGE_FILL_REFUSED")).not.toBe("INSECURE_PAGE_FILL_REFUSED");
    loginSavedWith(saved);
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    probeUrls = { 0: HTTP_PAGE };

    await clickMenuItem({ menuItemId: `psso-login-${MENU_ENTRY_UUID}`, frameUrl: HTTP_PAGE, frameId: 0 });

    if (httpHosts) {
      const calls = fillMessages();
      expect(calls.map((c: unknown[]) => c[2])).toEqual([{ documentId: documentIdFor(0) }]);
      expect((calls[0][1] as { allowedHttpHosts?: string[] }).allowedHttpHosts).toEqual(httpHosts);
      expect(failureTitles()).toEqual([]);
    } else {
      await vi.waitFor(() =>
        expect(failureTitles()).toEqual([humanizeError("INSECURE_PAGE_FILL_REFUSED")]),
      );
      expect(fillMessages()).toEqual([]);
      expect(injectionKinds()).toEqual(["probe"]);
    }
  });

  // A content request names its sender's own URL, so an insecure sender page
  // is refused before any send, as the popup's is.
  const fillFromHttpSender = () =>
    sendMessageWithSender(
      { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
      { tab: { id: 1, url: HTTP_PAGE }, url: HTTP_PAGE, frameId: 0, documentId: documentIdFor(0) },
    );

  it.each(SAVED_FOR)("C4 content: a LOGIN saved with $name requested from an http page", async ({ saved, httpHosts }) => {
    loginSavedWith(saved);
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    probeUrls = { 0: HTTP_PAGE };

    const res = await fillFromHttpSender();

    if (httpHosts) {
      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
      expect(fillMessages().map((c: unknown[]) => c[2])).toEqual([{ documentId: documentIdFor(0) }]);
    } else {
      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
      expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
      expect(chromeMock?.scripting.executeScript).not.toHaveBeenCalled();
    }
  });

  it.each([
    { entryType: EXT_ENTRY_TYPE.CREDIT_CARD, blob: { cardNumber: "4111111111111111" }, page: HTTP_PAGE, refused: true },
    { entryType: EXT_ENTRY_TYPE.CREDIT_CARD, blob: { cardNumber: "4111111111111111" }, page: "https://example.com/login", refused: false },
    { entryType: EXT_ENTRY_TYPE.IDENTITY, blob: { fullName: "Jane Doe" }, page: HTTP_PAGE, refused: true },
    { entryType: EXT_ENTRY_TYPE.IDENTITY, blob: { fullName: "Jane Doe" }, page: "https://example.com/login", refused: false },
  ])("C4 content: a $entryType requested from $page refused: $refused", async ({ entryType, blob, page, refused }) => {
    stubLoginFetch({ title: "Entry" }, entryType);
    setDecryptedPlaintext("aa", JSON.stringify(blob));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessageWithSender(
      { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
      { tab: { id: 1, url: page }, url: page, frameId: 0, documentId: documentIdFor(0) },
    );

    if (refused) {
      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
      expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
    } else {
      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
      expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledTimes(1);
    }
  });

  // localhost and 127.0.0.1 are not insecure pages: an https-saved LOGIN
  // still fills there (the http://example.com rows above are the deny side).
  it.each(["http://localhost:3000", "http://127.0.0.1:8080"])(
    "C4 popup: %s is not an insecure page",
    async (expectedOrigin) => {
      loginSavedWith({ url: "https://example.com/login" });
      applyToken("t", Date.now() + 60_000, "");
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

      const res = await sendMessage({ type: "AUTOFILL", entryId: "pw-1", tabId: 1, expectedOrigin });

      expect(res).toEqual({ type: "AUTOFILL", ok: true });
      expect(fillMessages()).toHaveLength(1);
    },
  );

  // C5 invariant 6 (now C3): CC/Identity entries carry no host by design, so
  // the origin gate — scoped to LOGIN — cannot adjudicate them. C3 closes the
  // residual not with a host check on the entry, but by probing the clicked
  // frame BEFORE the first send and requiring the probed host to be the click
  // host: a stale menu item can no longer release the card to whatever
  // document the clicked frame now holds.
  function stubCreditCardFetch() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(PASSWORD_BY_ID_PREFIX)) {
          return {
            ok: true,
            json: async () => ({
              id: "cc-1",
              encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
              encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
              entryType: EXT_ENTRY_TYPE.CREDIT_CARD,
              aadVersion: 1,
            }),
          };
        }
        return { ok: true, json: async () => ({}) };
      }),
    );
  }

  it("refuses a CREDIT_CARD fill when the probed frame is not the click host (C3)", async () => {
    stubCreditCardFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    setDecryptedPlaintext(
      "aa",
      JSON.stringify({ title: "Card", cardNumber: "4111111111111111", cvv: "123" }),
    );

    // Deliberately NO frameId: the click resolves the top frame (0), and the
    // probe of that frame reports a document on a different host — the frame
    // navigated between the click and the fill.
    probeUrls = { 0: "https://other.example/elsewhere" };
    await clickMenuItem({
      menuItemId: `psso-cc-${MENU_ENTRY_UUID}`,
      pageUrl: "https://unrelated.example/checkout",
    });

    const ccCalls = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_CC_FILL",
    );
    expect(ccCalls.length).toBe(0);
  });

  it("fills a CREDIT_CARD once the probe confirms the click host (C3 allow)", async () => {
    stubCreditCardFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    setDecryptedPlaintext(
      "aa",
      JSON.stringify({ title: "Card", cardNumber: "4111111111111111", cvv: "123" }),
    );

    // The probe of the clicked (top) frame reports the same host the click
    // resolved, so the pinned document passes C3's check.
    probeUrls = { 0: "https://unrelated.example/checkout" };
    await clickMenuItem({
      menuItemId: `psso-cc-${MENU_ENTRY_UUID}`,
      pageUrl: "https://unrelated.example/checkout",
    });

    const ccCalls = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_CC_FILL",
    );
    expect(ccCalls.length).toBe(1);
    // The bound: pinned to the probed document, never a tab-wide broadcast.
    expect(ccCalls[0][2]).toEqual({ documentId: documentIdFor(0) });
  });

  // C4: an about:blank frame is judged by the origin it inherits.
  it.each([
    { inherited: "http://unrelated.example", refused: true },
    { inherited: "https://unrelated.example", refused: false },
  ])("C4 context menu: a CREDIT_CARD into about:blank inheriting $inherited refused: $refused", async ({ inherited, refused }) => {
    stubCreditCardFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    setDecryptedPlaintext("aa", JSON.stringify({ title: "Card", cardNumber: "4111111111111111", cvv: "123" }));
    probeUrls = { 0: "about:blank" };
    probeOrigins = { 0: inherited };

    await clickMenuItem({ menuItemId: `psso-cc-${MENU_ENTRY_UUID}`, pageUrl: `${inherited}/checkout` });

    const ccCalls = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_CC_FILL",
    );
    if (refused) {
      await vi.waitFor(() =>
        expect(failureTitles()).toEqual([humanizeError("INSECURE_PAGE_FILL_REFUSED")]),
      );
      expect(ccCalls).toEqual([]);
    } else {
      expect(ccCalls.map((c: unknown[]) => c[2])).toEqual([{ documentId: documentIdFor(0) }]);
    }
  });

  // C4: the probed document decides for a card from the context menu; the
  // pair differs only in the page's scheme.
  it.each([
    { page: "https://unrelated.example/checkout", refused: false },
    { page: "http://unrelated.example/checkout", refused: true },
  ])("C4 context menu: a CREDIT_CARD clicked on $page refused: $refused", async ({ page, refused }) => {
    stubCreditCardFetch();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    setDecryptedPlaintext("aa", JSON.stringify({ title: "Card", cardNumber: "4111111111111111", cvv: "123" }));
    probeUrls = { 0: page };

    await clickMenuItem({ menuItemId: `psso-cc-${MENU_ENTRY_UUID}`, pageUrl: page });

    const ccCalls = (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_CC_FILL",
    );
    if (refused) {
      await vi.waitFor(() =>
        expect(failureTitles()).toEqual([humanizeError("INSECURE_PAGE_FILL_REFUSED")]),
      );
      expect(ccCalls).toEqual([]);
    } else {
      expect(ccCalls.map((c: unknown[]) => c[2])).toEqual([{ documentId: documentIdFor(0) }]);
      expect(failureTitles()).toEqual([]);
    }
  });

  it("rejects a LOGIN fill when the entry overview has no host at all (fail closed)", async () => {
    stubLoginFetch({ username: "alice" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://example.com/login" },
          url: "https://example.com/login",
          documentId: documentIdFor(0),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({
      type: "AUTOFILL_FROM_CONTENT",
      ok: false,
      error: "ORIGIN_MISMATCH",
    });
  });

  it("accepts a content-driven LOGIN fill matched via additionalUrlHosts", async () => {
    stubLoginFetch({
      username: "alice",
      urlHost: "primary.example",
      additionalUrlHosts: ["example.com"],
    });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://example.com/login" },
          url: "https://example.com/login",
          documentId: documentIdFor(0),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
  });

  it("delivers a content-driven LOGIN fill only to the originating frame (not tab-wide)", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await new Promise((resolve) => {
      const handler = messageHandlers[0];
      handler(
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://example.com/login" },
          url: "https://example.com/login",
          frameId: 7,
          documentId: documentIdFor(7),
        },
        (resp) => resolve(resp),
      );
    });
    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });

    // The password must be delivered document-scoped ({ documentId }), never
    // broadcast tab-wide, so a cross-origin subframe cannot capture it.
    const fillCall = chromeMock?.tabs.sendMessage.mock.calls.find(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "AUTOFILL_FILL",
    );
    expect(fillCall).toBeDefined();
    expect(fillCall?.[2]).toEqual({ documentId: documentIdFor(7) });
    // The entry's hosts ride along so the receiving frame can self-verify origin.
    expect((fillCall?.[1] as { allowedHosts?: string[] }).allowedHosts).toEqual([
      "example.com",
    ]);
  });

  const fillFromFrame7 = () =>
    new Promise((resolve) => {
      messageHandlers[0](
        { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
        {
          tab: { id: 1, url: "https://example.com/login" },
          url: "https://example.com/login",
          frameId: 7,
          documentId: documentIdFor(7),
        },
        (resp) => resolve(resp),
      );
    });

  const callOrder = (mock: { mock: { invocationCallOrder: number[] } }) =>
    mock.mock.invocationCallOrder;

  const sendOptions = () =>
    (chromeMock!.tabs.sendMessage.mock.calls as unknown[][]).map((c) => c[2]);

  it("the inject-and-resend fallback is frame-scoped for a content-driven fill", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // The first send finds no listener; the resend after the bundle lands.
    chromeMock?.tabs.sendMessage
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockResolvedValueOnce({ filled: 1 });

    const res = await fillFromFrame7();
    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });

    // Every fallback delivery reaches ONLY the originating document, never all
    // frames: the probe (re-check before the fallback), the bundle and the
    // resend are all pinned to the sender's own documentId.
    expect(injectionKinds()).toEqual(["probe", "bundle"]);
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 1, documentIds: [documentIdFor(7)] },
      func: expect.any(Function),
    });
    const bundleCall = chromeMock?.scripting.executeScript.mock.calls.find(
      (c: unknown[]) => "files" in (c[0] as object),
    );
    expect(bundleCall?.[0]).toEqual({
      target: { tabId: 1, documentIds: [documentIdFor(7)] },
      files: [PROD_LOADER],
    });
    expect(sendOptions()).toEqual([
      { documentId: documentIdFor(7) },
      { documentId: documentIdFor(7) },
    ]);
  });

  it("C5/C7: LOGIN delivers by message, then the bundle and a resend that lands", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    chromeMock?.tabs.sendMessage
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockResolvedValueOnce({ filled: 1 });

    const res = await fillFromFrame7();

    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
    expect(injectionKinds()).toEqual(["probe", "bundle"]);
    const [firstSend, , lastSend] = callOrder(chromeMock!.tabs.sendMessage);
    const [probe, inject] = callOrder(chromeMock!.scripting.executeScript);
    expect(firstSend).toBeLessThan(probe);
    expect(inject).toBeLessThan(lastSend);
    // The resends are pinned to the injected document.
    expect(chromeMock!.tabs.sendMessage.mock.calls[2][2]).toEqual({ documentId: documentIdFor(7) });
  });

  it("C5/C7: LOGIN answers AUTOFILL_INJECT_FAILED after the bundle when every resend has no receiver", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    chromeMock?.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));

    const res = await fillFromFrame7();

    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
    expect(chromeMock?.tabs.sendMessage).toHaveBeenCalledTimes(1 + BUNDLE_RESEND_ATTEMPTS);
    // Nothing runs after the last resend: the probe and the bundle are the only
    // injections, and every send stayed on the sender's document.
    expect(injectionKinds()).toEqual(["probe", "bundle"]);
    expect(new Set(sendOptions().map((o) => JSON.stringify(o)))).toEqual(
      new Set([JSON.stringify({ documentId: documentIdFor(7) })]),
    );
  });

  // T5/T6: no injection carries the credential. The fill's only route into a
  // page is the content listener; a func injected with args (the shape the
  // removed direct fill used) would put the password in the page's world
  // without the content side's frame and root checks. Each row's control is
  // the probe and the bundle it still sees, so the absence is not vacuous.
  it.each([
    {
      name: "every resend has no receiver",
      arrange: () => {
        chromeMock?.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));
      },
      kinds: ["probe", "bundle"],
      error: "AUTOFILL_INJECT_FAILED",
    },
    {
      name: "the resend lands",
      arrange: () => {
        chromeMock?.tabs.sendMessage
          .mockRejectedValueOnce(new Error(NO_RECEIVER))
          .mockResolvedValueOnce({ filled: 1 });
      },
      kinds: ["probe", "bundle"],
      error: undefined,
    },
  ])("injects nothing with args and no credential when $name", async ({ arrange, kinds, error }) => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    arrange();

    const res = await fillFromFrame7();

    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: error === undefined, error });
    expect(injectionKinds()).toEqual(kinds);
    expect(injectionKinds()).not.toContain("func");
    expect(injectionsCarrying("secret")).toEqual([]);
    // The password did leave in the page messages, so the search term is live.
    expect(JSON.stringify(chromeMock!.tabs.sendMessage.mock.calls[0][1])).toContain("secret");
  });

  // S3/S4: every LOGIN fallback delivery is pinned to the probed document, and
  // without one no fallback runs.
  describe("LOGIN fallback pinning", () => {
    async function unlockForLogin(overview: Record<string, unknown> = { username: "alice", urlHost: "example.com" }) {
      stubLoginFetch(overview);
      applyToken("t", Date.now() + 60_000, "");
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    }

    async function fillWithNoReceiver() {
      await unlockForLogin();
      chromeMock?.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));
      return fillFromFrame7();
    }

    // The first send finds no listener; the resend after the bundle lands.
    function landOnResend() {
      chromeMock?.tabs.sendMessage
        .mockRejectedValueOnce(new Error(NO_RECEIVER))
        .mockResolvedValueOnce({ filled: 1 });
    }

    // The popup's broadcast and its send pinned to the top document both find
    // no listener; the resend after the bundle lands.
    function landOnPopupResend() {
      chromeMock?.tabs.sendMessage
        .mockRejectedValueOnce(new Error(NO_RECEIVER))
        .mockRejectedValueOnce(new Error(NO_RECEIVER))
        .mockResolvedValueOnce({ filled: 1 });
    }

    // F1: an iframe with a listener ends the popup's broadcast quietly (Chrome
    // rejects a broadcast only when NO frame has one), while the top document
    // has none: a plain http page, or an orphaned tab whose iframe reloaded.
    // The send pinned to the top document finds that, and only its
    // no-receiver rejection injects there and resends.
    describe("popup broadcast answered by no frame that filled", () => {
      const PORT_CLOSED_MESSAGE = "The message port closed before a response was received.";
      const pinnedTop = { documentId: documentIdFor(0) };

      it.each([
        { page: "http://example.com", kind: "fill-only", broadcast: "no answer" },
        { page: "http://example.com", kind: "fill-only", broadcast: "port closed" },
        { page: "https://example.com", kind: "bundle", broadcast: "no answer" },
        { page: "https://example.com", kind: "bundle", broadcast: "port closed" },
      ])("on $page with $broadcast, the top document gets the $kind and the resend lands", async ({ page, kind, broadcast }) => {
        await unlockForLogin();
        setDecryptedPlaintext(
          "aa",
          JSON.stringify({ password: "secret", username: "alice", url: "http://example.com/login" }),
        );
        probeUrls = { 0: `${page}/login` };
        if (broadcast === "no answer") {
          chromeMock?.tabs.sendMessage.mockResolvedValueOnce(undefined);
        } else {
          chromeMock?.tabs.sendMessage.mockRejectedValueOnce(new Error(PORT_CLOSED_MESSAGE));
        }
        chromeMock?.tabs.sendMessage
          .mockRejectedValueOnce(new Error(NO_RECEIVER))
          .mockResolvedValueOnce({ filled: 1 });

        const res = await sendMessage({ type: "AUTOFILL", entryId: "pw-1", tabId: 1, expectedOrigin: page });

        expect(res).toEqual({ type: "AUTOFILL", ok: true });
        expect(injectionKinds()).toEqual(["probe", kind]);
        expect(sendOptions()).toEqual([undefined, pinnedTop, pinnedTop]);
      });

      it("control: a broadcast answered { filled: 1 } sends nothing pinned and injects nothing", async () => {
        await unlockForLogin();
        chromeMock?.tabs.sendMessage.mockResolvedValueOnce({ filled: 1 });

        const res = await sendMessage({ type: "AUTOFILL", entryId: "pw-1", tabId: 1, expectedOrigin: POPUP_ORIGIN });

        expect(res).toEqual({ type: "AUTOFILL", ok: true });
        expect(injectionKinds()).toEqual([]);
        expect(sendOptions()).toEqual([undefined]);
      });

      it("the pinned send's own answer decides: { filled: 0 } there is AUTOFILL_NOTHING_FILLED with no injection", async () => {
        await unlockForLogin();
        chromeMock?.tabs.sendMessage.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ filled: 0 });

        const res = await sendMessage({ type: "AUTOFILL", entryId: "pw-1", tabId: 1, expectedOrigin: POPUP_ORIGIN });

        expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "AUTOFILL_NOTHING_FILLED" });
        expect(injectionKinds()).toEqual(["probe"]);
        expect(sendOptions()).toEqual([undefined, pinnedTop]);
      });
    });

    // A plain http page is outside the manifest scope, but the popup copies a
    // password onto it, so the fill lands there too: through the fill-only
    // script, never the manifest bundle.
    it("lands on a plain http page through the fill-only script and the resend", async () => {
      probeUrls = { 7: "http://example.com/login" };
      await unlockForLogin();
      // Saved for http (C4), so the insecure page may receive it.
      setDecryptedPlaintext(
        "aa",
        JSON.stringify({ password: "secret", username: "alice", url: "http://example.com/login" }),
      );
      landOnResend();

      const res = await fillFromFrame7();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
      expect(injectionKinds()).toEqual(["probe", "fill-only"]);
      expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
        target: { tabId: 1, documentIds: [documentIdFor(7)] },
        files: [FILL_LISTENERS_FILE],
      });
      expect(sendOptions()).toEqual([{ documentId: documentIdFor(7) }, { documentId: documentIdFor(7) }]);
      expect(injectionsCarrying("secret")).toEqual([]);
    });

    // A blob: document keeps its creator's origin, so only the fill
    // injection, which reads the URL, refuses it.
    it("refuses the fallback for a blob: document, outside the fill scope", async () => {
      probeUrls = { 7: "blob:https://example.com/5f0c" };
      probeOrigins = { 7: "https://example.com" };

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
      // The first send only: no bundle went in, so nothing is resent.
      expect(sendOptions()).toEqual([{ documentId: documentIdFor(7) }]);
      expect(injectionsCarrying("secret")).toEqual([]);
    });

    it("answers AUTOFILL_INJECT_FAILED when the bundle injection into the probed document rejects", async () => {
      chromeMock!.scripting.executeScript.mockImplementationOnce(async () => [
        { frameId: 7, documentId: documentIdFor(7), result: { href: "https://example.com/login", origin: "https://example.com" } },
      ]);
      chromeMock!.scripting.executeScript.mockRejectedValueOnce(new Error("No document with id"));

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe", "bundle"]);
      expect(sendOptions()).toEqual([{ documentId: documentIdFor(7) }]);
    });

    it.each([
      { name: "the probe finds no document", probe: () => Promise.resolve([]) },
      { name: "the probe rejects", probe: () => Promise.reject(new Error("Frame with ID 7 was removed")) },
    ])("runs no fallback when $name", async ({ probe }) => {
      chromeMock!.scripting.executeScript.mockImplementationOnce(probe);

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
    });

    it("runs no fallback when the frame's document has left the entry's hosts", async () => {
      probeUrls = { 7: "https://evil.example/login" };

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
    });

    // sec R2 F1: an about:blank or srcdoc login frame has no host in its URL but
    // inherits its creator's origin. acceptsDocument reads the origin and
    // passes it, but injectFillBundleInto reads the URL and refuses it, so the
    // bundle never goes in and nothing is resent: the fill fails. Making it
    // land would widen the bundle's injection scope (the product decision in
    // unify-direct-autofill-plan.md rules that out).
    it("fails an about:blank frame whose inherited origin is on the entry's host", async () => {
      probeUrls = { 7: "about:blank" };
      probeOrigins = { 7: "https://example.com" };

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
      expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
        target: { tabId: 1, documentIds: [documentIdFor(7)] },
        func: expect.any(Function),
      });
      expect(sendOptions()).toEqual([{ documentId: documentIdFor(7) }]);
    });

    it("runs no fallback in a sandboxed frame whose origin is opaque", async () => {
      probeUrls = { 7: "https://example.com/login" };
      probeOrigins = { 7: "null" };

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
    });

    // C3: the popup's fallback now carries the same top-frame rule as its first
    // send — a document the probe finds on neither the entry's hosts nor the
    // popup's own expectedOrigin is refused. This closes what used to be a
    // residual: the popup fallback used to accept any document the tab held.
    it("refuses the popup's fallback when the probed page is on another host", async () => {
      await unlockForLogin();
      chromeMock?.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));
      probeUrls = { 0: "https://other.example/login" };

      const res = await sendMessage({
        type: "AUTOFILL",
        entryId: "pw-1",
        tabId: 1,
        expectedOrigin: POPUP_ORIGIN,
      });

      expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
    });

    // C3 allow, hostless entry: CC/Identity-style "no host at all" case for
    // LOGIN reached via the popup's confirmation sheet (a hostless LOGIN the
    // user explicitly chose). acceptsDocument's exact-origin branch does not
    // require entryHosts at all, so the probed document is accepted purely on
    // `probed.origin === expectedOrigin`.
    it("allows the popup's LOGIN fallback for a hostless entry when the probe matches expectedOrigin exactly", async () => {
      await unlockForLogin({ username: "alice", urlHost: "" });
      landOnPopupResend();
      probeUrls = { 0: `${POPUP_ORIGIN}/dashboard` };

      const res = await sendMessage({
        type: "AUTOFILL",
        entryId: "pw-1",
        tabId: 1,
        expectedOrigin: POPUP_ORIGIN,
      });

      expect(res).toEqual({ type: "AUTOFILL", ok: true });
      expect(injectionKinds()).toEqual(["probe", "bundle"]);
      // The tab-wide first send, then the send and the resend pinned to the
      // probed top document.
      expect(sendOptions()).toEqual([undefined, { documentId: documentIdFor(0) }, { documentId: documentIdFor(0) }]);
    });

    // C3 allow, host-mismatched entry: the user explicitly confirmed a LOGIN
    // entry whose own host differs from the popup's origin (MatchList's
    // confirmation sheet). The exact-origin match still accepts it — the
    // popup showed the user this exact origin and they confirmed.
    it("allows the popup's LOGIN fallback for a host-mismatched entry when the probe matches expectedOrigin exactly", async () => {
      await unlockForLogin({ username: "alice", urlHost: "other-entry.example" });
      landOnPopupResend();
      probeUrls = { 0: `${POPUP_ORIGIN}/dashboard` };

      const res = await sendMessage({
        type: "AUTOFILL",
        entryId: "pw-1",
        tabId: 1,
        expectedOrigin: POPUP_ORIGIN,
      });

      expect(res).toEqual({ type: "AUTOFILL", ok: true });
      expect(injectionKinds()).toEqual(["probe", "bundle"]);
      expect(sendOptions()).toEqual([undefined, { documentId: documentIdFor(0) }, { documentId: documentIdFor(0) }]);
    });

    // D12: the content path's fallback accepts ONLY the sender's own document,
    // never a same-host document the frame now holds instead. Frame 7 has been
    // replaced by a same-host redirect between the pick and the send: its
    // sender document (doc-7) is gone, and the frame holds doc-7-new. Unlike
    // the context-menu path (which probes the frame before the first send and
    // accepts whatever current document that probe finds), the content path
    // must refuse: the request came from the document the user picked from.
    it("D12: refuses the fallback when the frame now holds a new document on the same host", async () => {
      chromeMock!.scripting.executeScript.queueFrameAnswer(7, {
        documentId: "doc-7-new",
        href: "https://example.com/login/step2",
        origin: "https://example.com",
      });

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      // Nothing reached the new document: no bundle, no resend.
      const targets = (chromeMock!.scripting.executeScript.mock.calls as unknown[][])
        .map((c) => (c[0] as { target: unknown }).target);
      expect(JSON.stringify(targets)).not.toContain("doc-7-new");
      expect(sendOptions()).toEqual([{ documentId: documentIdFor(7) }]);
      expect(injectionKinds()).toEqual(["probe"]);
    });

    it.each([
      { name: "a null result", result: null },
      { name: "a bare href string", result: "https://example.com/login" },
    ])("runs no fallback when the probe returns $name", async ({ result }) => {
      chromeMock!.scripting.executeScript.mockResolvedValueOnce([
        { frameId: 7, documentId: documentIdFor(7), result },
      ]);

      const res = await fillWithNoReceiver();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
    });

    // The popup has no host check to catch a malformed probe, so the probe's own
    // shape check is what keeps the bundle and the resend from going to a
    // document whose URL is unknown.
    it("runs no popup fallback when the probe result is not a location", async () => {
      await unlockForLogin();
      chromeMock?.tabs.sendMessage.mockRejectedValue(new Error(NO_RECEIVER));
      chromeMock!.scripting.executeScript.mockResolvedValueOnce([
        { frameId: 0, documentId: documentIdFor(0), result: "https://example.com/login" },
      ]);

      const res = await sendMessage({
        type: "AUTOFILL",
        entryId: "pw-1",
        tabId: 1,
        expectedOrigin: POPUP_ORIGIN,
      });

      expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "AUTOFILL_INJECT_FAILED" });
      expect(injectionKinds()).toEqual(["probe"]);
    });

    it("still delivers when the document stayed on the entry's host with another path", async () => {
      probeUrls = { 7: "https://example.com/other/step?x=1" };
      await unlockForLogin();
      landOnResend();

      const res = await fillFromFrame7();

      expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
      expect(injectionKinds()).toEqual(["probe", "bundle"]);
      expect(sendOptions()).toEqual([
        { documentId: documentIdFor(7) },
        { documentId: documentIdFor(7) },
      ]);
    });
  });

  it("C5: the Identity fallback injects the manifest's loader into the originating frame", async () => {
    stubLoginFetch({ username: "Jane Doe" }, EXT_ENTRY_TYPE.IDENTITY);
    setDecryptedPlaintext("aa", JSON.stringify({ fullName: "Jane Doe", phone: "555-1234" }));
    chromeMock!.runtime.getManifest.mockReturnValue(manifestWithContentScripts([DEV_LOADER]));
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    chromeMock?.tabs.sendMessage
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockResolvedValueOnce({ filled: 1 });

    const res = await fillFromFrame7();

    expect(res).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
    expect(injectionKinds()).toEqual(["probe", "bundle"]);
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 1, documentIds: [documentIdFor(7)] },
      func: expect.any(Function),
    });
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 1, documentIds: [documentIdFor(7)] },
      files: [DEV_LOADER],
    });
    expect(chromeMock!.tabs.sendMessage.mock.calls[1][2]).toEqual({ documentId: documentIdFor(7) });
    const sentTypes = chromeMock!.tabs.sendMessage.mock.calls.map(
      (c: unknown[]) => (c[1] as { type?: string }).type,
    );
    expect(sentTypes).toEqual(["AUTOFILL_IDENTITY_FILL", "AUTOFILL_IDENTITY_FILL"]);
  });

  it("popup AUTOFILL fallback stays top-frame-only (no frameId, fail-safe)", async () => {
    stubLoginFetch({ username: "alice", urlHost: "example.com" });
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // The tab-wide first send and the send pinned to the top document find no
    // listener; the resend after the bundle lands.
    chromeMock?.tabs.sendMessage
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockRejectedValueOnce(new Error(NO_RECEIVER))
      .mockResolvedValueOnce({ filled: 1 });

    // The real popup path: EXT_MSG.AUTOFILL carries an explicit tabId and the
    // popup's expectedOrigin, never an originating frameId (the popup is not a
    // tab frame).
    const res = await sendMessage({
      type: "AUTOFILL",
      entryId: "pw-1",
      tabId: 1,
      expectedOrigin: POPUP_ORIGIN,
    });
    expect(res).toEqual({ type: "AUTOFILL", ok: true });

    // With no known frame, the decrypted credential must NOT be delivered to
    // every frame ({ allFrames: true }) — that would reach a cross-origin
    // third-party iframe. Fail safe to the top frame only: the probe targets
    // the top frame, and the bundle and the resend are then pinned to the top
    // frame's document.
    expect(injectionKinds()).toEqual(["probe", "bundle"]);
    expect(chromeMock?.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 1, frameIds: [0] },
      func: expect.any(Function),
    });
    const bundleCall = chromeMock?.scripting.executeScript.mock.calls.find(
      (c: unknown[]) => "files" in (c[0] as object),
    );
    expect(bundleCall?.[0]).toEqual({
      target: { tabId: 1, documentIds: [documentIdFor(0)] },
      files: [PROD_LOADER],
    });
    expect(sendOptions()).toEqual([undefined, { documentId: documentIdFor(0) }, { documentId: documentIdFor(0) }]);
  });
});

// ── Session persistence & token refresh ──────────────────────

describe("session persistence", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [],
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();
  });

  it("persists state to session storage after a token is set", async () => {
    const expiresAt = Date.now() + 600_000;
    applyToken("tok-1", expiresAt, STATIC_TEST_JKT);
    // userId is not set yet at token-set time, so persistState requires all 3 fields.
    // After UNLOCK_VAULT, userId is set and persistState is called.
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    expect(sessionStorageMocks.persistSession).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "tok-1",
        userId: "user-1",
      }),
    );
  });

  it("clears session storage on CLEAR_TOKEN", async () => {
    applyToken("tok-1", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "CLEAR_TOKEN" });

    expect(sessionStorageMocks.clearSession).toHaveBeenCalled();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    // swFetchAuthenticated uses Headers object; check URL and method
    const fetchCalls = fetchMock.mock.calls as [string, RequestInit][];
    const deleteCall = fetchCalls.find(
      ([url, init]) => url.includes("/api/extension/token") && init?.method === "DELETE",
    );
    expect(deleteCall).toBeDefined();
    const [, deleteInit] = deleteCall!;
    const authHeader = (deleteInit.headers as Headers).get("Authorization");
    expect(authHeader).toBe("Bearer tok-1");
  });

  describe("serverUrl change in storage", () => {
    const OLD_URL = "https://old.example.com";
    const NEW_URL = "https://new.example.com";
    // One macrotask turn: every continuation behind a handler call here is
    // microtask-only (mocked fetch, storage and DPoP signing), so it has all
    // run by the time this resolves — unlike a fixed wall-clock sleep, it
    // cannot be outrun on a slow host.
    const drain = () => new Promise<void>((r) => setTimeout(r, 0));

    function deleteCallsFor(token: string): [string, RequestInit][] {
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      return (fetchMock.mock.calls as [string, RequestInit][]).filter(
        ([url, init]) =>
          String(url).includes("/api/extension/token") &&
          init?.method === "DELETE" &&
          bearerOf(init).includes(token),
      );
    }

    async function hasToken(): Promise<boolean> {
      const status = (await sendMessage({ type: "GET_STATUS" })) as { hasToken: boolean };
      return status.hasToken;
    }

    it("clears the token and revokes it at the old server only", async () => {
      applyToken("tok-chg", Date.now() + 600_000, STATIC_TEST_JKT, OLD_URL);
      expect(await hasToken()).toBe(true);

      storageChangeHandlers[0](
        { serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } },
        "local",
      );

      await vi.waitFor(() => expect(deleteCallsFor("tok-chg")).toHaveLength(1));
      expect(deleteCallsFor("tok-chg")[0][0]).toBe(`${OLD_URL}/api/extension/token`);
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const urls = (fetchMock.mock.calls as [string, RequestInit][])
        .filter(([, init]) => bearerOf(init).includes("tok-chg"))
        .map(([url]) => String(url));
      expect(urls.some((u) => isAtOrigin(u, NEW_URL))).toBe(false);
      expect(await hasToken()).toBe(false);
    });

    it.each([
      ["oldValue is undefined", { newValue: NEW_URL }],
      ["oldValue is empty", { oldValue: "", newValue: NEW_URL }],
      ["oldValue names yet another server", { oldValue: "https://stale.example.com", newValue: NEW_URL }],
    ])("clears the token and revokes it at its own issuer when %s", async (_label, change) => {
      // Settings lost or stale while the session token survived: the token's
      // recorded issuer, not the reported previous value, is where it is revoked.
      applyToken("tok-orphan", Date.now() + 600_000, STATIC_TEST_JKT, OLD_URL);

      storageChangeHandlers[0]({ serverUrl: change }, "local");

      expect(await hasToken()).toBe(false);
      await vi.waitFor(() => expect(deleteCallsFor("tok-orphan")).toHaveLength(1));
      expect(deleteCallsFor("tok-orphan")[0][0]).toBe(`${OLD_URL}/api/extension/token`);
    });

    it("keeps the token and sends no revoke when the value is unchanged", async () => {
      applyToken("tok-keep", Date.now() + 600_000, STATIC_TEST_JKT);

      storageChangeHandlers[0]({ serverUrl: { oldValue: OLD_URL, newValue: OLD_URL } }, "local");
      await drain();

      expect(deleteCallsFor("tok-keep")).toHaveLength(0);
      expect(await hasToken()).toBe(true);

      // Control: a real change of the same token is observed as a revoke.
      storageChangeHandlers[0]({ serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } }, "local");
      await vi.waitFor(() => expect(deleteCallsFor("tok-keep")).toHaveLength(1));
      expect(await hasToken()).toBe(false);
    });

    it("ignores a serverUrl change reported for a non-local storage area", async () => {
      applyToken("tok-area", Date.now() + 600_000, STATIC_TEST_JKT);

      storageChangeHandlers[0](
        { serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } },
        "sync",
      );
      await drain();

      expect(deleteCallsFor("tok-area")).toHaveLength(0);
      expect(await hasToken()).toBe(true);

      // Control: the identical change reported for the local area is acted on.
      storageChangeHandlers[0](
        { serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } },
        "local",
      );
      await vi.waitFor(() => expect(deleteCallsFor("tok-area")).toHaveLength(1));
      expect(await hasToken()).toBe(false);
    });
  });

  describe("token bound to its issuing server", () => {
    const OLD_URL = "https://old.example.com";
    const NEW_URL = "https://new.example.com";
    const TOKEN_PATH = "/api/extension/token";

    const fetchMock = () => globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const callsCarrying = (token: string): [string, RequestInit][] =>
      (fetchMock().mock.calls as [string, RequestInit][]).filter(([, init]) =>
        bearerOf(init).includes(token),
      );
    const urlsCarrying = (token: string) => callsCarrying(token).map(([url]) => String(url));
    const deletesCarrying = (token: string) =>
      callsCarrying(token).filter(([url, init]) => String(url).includes(TOKEN_PATH) && init?.method === "DELETE");
    // Settings reads return `serverUrl` from now on, with no storage.onChanged.
    const settingsSay = (serverUrl: string) =>
      chromeMock!.storage.local.get.mockResolvedValue({ serverUrl, autoLockMinutes: 15 });
    const hasToken = async () =>
      ((await sendMessage({ type: "GET_STATUS" })) as { hasToken: boolean }).hasToken;

    // Settings and issuer agree: a vault unlocked under the token, then one
    // authenticated request (FETCH_PASSWORDS) that reaches the issuer.
    async function connectAt(token: string, url: string): Promise<void> {
      settingsSay(url);
      applyToken(token, Date.now() + 600_000, STATIC_TEST_JKT, url);
      await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    }

    it("sends authenticated requests to the issuer while settings still agree", async () => {
      await connectAt("tok-bound", OLD_URL);

      const res = (await sendMessage({ type: "FETCH_PASSWORDS" })) as { entries: unknown[] | null };

      expect(res.entries).not.toBeNull();
      const urls = urlsCarrying("tok-bound");
      expect(urls.some((u) => u.startsWith(`${OLD_URL}${EXT_API_PATH.PASSWORDS}`))).toBe(true);
      expect(urls.every((u) => isAtOrigin(u, OLD_URL))).toBe(true);
      expect(await hasToken()).toBe(true);
    });

    it("persists the issuer with the session so a restart restores the binding", async () => {
      await connectAt("tok-bound", OLD_URL);

      expect(sessionStorageMocks.persistSession).toHaveBeenCalledWith(
        expect.objectContaining({ token: "tok-bound", issuerUrl: OLD_URL }),
      );
    });

    it("never sends the token to a changed server that storage.onChanged has not reported", async () => {
      await connectAt("tok-bound", OLD_URL);
      // Control: before the change the same request reaches the issuer.
      await sendMessage({ type: "FETCH_PASSWORDS" });
      expect(urlsCarrying("tok-bound").some((u) => isAtOrigin(u, OLD_URL))).toBe(true);
      fetchMock().mockClear();

      settingsSay(NEW_URL);
      const res = (await sendMessage({ type: "FETCH_PASSWORDS" })) as { entries: unknown[] | null };

      expect(res.entries).toBeNull();
      expect(urlsCarrying("tok-bound").some((u) => isAtOrigin(u, NEW_URL))).toBe(false);
      expect(await hasToken()).toBe(false);
      await vi.waitFor(() => expect(deletesCarrying("tok-bound")).toHaveLength(1));
      expect(deletesCarrying("tok-bound")[0][0]).toBe(`${OLD_URL}${TOKEN_PATH}`);
    });

    describe("a reconnect while the request waits for the host permission", () => {
      const heldRequest = async () => {
        await connectAt("tok-bound", OLD_URL);
        fetchMock().mockClear();
        const hold = holdNextCall(chromeMock!.permissions.contains);
        const pending = sendMessage({ type: "FETCH_PASSWORDS" }) as Promise<{ entries: unknown[] | null }>;
        await hold.reached;
        return { hold, pending };
      };

      it("does not send the new connection's token to the old issuer", async () => {
        const { hold, pending } = await heldRequest();
        // Disconnect and reconnect to another server while the request is parked.
        settingsSay(NEW_URL);
        applyToken("tok-new", Date.now() + 600_000, STATIC_TEST_JKT, NEW_URL);
        hold.release();
        await pending;

        expect(urlsCarrying("tok-new").some((u) => isAtOrigin(u, OLD_URL))).toBe(false);
        // The parked request itself is never sent, under either token.
        const sentPasswords = (token: string) =>
          urlsCarrying(token).filter((u) => u.includes(EXT_API_PATH.PASSWORDS));
        expect(sentPasswords("tok-bound")).toEqual([]);
        expect(sentPasswords("tok-new")).toEqual([]);
      });

      it("control: without the reconnect the parked request is sent to the issuer", async () => {
        const { hold, pending } = await heldRequest();
        hold.release();
        const res = await pending;

        expect(res.entries).not.toBeNull();
        expect(urlsCarrying("tok-bound").some((u) => u.startsWith(`${OLD_URL}${EXT_API_PATH.PASSWORDS}`))).toBe(true);
      });
    });

    it("refreshes at the issuer, not at the configured server", async () => {
      await connectAt("tok-bound", OLD_URL);
      fetchMock().mockClear();

      alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });

      await vi.waitFor(() =>
        expect(urlsCarrying("tok-bound").some((u) => u.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH))).toBe(true),
      );
      expect(urlsCarrying("tok-bound").every((u) => isAtOrigin(u, OLD_URL))).toBe(true);
    });

    describe("a refresh in flight when the connection ends", () => {
      const refreshed = (json: () => Promise<unknown>) => () => ({ ok: true, json });
      // Every continuation after the held refresh is microtask-only (mocked
      // fetch, storage and alarms), so one macrotask drains it deterministically.
      // Each negative asserts after this settle, and its control asserts after
      // the same settle — proving the outcome is observable within the window
      // the negative waits.
      const settle = () => new Promise<void>((r) => setTimeout(r, 0));

      const END_BY = [
        ["CLEAR_TOKEN", () => sendMessage({ type: "CLEAR_TOKEN" }).then(() => undefined)],
        ["a server change", () => storageChangeHandlers[0](
          { serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } }, "local")],
      ] as const;

      it.each(END_BY)("does not restore the token after %s", async (_label, endConnection) => {
        await connectAt("tok-inflight", OLD_URL);
        fetchMock().mockClear();
        const answered = deferred();
        const hold = holdNextCall(
          fetchMock(),
          (url: string) => String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
          {
            result: refreshed(async () => {
              answered.resolve();
              return {
                token: "late-tok",
                expiresAt: new Date(Date.now() + 900_000).toISOString(),
                scope: [],
              };
            }),
          },
        );
        alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
        await hold.reached;
        await endConnection();
        chromeMock!.alarms.create.mockClear();

        hold.release();
        await answered.promise;
        await settle();

        expect(await hasToken()).toBe(false);
        expect(chromeMock!.alarms.create).not.toHaveBeenCalledWith(ALARM_TOKEN_TTL, expect.anything());
        expect(chromeMock!.alarms.create).not.toHaveBeenCalledWith(ALARM_TOKEN_REFRESH, expect.anything());
      });

      it("control: the same refresh, with the connection kept, installs the new token", async () => {
        await connectAt("tok-inflight", OLD_URL);
        fetchMock().mockClear();
        const answered = deferred();
        const hold = holdNextCall(
          fetchMock(),
          (url: string) => String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
          {
            result: refreshed(async () => {
              answered.resolve();
              return {
                token: "late-tok",
                expiresAt: new Date(Date.now() + 900_000).toISOString(),
                scope: [],
              };
            }),
          },
        );
        alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
        await hold.reached;
        chromeMock!.alarms.create.mockClear();

        hold.release();
        await answered.promise;
        await settle();

        expect(chromeMock!.alarms.create).toHaveBeenCalledWith(ALARM_TOKEN_TTL, expect.anything());
        expect(await hasToken()).toBe(true);
      });

      it("a late 401 does not clear a newer connection", async () => {
        await connectAt("tok-old", OLD_URL);
        const hold = holdNextCall(
          fetchMock(),
          (url: string) => String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
          { result: () => ({ ok: false, status: 401, json: async () => ({}) }) },
        );
        alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
        await hold.reached;
        // The connection the refresh belongs to ends and a new one begins.
        applyToken("tok-new", Date.now() + 600_000, STATIC_TEST_JKT, OLD_URL);

        hold.release();
        await settle();

        expect(await hasToken()).toBe(true);
        expect(deletesCarrying("tok-new")).toHaveLength(0);
      });

      it("control: the same 401 with no newer connection ends the connection", async () => {
        await connectAt("tok-old", OLD_URL);
        const hold = holdNextCall(
          fetchMock(),
          (url: string) => String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
          { result: () => ({ ok: false, status: 401, json: async () => ({}) }) },
        );
        alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
        await hold.reached;

        hold.release();
        await settle();

        expect(await hasToken()).toBe(false);
      });
    });
  });

  it("clears refresh alarm on CLEAR_TOKEN", async () => {
    applyToken("tok-1", Date.now() + 600_000, "");
    await sendMessage({ type: "CLEAR_TOKEN" });

    expect(chromeMock?.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_REFRESH);
  });

  it("still clears local state when revoke API fails on CLEAR_TOKEN", async () => {
    applyToken("tok-1", Date.now() + 600_000, "");
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue({ ok: false, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);

    const res = await sendMessage({ type: "CLEAR_TOKEN" });

    expect(res).toEqual({ type: "CLEAR_TOKEN", ok: true });
    expect(sessionStorageMocks.clearSession).toHaveBeenCalled();
    expect(chromeMock?.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_REFRESH);
  });

  it("schedules refresh alarm when a token is set", async () => {
    const expiresAt = Date.now() + 600_000;
    applyToken("tok-1", expiresAt, "");

    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_TOKEN_REFRESH,
      expect.objectContaining({ when: expect.any(Number) })
    );
  });

  it("records MANUAL disconnect reason on CLEAR_TOKEN", async () => {
    applyToken("tok-1", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "CLEAR_TOKEN" });

    expect(chromeMock?.storage.session.set).toHaveBeenCalledWith({
      [DISCONNECT_REASON_KEY]: DISCONNECT_REASON.MANUAL,
    });
  });

  it("records EXPIRED reason when the TTL alarm fires", async () => {
    applyToken("tok-1", Date.now() + 600_000, STATIC_TEST_JKT);
    const handler = alarmHandlers[0];
    handler({ name: ALARM_TOKEN_TTL });
    await new Promise((r) => setTimeout(r, 50));

    expect(chromeMock?.storage.session.set).toHaveBeenCalledWith({
      [DISCONNECT_REASON_KEY]: DISCONNECT_REASON.EXPIRED,
    });
  });

  it("surfaces the recorded reason in GET_STATUS once disconnected", async () => {
    applyToken("tok-1", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "CLEAR_TOKEN" });

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({
        type: "GET_STATUS",
        hasToken: false,
        disconnectReason: DISCONNECT_REASON.MANUAL,
      }),
    );
  });

  it("returns EXPIRED in GET_STATUS on lazy expiry even if the reason write has not flushed", async () => {
    // Regression: the lazy-expiry branch clears the token and records the reason
    // via a fire-and-forget storage write, then reads it back in the same turn.
    // If GET_STATUS depended on that write completing, the read could race and
    // return null. Make the storage write hang forever and confirm the response
    // still carries EXPIRED (determined locally, not via storage round-trip).
    const store: Record<string, unknown> = {};
    chromeMock!.storage.session.get = vi.fn(async (key: string) => ({ [key]: store[key] }));
    chromeMock!.storage.session.set = vi.fn(() => new Promise<void>(() => {})); // never resolves

    const expiresAt = Date.now() + 60_000;
    applyToken("tok-1", expiresAt, STATIC_TEST_JKT);

    // Advance real wall-clock past expiry so the GET_STATUS lazy check fires.
    vi.useFakeTimers();
    vi.setSystemTime(expiresAt + 1_000);
    try {
      const status = await sendMessage({ type: "GET_STATUS" });
      expect(status).toEqual(
        expect.objectContaining({
          type: "GET_STATUS",
          hasToken: false,
          disconnectReason: DISCONNECT_REASON.EXPIRED,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the disconnect reason after a fresh successful connect", async () => {
    applyToken("tok-1", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "CLEAR_TOKEN" });
    // Reconnect.
    applyToken("tok-2", Date.now() + 600_000, STATIC_TEST_JKT);
    await new Promise((r) => setTimeout(r, 0));

    expect(chromeMock?.storage.session.remove).toHaveBeenCalledWith(
      DISCONNECT_REASON_KEY,
    );
  });

  it("clamps refresh buffer to half-TTL for short-lived tokens (prevents refresh loop)", async () => {
    // 1-minute TTL — below the default 2-min refresh buffer.
    // Without the adaptive buffer, the alarm would fire immediately and
    // storm the refresh endpoint; with the clamp it should fire at ~30s.
    const now = Date.now();
    const expiresAt = now + 60_000; // 1 minute
    applyToken("tok-short", expiresAt, "");

    const alarmCalls = (chromeMock?.alarms.create as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([name]) => name === ALARM_TOKEN_REFRESH,
    );
    expect(alarmCalls.length).toBeGreaterThanOrEqual(1);
    const lastCall = alarmCalls[alarmCalls.length - 1];
    const when = lastCall[1].when as number;
    // Should schedule ~half-TTL before expiry (≈ 30s from now), not before `now + 5s` (the minimum-delay floor)
    // and not after `expiresAt` (the absolute deadline).
    expect(when).toBeGreaterThanOrEqual(now + 5_000);
    expect(when).toBeLessThanOrEqual(expiresAt);
    // Specifically: at or after now + 25s (half-TTL - 5s slack)
    expect(when).toBeGreaterThanOrEqual(now + 25_000);
  });

  it("uses the 2-min buffer for long-lived tokens (existing behavior)", async () => {
    const now = Date.now();
    const expiresAt = now + 10 * 60_000; // 10 minutes
    applyToken("tok-long", expiresAt, "");

    const alarmCalls = (chromeMock?.alarms.create as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([name]) => name === ALARM_TOKEN_REFRESH,
    );
    const lastCall = alarmCalls[alarmCalls.length - 1];
    const when = lastCall[1].when as number;
    // Expected ≈ expiresAt - 2min = now + 8min
    expect(when).toBeGreaterThanOrEqual(now + 8 * 60_000 - 5_000);
    expect(when).toBeLessThanOrEqual(now + 8 * 60_000 + 5_000);
  });
});

describe("session hydration", () => {
  it("never restores a stored token when the server URL changes during startup hydration", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    const OLD_URL = "https://old.example.com";
    const NEW_URL = "https://new.example.com";
    // The issuer differs from the reported old value, so a revoke sent to the
    // previous configured URL instead of the issuer is visible.
    const ISSUER_URL = "https://issuer.example.com";
    const stored = {
      token: "cold-tok",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: ISSUER_URL,
    };
    // Startup hydration and the server-change handler each read session
    // storage; release them separately so hydration completes while the
    // handler's read is still pending — the window in which a token restored
    // into memory would be sent to the new server.
    let releaseHydration!: (value: unknown) => void;
    let releaseHandler!: (value: unknown) => void;
    sessionStorageMocks.loadSession
      .mockReturnValueOnce(new Promise((r) => { releaseHydration = r; }))
      .mockReturnValueOnce(new Promise((r) => { releaseHandler = r; }));
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await loadBackground();
      storageChangeHandlers[0]({ serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } }, "local");
      releaseHydration(stored);

      const status = (await sendMessage({ type: "GET_STATUS" })) as { hasToken: boolean };
      expect(status.hasToken).toBe(false);

      releaseHandler(stored);
      const callsWithToken = () =>
        (fetchMock.mock.calls as unknown as [string, RequestInit][])
          .filter(([, init]) => bearerOf(init).includes("cold-tok"));
      await vi.waitFor(() => expect(callsWithToken()).toHaveLength(1));
      const [url, init] = callsWithToken()[0];
      expect(url).toBe(`${ISSUER_URL}/api/extension/token`);
      expect(init.method).toBe("DELETE");
    } finally {
      sessionStorageMocks.loadSession.mockResolvedValue(null);
    }
  });

  it("removes the stored token synchronously on a server change, before any session read settles", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockReturnValue(new Promise(() => {}));
    try {
      await loadBackground();
      sessionStorageMocks.clearSession.mockClear();

      storageChangeHandlers[0](
        { serverUrl: { oldValue: "https://old.example.com", newValue: "https://new.example.com" } },
        "local",
      );

      // No await between the event and the assertion: a SW torn down while the
      // read is pending must not leave the token in session storage.
      expect(sessionStorageMocks.clearSession).toHaveBeenCalledTimes(1);
    } finally {
      sessionStorageMocks.loadSession.mockResolvedValue(null);
    }
  });

  it("does not wipe a connection made while the old token's session read is pending", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    const OLD_URL = "https://old.example.com";
    let releaseHydration!: (value: unknown) => void;
    let releaseHandler!: (value: unknown) => void;
    sessionStorageMocks.loadSession
      .mockReturnValueOnce(new Promise((r) => { releaseHydration = r; }))
      .mockReturnValueOnce(new Promise((r) => { releaseHandler = r; }));
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await loadBackground();
      storageChangeHandlers[0]({ serverUrl: { oldValue: OLD_URL, newValue: "https://new.example.com" } }, "local");
      releaseHydration(null);

      applyToken("fresh-tok", Date.now() + 600_000, STATIC_TEST_JKT);
      releaseHandler({
        token: "old-tok",
        expiresAt: Date.now() + 600_000,
        tokenCnfJkt: STATIC_TEST_JKT,
        issuerUrl: OLD_URL,
      });
      // The handler's revoke of the old token is the step that follows its
      // session read; once it is observed, any wipe of the new connection
      // would already have happened.
      const fetchCalls = () => fetchMock.mock.calls as unknown as [string, RequestInit][];
      await vi.waitFor(() =>
        expect(
          fetchCalls().filter(([, init]) => init?.method === "DELETE" && bearerOf(init).includes("old-tok")),
        ).toHaveLength(1),
      );

      const status = (await sendMessage({ type: "GET_STATUS" })) as { hasToken: boolean };
      expect(status.hasToken).toBe(true);
      const freshDeletes = (fetchMock.mock.calls as unknown as [string, RequestInit][])
        .filter(([, init]) => init?.method === "DELETE" && bearerOf(init).includes("fresh-tok"));
      expect(freshDeletes).toHaveLength(0);
    } finally {
      sessionStorageMocks.loadSession.mockResolvedValue(null);
    }
  });

  it("restores the issuer from the session, so a later request goes to it and not to a changed setting", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    const OLD_URL = "https://old.example.com";
    const NEW_URL = "https://new.example.com";
    const settingsSay = (serverUrl: string) =>
      chromeMock!.storage.local.get.mockResolvedValue({ serverUrl, autoLockMinutes: 15 });
    settingsSay(OLD_URL);
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      vaultSecretKey: "010203",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: OLD_URL,
    });
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => [] }));
    vi.stubGlobal("fetch", fetchMock);
    const carrying = () =>
      (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(([, init]) =>
        bearerOf(init).includes("hydrated-tok"),
      );

    await loadBackground();
    // Control: with the setting and the restored issuer in agreement the request goes to the issuer.
    await sendMessage({ type: "FETCH_PASSWORDS" });
    const urls = carrying().map(([url]) => String(url));
    expect(urls).toContain(`${OLD_URL}${EXT_API_PATH.PASSWORDS}`);
    expect(urls.every((u) => isAtOrigin(u, OLD_URL))).toBe(true);
    fetchMock.mockClear();

    // A token without a restored issuer would follow the setting; a restored one must not.
    settingsSay(NEW_URL);
    await sendMessage({ type: "FETCH_PASSWORDS" });

    expect(carrying().some(([url]) => isAtOrigin(url, NEW_URL))).toBe(false);
    await vi.waitFor(() =>
      expect(carrying().filter(([, init]) => init?.method === "DELETE").map(([url]) => String(url))).toEqual([
        `${OLD_URL}/api/extension/token`,
      ]),
    );
    const status = (await sendMessage({ type: "GET_STATUS" })) as { hasToken: boolean };
    expect(status.hasToken).toBe(false);
  });

  it("restores token and unlocked vault state from session storage on startup", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    const expiresAt = Date.now() + 600_000;
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt,
      userId: "u-1",
      vaultSecretKey: "010203",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    );

    await loadBackground();

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ hasToken: true, expiresAt, vaultUnlocked: true })
    );
  });

  it("restores tenantAutoLockMinutes from session storage so options UI disables the local setting", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    const expiresAt = Date.now() + 600_000;
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt,
      userId: "u-1",
      vaultSecretKey: "010203",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
      tenantAutoLockMinutes: 30,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    );

    await loadBackground();

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ tenantAutoLockMinutes: 30 })
    );
  });

  it("clears expired state during hydration", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "old-tok",
      expiresAt: Date.now() - 1000,
      userId: "u-1",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    );

    await loadBackground();

    expect(sessionStorageMocks.clearSession).toHaveBeenCalled();

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ hasToken: false })
    );
  });

  it("shows the disconnected badge when hydration finds the session expired", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "old-tok",
      expiresAt: Date.now() - 1000,
      userId: "u-1",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    );

    await loadBackground();

    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "×" });
    });
    expect(chromeMock?.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_REFRESH);
  });

  it("fetches the tenant policy from vault/status when a restored session has none", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS)) {
        return {
          ok: true,
          json: async () => ({ vaultAutoLockMinutes: 1440, requireVaultTimeoutLogout: false }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await new Promise((r) => setTimeout(r, 50));

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({
        hasToken: true,
        vaultUnlocked: false,
        tenantAutoLockMinutes: 1440,
        requireVaultTimeoutLogout: false,
      }),
    );
  });

  it("discards a tenant-policy response that arrives after a disconnect", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((r) => { releaseStatus = r; });
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS)) {
        await statusGate;
        return {
          ok: true,
          json: async () => ({ vaultAutoLockMinutes: 1440, requireVaultTimeoutLogout: true }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await new Promise((r) => setTimeout(r, 20));
    // Precondition: the status fetch is actually in flight before disconnecting.
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes(EXT_API_PATH.VAULT_STATUS)),
    ).toBe(true);
    await sendMessage({ type: "CLEAR_TOKEN" });
    releaseStatus();
    await new Promise((r) => setTimeout(r, 20));

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({
        hasToken: false,
        tenantAutoLockMinutes: null,
        requireVaultTimeoutLogout: null,
      }),
    );
  });

  it("clears the in-memory token when the restored session's cnfJkt no longer matches", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: "some-other-jkt",
      issuerUrl: "https://localhost:3000",
      tenantAutoLockMinutes: 1440,
      requireVaultTimeoutLogout: true,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));

    await loadBackground();
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({
        hasToken: false,
        tenantAutoLockMinutes: null,
        requireVaultTimeoutLogout: null,
      }),
    );
  });

  it("does not refresh the token on a 401 while the token is far from expiry", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-401-far",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: false,
      status: 401,
      json: async () => ({ error: "UNAUTHORIZED" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await vi.waitFor(() =>
      expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-401-far")).toBeGreaterThan(0),
    );
    await new Promise((r) => setTimeout(r, 20)); // let a (wrong) refresh, if any, be issued

    // A generic 401 (e.g. a rejected proof) is not fixable by rotating the token.
    expect(callsWith(fetchMock, EXT_API_PATH.EXTENSION_TOKEN_REFRESH, "tok-401-far")).toBe(0);
  });

  it("never sends a restored token that has no recorded issuer", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-no-issuer",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
    });
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    // The token is held (hydrated) but no request carries it. This pins the
    // outcome, not one guard: tokenServerUrl's early null-issuer refusal and
    // swFetchWithExpiryRetry's pre-send issuer recheck each refuse it on their
    // own (defence in depth), so removing either alone keeps this green.
    expect(await sendMessage({ type: "GET_STATUS" })).toEqual(expect.objectContaining({ hasToken: true }));
    expect(await sendMessage({ type: "GET_TOKEN" })).toEqual({
      type: "GET_TOKEN",
      token: "tok-no-issuer",
      issuerUrl: null,
    });
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    await sendMessage({ type: "FETCH_PASSWORDS" });
    alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
    await new Promise((r) => setTimeout(r, 20)); // let a (wrong) request, if any, be issued

    expect(callsWith(fetchMock, "", "tok-no-issuer")).toBe(0);
  });

  it.each([
    ["revokes it at its issuer", "https://issuer.example.com", 1],
    ["revokes it nowhere when it has no recorded issuer", undefined, 0],
  ])("on a server change, a restored token %s", async (_label, issuerUrl, expectedDeletes) => {
    // The previous configured URL is never a revocation target: it may be a
    // different server than the one that issued the token. The issuer differs
    // from the default server, the reported old value and the new one, so a
    // revoke sent anywhere but the issuer is visible.
    const OLD_URL = "https://old.example.com";
    const NEW_URL = "https://new.example.com";
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    // Settings name the issuer while the session is restored (a mismatch would
    // end the connection during hydration), then the new server after the change.
    chromeMock.storage.local.get.mockResolvedValue({ serverUrl: issuerUrl ?? "https://localhost:3000", autoLockMinutes: 15 });
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-restored",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      ...(issuerUrl ? { issuerUrl } : {}),
    });
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    expect(await sendMessage({ type: "GET_STATUS" })).toEqual(expect.objectContaining({ hasToken: true }));

    chromeMock.storage.local.get.mockResolvedValue({ serverUrl: NEW_URL, autoLockMinutes: 15 });
    storageChangeHandlers[0]({ serverUrl: { oldValue: OLD_URL, newValue: NEW_URL } }, "local");
    expect(await sendMessage({ type: "GET_STATUS" })).toEqual(expect.objectContaining({ hasToken: false }));
    const deletes = () =>
      (fetchMock.mock.calls as unknown as [string, RequestInit][])
        .filter(([, init]) => init?.method === "DELETE" && bearerOf(init).includes("tok-restored"))
        .map(([url]) => String(url));
    // The token was hydrated, so the revoke path awaits only the mocked DPoP
    // signing: one macrotask drains it, and both cases wait the same.
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(deletes()).toEqual(expectedDeletes > 0 ? [`${issuerUrl}/api/extension/token`] : []);
    expect(callsWith(fetchMock, OLD_URL, "tok-restored")).toBe(0);
    expect(callsWith(fetchMock, NEW_URL, "tok-restored")).toBe(0);
  });

  it("refreshes once and retries once on a 401 when the token is near expiry", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-401-near",
      expiresAt: Date.now() + 60_000, // inside the 2-minute refresh buffer
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
        return {
          ok: true,
          json: async () => ({
            token: "tok-401-near-2",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            scope: ["passwords:read"],
            cnfJkt: STATIC_TEST_JKT,
          }),
        };
      }
      return { ok: false, status: 401, json: async () => ({ error: "UNAUTHORIZED" }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await vi.waitFor(() =>
      expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-401-near-2")).toBe(1), // the retry
    );

    expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-401-near")).toBe(2); // original + retry ("-2" contains it)
    expect(callsWith(fetchMock, EXT_API_PATH.EXTENSION_TOKEN_REFRESH, "tok-401-near")).toBe(1);
  });

  it("retries with the current token when a concurrent refresh rotated it mid-request", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-rot-old",
      expiresAt: Date.now() + 600_000, // far from expiry: only the rotation can justify a retry
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    let releaseFirstStatus!: () => void;
    const firstStatusGate = new Promise<void>((r) => { releaseFirstStatus = r; });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const bearer = bearerOf(init);
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH) && bearer.includes("tok-rot-old")) {
        return {
          ok: true,
          json: async () => ({
            token: "tok-rot-new",
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            scope: ["passwords:read"],
            cnfJkt: STATIC_TEST_JKT,
          }),
        };
      }
      if (url.includes(EXT_API_PATH.VAULT_STATUS) && bearer.includes("tok-rot-old")) {
        await firstStatusGate; // old-token request still in flight
        return { ok: false, status: 401, json: async () => ({ error: "UNAUTHORIZED" }) };
      }
      if (url.includes(EXT_API_PATH.VAULT_STATUS) && bearer.includes("tok-rot-new")) {
        return { ok: true, json: async () => ({ vaultAutoLockMinutes: 1440, requireVaultTimeoutLogout: false }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await vi.waitFor(() => expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-rot-old")).toBe(1));
    // The alarm rotates the token while the status request is in flight.
    alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
    await vi.waitFor(() =>
      expect(callsWith(fetchMock, EXT_API_PATH.EXTENSION_TOKEN_REFRESH, "tok-rot-old")).toBe(1),
    );
    await new Promise((r) => setTimeout(r, 20)); // let the refresh response be applied
    releaseFirstStatus();
    await vi.waitFor(() => expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-rot-new")).toBe(1));

    // The 401 adopted the alarm's rotation instead of refreshing again.
    expect(callsWith(fetchMock, EXT_API_PATH.EXTENSION_TOKEN_REFRESH, "tok-rot-new")).toBe(0);
    expect(callsWith(fetchMock, EXT_API_PATH.EXTENSION_TOKEN_REFRESH, "tok-rot-old")).toBe(1);
  });

  it("does not resend a request under a different connection that replaced it mid-request", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "account-a-tok",
      expiresAt: Date.now() + 600_000,
      userId: "user-a",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    let releaseFirstStatus!: () => void;
    const firstStatusGate = new Promise<void>((r) => { releaseFirstStatus = r; });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS) && bearerOf(init).includes("account-a-tok")) {
        await firstStatusGate;
        return { ok: false, status: 401, json: async () => ({ error: "UNAUTHORIZED" }) };
      }
      if (url.includes(EXT_API_PATH.VAULT_STATUS)) {
        return { ok: true, json: async () => ({ vaultAutoLockMinutes: 1440, requireVaultTimeoutLogout: false }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    // Account A's request in flight (this also proves the header capture works).
    await vi.waitFor(() => expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "account-a-tok")).toBe(1));
    // Disconnect and connect as another account before the 401 comes back.
    await sendMessage({ type: "CLEAR_TOKEN" });
    applyToken("account-b-tok", Date.now() + 600_000, STATIC_TEST_JKT);
    releaseFirstStatus();
    await new Promise((r) => setTimeout(r, 30));

    // No retry of account A's request under account B's token (applyToken
    // itself issues no status fetch).
    expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "account-b-tok")).toBe(0);
  });

  it("refreshes again after a verified unlock even when an alarm refresh was already in flight", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    let releaseFirstRefresh!: () => void;
    const firstRefreshGate = new Promise<void>((r) => { releaseFirstRefresh = r; });
    let refreshCount = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH) && bearerOf(init).includes("tok-pres")) {
        refreshCount += 1;
        if (refreshCount === 1) await firstRefreshGate; // read presence before the verify
        return {
          ok: true,
          json: async () => ({
            token: `tok-pres-${refreshCount}`,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            scope: ["passwords:read"],
            cnfJkt: STATIC_TEST_JKT,
          }),
        };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
        return { ok: true, status: 200, json: async () => ({ verified: true }) };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
        return {
          ok: true,
          json: async () => ({
            userId: "user-1",
            accountSalt: "00",
            encryptedSecretKey: "aa",
            secretKeyIv: "bb",
            secretKeyAuthTag: "cc",
            verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    await loadBackground();
    applyToken("tok-pres", Date.now() + 60_000, STATIC_TEST_JKT);

    alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH }); // in flight, gated
    await vi.waitFor(() => expect(refreshCount).toBe(1));
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" }); // verify 200 while it is in flight
    releaseFirstRefresh();

    // A fresh refresh follows the in-flight one instead of adopting its result.
    await vi.waitFor(() => expect(refreshCount).toBe(2));
  });

  it("does not refetch the tenant policy when the restored session already has it", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
      tenantAutoLockMinutes: 1440,
      requireVaultTimeoutLogout: false,
    });
    const fetchMock = vi.fn(async (_url: string) => ({ ok: false, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await new Promise((r) => setTimeout(r, 50));

    const statusCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes(EXT_API_PATH.VAULT_STATUS),
    );
    expect(statusCalls).toHaveLength(0);
  });

  it("waits for hydration before responding to GET_STATUS", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    const expiresAt = Date.now() + 600_000;
    let resolveLoad!: (value: SessionState | null) => void;
    const delayedLoad = new Promise<SessionState | null>((resolve) => {
      resolveLoad = resolve;
    });
    sessionStorageMocks.loadSession.mockReturnValueOnce(delayedLoad);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();

    const statusPromise = sendMessage({ type: "GET_STATUS" });
    resolveLoad({
      token: "hydrated-tok",
      expiresAt,
      userId: "u-1",
      vaultSecretKey: "010203",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const status = await statusPromise;

    expect(status).toEqual(
      expect.objectContaining({ hasToken: true, expiresAt, vaultUnlocked: true }),
    );
  });
});

describe("token refresh alarm", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
  });

  it("refreshes token on REFRESH_ALARM and updates state", async () => {
    const newExpiresAt = new Date(Date.now() + 900_000).toISOString();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: newExpiresAt,
              scope: ["passwords:read"],
              cnfJkt: STATIC_TEST_JKT,
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();

    // Set token and unlock vault
    applyToken("original-tok", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // Trigger refresh alarm
    const handler = alarmHandlers[0];
    handler({ name: ALARM_TOKEN_REFRESH });

    // Wait for async refresh to complete
    await new Promise((r) => setTimeout(r, 50));

    // Verify persistSession was called with the new token
    expect(sessionStorageMocks.persistSession).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "refreshed-tok",
        userId: "user-1",
      }),
    );
  });

  it("single-flight: alarm refresh and a concurrent lazy GET_TOKEN share one refresh request", async () => {
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((r) => { releaseRefresh = r; });
    const newExpiresAt = new Date(Date.now() + 900_000).toISOString();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
        await refreshGate;
        return {
          ok: true,
          json: async () => ({
            token: "refreshed-tok",
            expiresAt: newExpiresAt,
            scope: ["passwords:read"],
            cnfJkt: STATIC_TEST_JKT,
          }),
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    // Only Date is faked: the refresh must start while the token is still
    // valid, and the token must expire while that request is in flight.
    vi.useFakeTimers({ toFake: ["Date"] });
    let res: { token: string | null };
    try {
      const start = new Date("2026-01-01T00:00:00Z").getTime();
      vi.setSystemTime(start);
      applyToken("original-tok", start + 1_000, STATIC_TEST_JKT);

      alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
      await new Promise((r) => setTimeout(r, 20));
      vi.setSystemTime(start + 2_000); // expired mid-flight → lazy branch
      const tokenPromise = sendMessage({ type: "GET_TOKEN" });
      await new Promise((r) => setTimeout(r, 20));
      releaseRefresh();
      res = (await tokenPromise) as { token: string | null };
    } finally {
      vi.useRealTimers();
    }

    const refreshCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
    );
    expect(refreshCalls).toHaveLength(1);
    // The lazy check must see the renewed token, not clear the one being renewed.
    expect(res.token).toBe("refreshed-tok");
  });

  it("clears token when server rejects refresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: false,
            status: 401,
            json: async () => ({ error: "UNAUTHORIZED" }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();

    applyToken("tok", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // Trigger refresh alarm
    const handler = alarmHandlers[0];
    handler({ name: ALARM_TOKEN_REFRESH });

    await new Promise((r) => setTimeout(r, 50));

    // Token should be cleared
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ hasToken: false })
    );
  });

  it("retries on transient server error (500) instead of clearing token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: "INTERNAL_SERVER_ERROR" }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();

    applyToken("tok", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    chromeMock?.alarms.create.mockClear();

    const handler = alarmHandlers[0];
    handler({ name: ALARM_TOKEN_REFRESH });

    await new Promise((r) => setTimeout(r, 50));

    // Token should still be valid (not cleared on transient error)
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ hasToken: true })
    );

    // Should schedule a retry alarm with an absolute `when` time
    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_TOKEN_REFRESH,
      expect.objectContaining({ when: expect.any(Number) })
    );
  });

  it("retries on rate limit (429) instead of clearing token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: false,
            status: 429,
            json: async () => ({ error: "TOO_MANY_REQUESTS" }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();

    applyToken("tok", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    chromeMock?.alarms.create.mockClear();

    const handler = alarmHandlers[0];
    handler({ name: ALARM_TOKEN_REFRESH });

    await new Promise((r) => setTimeout(r, 50));

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ hasToken: true }));

    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_TOKEN_REFRESH,
      expect.objectContaining({ when: expect.any(Number) })
    );
  });

  it("retries on network error if TTL remains", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          throw new Error("Failed to fetch");
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      })
    );

    await loadBackground();

    applyToken("tok", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // Clear create calls from the token-set step so we can check the retry
    chromeMock?.alarms.create.mockClear();

    const handler = alarmHandlers[0];
    handler({ name: ALARM_TOKEN_REFRESH });

    await new Promise((r) => setTimeout(r, 50));

    // Token should still be valid
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ hasToken: true })
    );

    // Should schedule a retry alarm with an absolute `when` time
    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_TOKEN_REFRESH,
      expect.objectContaining({ when: expect.any(Number) })
    );
  });
});

describe("hydration edge cases", () => {
  it("restores vault auto-lock alarm during hydration when vault key is present", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    const expiresAt = Date.now() + 600_000;
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "hydrated-tok",
      expiresAt,
      userId: "u-1",
      vaultSecretKey: "010203",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();
    // Wait for hydration to complete
    await sendMessage({ type: "GET_STATUS" });

    expect(chromeMock.alarms.create).toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.objectContaining({ delayInMinutes: 15 }),
    );
  });

  it("does not hang when storage.session.get rejects", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    chromeMock.storage.session.get.mockRejectedValue(new Error("storage unavailable"));

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();

    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({ hasToken: false, vaultUnlocked: false }),
    );
  });
});

describe("failsafe responses", () => {

  it("returns type-safe failsafe for FETCH_PASSWORDS on unexpected error", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            // json() throws to simulate an unexpected error inside handleMessage
            json: async () => { throw new Error("simulated JSON crash"); },
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    await loadBackground();

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const res = await sendMessage({ type: "FETCH_PASSWORDS" });
    // Promise.allSettled gracefully handles partial failures — returns empty entries
    expect(res).toEqual(
      expect.objectContaining({
        type: "FETCH_PASSWORDS",
        entries: [],
      }),
    );
  });

  it("returns PASSKEY_GET_MATCHES failsafe response when vault is locked", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();
    // Vault is locked (no token, no UNLOCK_VAULT) — handler returns the locked-state response.
    // senderUrl must match rpId for the auth check to pass and reach the vault-locked path.
    const res = await sendMessageWithSender(
      { type: "PASSKEY_GET_MATCHES", rpId: "example.com" },
      { frameId: 0, url: "https://example.com/login", tab: { url: "https://example.com/login" } },
    );

    expect(res).toEqual({ type: "PASSKEY_GET_MATCHES", entries: [], vaultLocked: true });
  });

  it("returns PASSKEY_SIGN_ASSERTION failsafe response when vault is locked", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();
    // Vault is locked — VAULT_LOCKED is the expected locked-state error
    const res = await sendMessage({
      type: "PASSKEY_SIGN_ASSERTION",
      entryId: "entry-1",
      clientDataJSON: JSON.stringify({ type: "webauthn.get", challenge: "abc" }),
    });

    expect(res).toEqual({ type: "PASSKEY_SIGN_ASSERTION", ok: false, error: "VAULT_LOCKED" });
  });

  it("returns PASSKEY_CREATE_CREDENTIAL failsafe response when vault is locked", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();
    // Vault is locked — VAULT_LOCKED is the expected locked-state error
    const res = await sendMessageWithSender({
      type: "PASSKEY_CREATE_CREDENTIAL",
      rpId: "example.com",
      rpName: "Example",
      userId: "user-handle",
      userName: "alice",
      userDisplayName: "Alice",
      excludeCredentialIds: [],
      clientDataJSON: JSON.stringify({ type: "webauthn.create", challenge: "xyz" }),
    }, { frameId: 0 });

    expect(res).toEqual({ type: "PASSKEY_CREATE_CREDENTIAL", ok: false, error: "VAULT_LOCKED" });
  });

  it("returns PASSKEY_GET_MATCHES vault-locked when no encryption key", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();

    const handler = messageHandlers[0];

    // senderUrl must match rpId for the auth check to pass and reach the vault-locked path
    const res = await new Promise((resolve) => {
      handler(
        { type: "PASSKEY_GET_MATCHES", rpId: "example.com" },
        { frameId: 0, url: "https://example.com/login", tab: { url: "https://example.com/login" } },
        (resp) => resolve(resp),
      );
    });

    expect(res).toEqual({ type: "PASSKEY_GET_MATCHES", entries: [], vaultLocked: true });
  });

  it("returns PASSKEY_SIGN_ASSERTION vault-locked when no encryption key", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();

    const handler = messageHandlers[0];

    const res = await new Promise((resolve) => {
      handler(
        {
          type: "PASSKEY_SIGN_ASSERTION",
          entryId: "entry-1",
          clientDataJSON: JSON.stringify({ type: "webauthn.get", challenge: "abc" }),
        },
        {},
        (resp) => resolve(resp),
      );
    });

    expect(res).toMatchObject({ type: "PASSKEY_SIGN_ASSERTION", ok: false });
    expect(typeof (res as { error?: string }).error).toBe("string");
  });

  it("returns PASSKEY_CREATE_CREDENTIAL vault-locked when no encryption key", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => ({}) })),
    );

    await loadBackground();

    const handler = messageHandlers[0];

    const res = await new Promise((resolve) => {
      handler(
        {
          type: "PASSKEY_CREATE_CREDENTIAL",
          rpId: "example.com",
          rpName: "Example",
          userId: "user-handle",
          userName: "alice",
          userDisplayName: "Alice",
          excludeCredentialIds: [],
          clientDataJSON: JSON.stringify({ type: "webauthn.create", challenge: "xyz" }),
        },
        { frameId: 0 },
        (resp) => resolve(resp),
      );
    });

    expect(res).toMatchObject({ type: "PASSKEY_CREATE_CREDENTIAL", ok: false });
    expect(typeof (res as { error?: string }).error).toBe("string");
  });
});

describe("CHECK_PENDING_SAVE host validation", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [
              {
                id: "pw-1",
                encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
                entryType: EXT_ENTRY_TYPE.LOGIN,
                aadVersion: 1,
              },
            ],
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    await loadBackground();

    // Unlock vault
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
  });

  async function createPendingSave(tabId: number, host: string): Promise<void> {
    // Send LOGIN_DETECTED from a URL that won't match cached entries
    // (cached entries have urlHost: "example.com" from decryptData mock).
    // Use a unique host so handleLoginDetected returns action: "save".
    // _sender.url (frame origin) drives the frameHost binding.
    const sender = {
      tab: { id: tabId, url: `https://${host}/login` },
      url: `https://${host}/login`,
    };
    await sendMessageWithSender(
      { type: "LOGIN_DETECTED", url: `https://${host}/login`, username: "alice", password: "pw" },
      sender,
    );
  }

  // A login submitted in a cross-origin subframe is matched and saved under
  // that frame's own host: the embedding site's entries (id, title) are never
  // offered to it.
  it("matches a cross-origin subframe's login against its own host, not the top tab's", async () => {
    const top = "https://example.com/login";
    const login = { type: "LOGIN_DETECTED", url: top, username: "alice", password: "pw" };

    const framed = await sendMessageWithSender(login, {
      frameId: 3,
      url: "https://evil.test/frame",
      origin: "https://evil.test",
      tab: { id: 43, url: top },
    });
    expect(framed).toEqual({ type: "LOGIN_DETECTED", action: "save", existingEntryId: undefined, existingTitle: undefined });

    // Positive control: from the top frame the same login finds the
    // example.com entry ("save" is offered only when nothing matches; the
    // comparison against its blob ends in "none" under this suite's mocks).
    const topRes = await sendMessageWithSender(login, { frameId: 0, url: top, tab: { id: 44, url: top } });
    expect(topRes).toEqual(expect.objectContaining({ action: "none" }));
  });

  it("returns pending data when sender frame origin matches", async () => {
    await createPendingSave(42, "nomatch.test");

    const res = await sendMessageWithSender(
      { type: "CHECK_PENDING_SAVE" },
      { tab: { id: 42, url: "https://nomatch.test/dashboard" }, url: "https://nomatch.test/dashboard" },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "CHECK_PENDING_SAVE",
        action: "save",
        host: "nomatch.test",
        username: "alice",
        password: "pw",
      }),
    );
  });

  it("returns 'none' when sender frame origin does not match", async () => {
    await createPendingSave(42, "nomatch.test");

    const res = await sendMessageWithSender(
      { type: "CHECK_PENDING_SAVE" },
      { tab: { id: 42, url: "https://evil.com/phishing" }, url: "https://evil.com/phishing" },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "CHECK_PENDING_SAVE",
        action: "none",
      }),
    );
  });

  it("does NOT release the pending credential to a cross-origin subframe of the same tab", async () => {
    // Top frame (nomatch.test) submitted the login; a malicious subframe
    // (attacker.example) in the same tab polls. The top-tab URL would match,
    // but the frame origin must not — and the legit pending must survive so the
    // real top frame can still pull it.
    await createPendingSave(42, "nomatch.test");

    const subframeRes = await sendMessageWithSender(
      { type: "CHECK_PENDING_SAVE" },
      { tab: { id: 42, url: "https://nomatch.test/dashboard" }, url: "https://attacker.example/iframe" },
    );
    expect(subframeRes).toEqual(
      expect.objectContaining({ type: "CHECK_PENDING_SAVE", action: "none" }),
    );

    // The legit top frame can still retrieve it (subframe poll did not consume it).
    const topRes = await sendMessageWithSender(
      { type: "CHECK_PENDING_SAVE" },
      { tab: { id: 42, url: "https://nomatch.test/dashboard" }, url: "https://nomatch.test/dashboard" },
    );
    expect(topRes).toEqual(
      expect.objectContaining({
        type: "CHECK_PENDING_SAVE",
        action: "save",
        password: "pw",
      }),
    );
  });

  // The pending password is bound to the submitting frame's exact origin: a
  // subdomain, another port or another scheme of the same host is a different
  // origin, and its frame (content scripts run in all frames) must not pull it.
  for (const [what, url] of [
    ["a subdomain of the login host", "https://evil.nomatch.test/frame"],
    ["another port of the login host", "https://nomatch.test:8443/frame"],
    ["the login host over http", "http://nomatch.test/frame"],
  ]) {
    it(`does NOT release the pending credential to ${what}, and keeps it for the submitting origin`, async () => {
      await createPendingSave(42, "nomatch.test");

      const res = await sendMessageWithSender(
        { type: "CHECK_PENDING_SAVE" },
        { tab: { id: 42, url: "https://nomatch.test/dashboard" }, url },
      );
      expect(res).toEqual(expect.objectContaining({ type: "CHECK_PENDING_SAVE", action: "none" }));
      expect(res).not.toHaveProperty("password");

      const legit = await sendMessageWithSender(
        { type: "CHECK_PENDING_SAVE" },
        { tab: { id: 42, url: "https://nomatch.test/dashboard" }, url: "https://nomatch.test/dashboard" },
      );
      expect(legit).toEqual(expect.objectContaining({ action: "save", password: "pw" }));
    });
  }

  it("returns 'none' when sender frame has no URL", async () => {
    await createPendingSave(42, "nomatch.test");

    const res = await sendMessageWithSender(
      { type: "CHECK_PENDING_SAVE" },
      { tab: { id: 42 } },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "CHECK_PENDING_SAVE",
        action: "none",
      }),
    );
  });

  it("returns 'none' when sender has no tab", async () => {
    await createPendingSave(42, "nomatch.test");

    const res = await sendMessageWithSender(
      { type: "CHECK_PENDING_SAVE" },
      {},
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "CHECK_PENDING_SAVE",
        action: "none",
      }),
    );
  });
});

describe("LOGIN_DETECTED suppresses on own app", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [
              {
                id: "pw-1",
                encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
                entryType: EXT_ENTRY_TYPE.LOGIN,
                aadVersion: 1,
              },
            ],
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    await loadBackground();

    // Unlock vault
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
  });

  it("returns action 'none' when login is detected on own app pages", async () => {
    const res = await sendMessageWithSender(
      { type: "LOGIN_DETECTED", url: "https://localhost:3000/ja/auth/signin", username: "user", password: "pass" },
      { frameId: 0, url: "https://localhost:3000/ja/auth/signin", tab: { id: 99, url: "https://localhost:3000/ja/auth/signin" } },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "LOGIN_DETECTED",
        action: "none",
      }),
    );
  });

  it("does not suppress login on non-app URLs", async () => {
    const res = await sendMessageWithSender(
      { type: "LOGIN_DETECTED", url: "https://external-site.com/login", username: "user", password: "pass" },
      { tab: { id: 100, url: "https://external-site.com/login" }, url: "https://external-site.com/login" },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "LOGIN_DETECTED",
        action: "save",
      }),
    );
  });

  it("rejects SAVE_LOGIN from own app pages", async () => {
    const res = await sendMessageWithSender(
      { type: "SAVE_LOGIN", username: "user", password: "pass" },
      { frameId: 0, url: "https://localhost:3000/ja/auth/signin", tab: { id: 101, url: "https://localhost:3000/ja/auth/signin" } },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "SAVE_LOGIN",
        ok: false,
        error: "OWN_APP",
      }),
    );
  });

  it("rejects UPDATE_LOGIN from own app pages", async () => {
    const res = await sendMessageWithSender(
      { type: "UPDATE_LOGIN", entryId: "pw-1", password: "new-pass" },
      { frameId: 0, url: "https://localhost:3000/ja/dashboard", tab: { id: 102, url: "https://localhost:3000/ja/dashboard" } },
    );

    expect(res).toEqual(
      expect.objectContaining({
        type: "UPDATE_LOGIN",
        ok: false,
        error: "OWN_APP",
      }),
    );
  });
});

describe("PASSKEY handlers suppress on own app", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [
              {
                id: "pw-1",
                encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
                entryType: EXT_ENTRY_TYPE.LOGIN,
                aadVersion: 1,
              },
            ],
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    await loadBackground();

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
  });

  it("returns suppressed for PASSKEY_GET_MATCHES on own app", async () => {
    const res = await sendMessageWithSender(
      { type: "PASSKEY_GET_MATCHES", rpId: "localhost" },
      { frameId: 0, url: "https://localhost:3000/ja/dashboard/settings/auth/passkey", tab: { id: 200, url: "https://localhost:3000/ja/dashboard/settings/auth/passkey" } },
    );
    expect(res).toEqual(
      expect.objectContaining({
        type: "PASSKEY_GET_MATCHES",
        entries: [],
        suppressed: true,
      }),
    );
  });

  it("returns suppressed for PASSKEY_CHECK_DUPLICATE on own app", async () => {
    const res = await sendMessageWithSender(
      { type: "PASSKEY_CHECK_DUPLICATE", rpId: "localhost", userName: "user@example.com" },
      { frameId: 0, url: "https://localhost:3000/ja/dashboard/settings/auth/passkey", tab: { id: 201, url: "https://localhost:3000/ja/dashboard/settings/auth/passkey" } },
    );
    expect(res).toEqual(
      expect.objectContaining({
        type: "PASSKEY_CHECK_DUPLICATE",
        entries: [],
        suppressed: true,
      }),
    );
  });

  it("does not suppress PASSKEY_GET_MATCHES on external URLs", async () => {
    const res = await sendMessageWithSender(
      { type: "PASSKEY_GET_MATCHES", rpId: "external.com" },
      { frameId: 0, url: "https://external.com/login", tab: { id: 202, url: "https://external.com/login" } },
    );
    expect(res).not.toHaveProperty("suppressed", true);
  });

  it("returns suppressed for PASSKEY_CREATE_CREDENTIAL on own app", async () => {
    const res = await sendMessageWithSender(
      {
        type: "PASSKEY_CREATE_CREDENTIAL",
        rpId: "localhost",
        rpName: "passwd-sso",
        userId: "dXNlci0x",
        userName: "user@example.com",
        userDisplayName: "User",
        excludeCredentialIds: [],
        clientDataJSON: "{}",
      },
      { frameId: 0, url: "https://localhost:3000/ja/dashboard/settings/auth/passkey", tab: { id: 203, url: "https://localhost:3000/ja/dashboard/settings/auth/passkey" } },
    );
    expect(res).toEqual(
      expect.objectContaining({
        type: "PASSKEY_CREATE_CREDENTIAL",
        ok: false,
        suppressed: true,
      }),
    );
  });

  // The WebAuthn bridge runs in every frame: a passkey request is authorized
  // against the requesting frame's own URL, never the top tab's.
  describe("cross-origin subframe", () => {
    const top = "https://external.com/login";
    const topFrame = { frameId: 0, url: top, origin: "https://external.com", tab: { id: 210, url: top } };
    const evilFrame = {
      frameId: 4,
      url: "https://evil.test/frame",
      origin: "https://evil.test",
      tab: { id: 210, url: top },
    };
    const signFor = (origin: string) => ({
      type: "PASSKEY_SIGN_ASSERTION",
      entryId: "pw-1",
      clientDataJSON: JSON.stringify({ type: "webauthn.get", challenge: "abc", origin }),
    });
    const createFor = (origin: string) => ({
      type: "PASSKEY_CREATE_CREDENTIAL",
      rpId: "external.com",
      rpName: "External",
      userId: "dXNlci0x",
      userName: "user@external.com",
      userDisplayName: "User",
      excludeCredentialIds: [],
      clientDataJSON: JSON.stringify({ type: "webauthn.create", challenge: "abc", origin }),
    });

    it("refuses a sign request whose clientDataJSON claims the embedding site's origin", async () => {
      const res = await sendMessageWithSender(signFor("https://external.com"), evilFrame);
      expect(res).toEqual(expect.objectContaining({ ok: false, error: "SENDER_ORIGIN_MISMATCH" }));
    });

    // A subframe's ceremony would need crossOrigin: true and a verified
    // topOrigin, which the bridge cannot attest: subframes are left to the
    // browser's own authenticator, even for their own origin.
    it("refuses a subframe's sign request for its own origin", async () => {
      const res = await sendMessageWithSender(signFor("https://evil.test"), evilFrame);
      expect(res).toEqual(expect.objectContaining({ ok: false, error: "SENDER_ORIGIN_MISMATCH" }));
    });

    it("suppresses a subframe's passkey list for its own rpId", async () => {
      const res = await sendMessageWithSender({ type: "PASSKEY_GET_MATCHES", rpId: "evil.test" }, evilFrame);
      expect(res).toEqual(expect.objectContaining({ entries: [], suppressed: true }));
    });

    it("suppresses a subframe's duplicate check for its own rpId", async () => {
      const res = await sendMessageWithSender(
        { type: "PASSKEY_CHECK_DUPLICATE", rpId: "evil.test", userName: "user@evil.test" },
        evilFrame,
      );
      expect(res).toEqual(expect.objectContaining({ entries: [], suppressed: true }));
    });

    it("suppresses a subframe's registration for its own rpId", async () => {
      const res = await sendMessageWithSender(
        { ...createFor("https://evil.test"), rpId: "evil.test" },
        evilFrame,
      );
      expect(res).toEqual(expect.objectContaining({ ok: false, suppressed: true }));
    });

    it("positive control: the top frame's passkey list is not suppressed", async () => {
      const res = await sendMessageWithSender({ type: "PASSKEY_GET_MATCHES", rpId: "external.com" }, topFrame);
      expect(res).not.toHaveProperty("suppressed", true);
    });

    it("positive control: the top frame's identical sign request passes the origin check", async () => {
      const res = await sendMessageWithSender(signFor("https://external.com"), topFrame);
      expect(res).toEqual(expect.objectContaining({ ok: false }));
      expect(res).not.toHaveProperty("error", "INVALID_CLIENT_DATA");
    });

    it("refuses to register a passkey for the embedding site's rpId", async () => {
      const res = await sendMessageWithSender(createFor("https://external.com"), evilFrame);
      expect(res).toEqual(expect.objectContaining({ ok: false, suppressed: true }));
    });

    it("positive control: the top frame's identical create request passes the rpId check", async () => {
      const res = await sendMessageWithSender(createFor("https://external.com"), topFrame);
      expect(res).not.toHaveProperty("error", "SENDER_ORIGIN_MISMATCH");
      expect(res).not.toHaveProperty("error", "INVALID_CLIENT_DATA");
    });
  });
});

describe("tab event badge updates", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    // Restore crypto mocks cleared by vi.clearAllMocks()
    cryptoMocks.deriveWrappingKey.mockResolvedValue("wrap-key");
    cryptoMocks.unwrapSecretKey.mockResolvedValue(new Uint8Array([1, 2, 3]));
    cryptoMocks.deriveEncryptionKey.mockResolvedValue("enc-key");
    cryptoMocks.verifyKey.mockResolvedValue(true);
    cryptoMocks.decryptData.mockResolvedValue(
      JSON.stringify({ title: "Example", username: "alice", urlHost: "example.com" }),
    );
    cryptoMocks.buildPersonalEntryAAD.mockReturnValue(new Uint8Array([1, 2]));
    cryptoMocks.hexDecode.mockReturnValue(new Uint8Array([0, 1]));
    chromeMock = installChromeMock();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [
              {
                id: "pw-1",
                encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
                entryType: EXT_ENTRY_TYPE.LOGIN,
                aadVersion: 1,
              },
            ],
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );

    await loadBackground();

    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    // Populate cache by fetching entries
    await sendMessage({ type: "FETCH_PASSWORDS" });
    // Wait for fire-and-forget badge update triggered by FETCH_PASSWORDS to settle,
    // then clear mock call history so tests start with a clean slate.
    await new Promise((r) => setTimeout(r, 50));
    chromeMock?.action.setBadgeText.mockClear();
    chromeMock?.action.setBadgeBackgroundColor.mockClear();
  });

  it("updates badge on tab activation", async () => {
    // tabs.get returns the tab info for the activated tab
    chromeMock!.tabs.get.mockResolvedValueOnce({ id: 42, url: "https://github.com" });

    const handler = tabActivatedHandlers[0];
    handler({ tabId: 42, windowId: 1 });

    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "", tabId: 42 });
    });
  });

  it("clears badge on tab navigation loading", async () => {
    const handler = tabUpdatedHandlers[0];
    handler(55, { status: "loading" }, { id: 55, url: "https://new-site.com" });

    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "", tabId: 55 });
    });
  });

  it("shows match count and blue badge for matching tab", async () => {
    // Cached entries have urlHost "example.com" — navigate to matching site
    const handler = tabUpdatedHandlers[0];
    handler(55, { status: "complete" }, { id: 55, url: "https://example.com/login" });

    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "1", tabId: 55 });
      expect(chromeMock?.action.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: "#3B82F6", tabId: 55 });
    });
  });

  it("shows empty badge for non-matching tab", async () => {
    const handler = tabUpdatedHandlers[0];
    handler(55, { status: "complete" }, { id: 55, url: "https://no-match-site.com" });

    await vi.waitFor(() => {
      expect(chromeMock?.action.setBadgeText).toHaveBeenCalledWith({ text: "", tabId: 55 });
    });
  });
});

// ── C2 consumer: POST /api/vault/unlock/verify ──────────────────────────
// UNLOCK_VAULT records server-side presence after local verification
// succeeds. Every non-200 outcome is a non-blocking logged warning — the
// local unlock (and hence vaultUnlocked) must never be affected.
describe("C2 consumer: unlock presence verification", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
  });

  function stubFetch(
    verifyHandler: () => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>,
  ) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return verifyHandler();
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
  }

  async function unlockAndSettle(): Promise<unknown> {
    await loadBackground();
    applyToken("t", Date.now() + 60_000, "");
    const res = await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    // recordUnlockPresence is fire-and-forget — let its microtask chain settle
    // before asserting on console.warn / GET_STATUS.
    await new Promise((r) => setTimeout(r, 50));
    return res;
  }

  it("200 → unlocked, no warning logged", async () => {
    stubFetch(async () => ({ ok: true, status: 200, json: async () => ({ verified: true }) }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const unlockRes = await unlockAndSettle();
    expect(unlockRes).toEqual({ type: "UNLOCK_VAULT", ok: true });
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    expect(warnSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });

  it("422 (AUTH_HASH_MISMATCH) → still unlocked, mismatch warning logged", async () => {
    stubFetch(async () => ({ ok: false, status: 422, json: async () => ({ error: "AUTH_HASH_MISMATCH" }) }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await unlockAndSettle();
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("vault-unlock-verify-mismatch"),
    );

    warnSpy.mockRestore();
  });

  it("401 (token/DPoP layer) → still unlocked, token-failure warning logged (not a mismatch)", async () => {
    stubFetch(async () => ({ ok: false, status: 401, json: async () => ({ error: "UNAUTHORIZED" }) }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await unlockAndSettle();
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("vault-unlock-verify-token-failure"),
    );
    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("vault-unlock-verify-mismatch"),
    );

    warnSpy.mockRestore();
  });

  it("403 ACCOUNT_LOCKED → still unlocked, account-locked warning logged", async () => {
    stubFetch(async () => ({ ok: false, status: 403, json: async () => ({ error: "ACCOUNT_LOCKED" }) }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await unlockAndSettle();
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("vault-unlock-verify-account-locked"),
    );

    warnSpy.mockRestore();
  });

  it("429 → still unlocked, rate-limited warning logged", async () => {
    stubFetch(async () => ({ ok: false, status: 429, json: async () => ({ error: "RATE_LIMITED" }) }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await unlockAndSettle();
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("vault-unlock-verify-rate-limited"),
    );

    warnSpy.mockRestore();
  });

  it("network error → still unlocked, network-error warning logged", async () => {
    stubFetch(async () => {
      throw new Error("network down");
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await unlockAndSettle();
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("vault-unlock-verify-network-error"),
    );

    warnSpy.mockRestore();
  });
});

// ── C6: inactivity auto-lock ─────────────────────────────────────────────
describe("C6 inactivity auto-lock", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    await loadBackground();
    applyToken("t", Date.now() + 3_600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    // A verified unlock triggers a token refresh; let it (and whatever alarm it
    // schedules) settle so each test starts from a clean alarm log.
    await vi.waitFor(() =>
      expect(
        (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.some(([url]) =>
          String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
        ),
      ).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 20));
    chromeMock?.alarms.create.mockClear();
  });

  it("re-arms the vault-lock alarm when a message arrives from a trusted extension page (popup/options)", async () => {
    const popupSender = { url: chrome.runtime.getURL("popup/index.html") };
    await sendMessageWithSender({ type: "GET_STATUS" }, popupSender);
    await new Promise((r) => setTimeout(r, 20));

    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.objectContaining({ delayInMinutes: 15 }),
    );
  });

  it("debounces repeated activity within 30s to a single re-arm", async () => {
    const popupSender = { url: chrome.runtime.getURL("popup/index.html") };
    await sendMessageWithSender({ type: "GET_STATUS" }, popupSender);
    await sendMessageWithSender({ type: "GET_STATUS" }, popupSender);
    await new Promise((r) => setTimeout(r, 20));

    const lockRearms = (chromeMock?.alarms.create.mock.calls ?? []).filter(
      ([name]) => name === ALARM_VAULT_LOCK,
    );
    expect(lockRearms).toHaveLength(1);
  });

  it("does not extend the alarm for a KEEPALIVE_PING from the offscreen document", async () => {
    // The offscreen document's own URL also starts with chrome.runtime.getURL(""),
    // but it pings every 25s purely to keep the SW alive — counting it would
    // mean the auto-lock alarm could never fire. KEEPALIVE_PING never calls
    // sendResponse (see the handler's no-op case), so drive it directly
    // through the raw listener instead of the response-awaiting helper.
    const offscreenSender = { url: chrome.runtime.getURL("offscreen.html") };
    messageHandlers[0]({ type: "KEEPALIVE_PING" }, offscreenSender, () => {});
    await new Promise((r) => setTimeout(r, 20));

    expect(chromeMock?.alarms.create).not.toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.anything(),
    );
  });

  it("does not extend the alarm for an untrusted content-script fill request (no userGesture)", async () => {
    // A page cannot dispatch a trusted click through the dropdown's isTrusted
    // gate, so a page-triggerable AUTOFILL_FROM_CONTENT never carries this field.
    await sendMessageWithSender(
      { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1" },
      { tab: { id: 1 }, url: "https://example.com" },
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(chromeMock?.alarms.create).not.toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.anything(),
    );
  });

  it("extends the alarm for a trusted content-script fill request (userGesture: true)", async () => {
    await sendMessageWithSender(
      { type: "AUTOFILL_FROM_CONTENT", entryId: "pw-1", userGesture: true },
      { tab: { id: 1 }, url: "https://example.com" },
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
      ALARM_VAULT_LOCK,
      expect.objectContaining({ delayInMinutes: 15 }),
    );
  });

  it("activity at t=14min re-arms past the original 15min deadline (would not lock at t=16min)", async () => {
    const start = Date.now();
    // Initial arm from beforeEach's unlock fired delayInMinutes: 15 — a real
    // browser would fire ALARM_VAULT_LOCK at start+15min if untouched.
    expect(chromeMock?.alarms.create).not.toHaveBeenCalled(); // cleared in beforeEach
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start + 14 * 60_000);
      const popupSender = { url: chrome.runtime.getURL("popup/index.html") };
      await sendMessageWithSender({ type: "GET_STATUS" }, popupSender);
      // registerActivity's async chain uses real Promise microtasks; Date is
      // faked but setTimeout is not (toFake: ["Date"]), so a real wait works.
      await new Promise((r) => setTimeout(r, 20));

      // Re-armed for another 15 minutes FROM t=14min (i.e. fires at t=29min,
      // not the original t=15min) — this is what stops a real browser from
      // locking the vault at t=15min.
      expect(chromeMock?.alarms.create).toHaveBeenCalledWith(
        ALARM_VAULT_LOCK,
        expect.objectContaining({ delayInMinutes: 15 }),
      );

      vi.setSystemTime(start + 16 * 60_000);
      const status = await sendMessage({ type: "GET_STATUS" });
      expect(status).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── C10: tenant requireVaultTimeoutLogout override ──────────────────────
describe("C10 tenant requireVaultTimeoutLogout override", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
  });

  it("logs out on ALARM_VAULT_LOCK when the tenant requires it, overriding local action = lock", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
              requireVaultTimeoutLogout: true,
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    await loadBackground();

    // Local vaultTimeoutAction stays at its default ("lock") — never toggled.
    applyToken("t", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    const status1 = await sendMessage({ type: "GET_STATUS" });
    expect(status1).toEqual(expect.objectContaining({ requireVaultTimeoutLogout: true }));

    alarmHandlers[0]({ name: ALARM_VAULT_LOCK });
    await new Promise((r) => setTimeout(r, 50));

    // LOGOUT path clears the token, not just the vault.
    const status2 = await sendMessage({ type: "GET_STATUS" });
    expect(status2).toEqual(expect.objectContaining({ hasToken: false }));
  });

  it("drops the tenant policy when a different token is applied (user/session switch)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
              vaultAutoLockMinutes: 1440,
              requireVaultTimeoutLogout: true,
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    await loadBackground();
    applyToken("t-1", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    applyToken("t-2", Date.now() + 600_000, "");
    const status = await sendMessage({ type: "GET_STATUS" });
    expect(status).toEqual(
      expect.objectContaining({
        hasToken: true,
        tenantAutoLockMinutes: null,
        requireVaultTimeoutLogout: null,
      }),
    );
  });

  it("fetches the tenant policy after a successful START_CONNECT", async () => {
    vi.doMock("../background/token-handler", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../background/token-handler")>()),
      startConnect: vi.fn(async ({ setToken }: { setToken: (t: string, e: number, j: string, i: string) => void }) => {
        setToken("new-tok", Date.now() + 600_000, STATIC_TEST_JKT, "https://localhost:3000");
        return { ok: true };
      }),
    }));
    try {
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_STATUS)) {
          return {
            ok: true,
            json: async () => ({ vaultAutoLockMinutes: 1440, requireVaultTimeoutLogout: false }),
          };
        }
        return { ok: false, json: async () => ({}) };
      });
      vi.stubGlobal("fetch", fetchMock);
      await loadBackground();

      await sendMessage({ type: "START_CONNECT" });
      await new Promise((r) => setTimeout(r, 50));

      const status = await sendMessage({ type: "GET_STATUS" });
      expect(status).toEqual(
        expect.objectContaining({ hasToken: true, tenantAutoLockMinutes: 1440 }),
      );
    } finally {
      vi.doUnmock("../background/token-handler");
    }
  });

  it("keeps the tenant policy across a lock and drops it on disconnect", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
              vaultAutoLockMinutes: 1440,
              requireVaultTimeoutLogout: true,
            }),
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    await loadBackground();
    applyToken("t", Date.now() + 600_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await sendMessage({ type: "LOCK_VAULT" });
    const locked = await sendMessage({ type: "GET_STATUS" });
    expect(locked).toEqual(
      expect.objectContaining({
        hasToken: true,
        vaultUnlocked: false,
        tenantAutoLockMinutes: 1440,
        requireVaultTimeoutLogout: true,
      }),
    );

    await sendMessage({ type: "CLEAR_TOKEN" });
    const disconnected = await sendMessage({ type: "GET_STATUS" });
    expect(disconnected).toEqual(
      expect.objectContaining({
        hasToken: false,
        tenantAutoLockMinutes: null,
        requireVaultTimeoutLogout: null,
      }),
    );
  });
});


// ── C5: extension-page-only messages are refused from any content sender ──
//
// Table-driven over EXTENSION_PAGE_ONLY_MESSAGES itself (not a hand-copied
// list), so a message added to that set without ever being exercised here
// still gets a deny + allow row automatically.
describe("C5 sender gate: EXTENSION_PAGE_ONLY_MESSAGES refused from content senders", () => {
  const POPUP_ORIGIN = "https://example.com";

  // The real handler's response for each gated type when the vault is
  // unlocked (built once per test from a fresh module instance). Used only to
  // prove the allow-row response is NOT the failsafe shape below.
  const FAILSAFE_RESPONSE: Record<string, unknown> = {
    [EXT_MSG.AUTOFILL]: { type: EXT_MSG.AUTOFILL, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.AUTOFILL_CREDIT_CARD]: { type: EXT_MSG.AUTOFILL_CREDIT_CARD, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.AUTOFILL_IDENTITY]: { type: EXT_MSG.AUTOFILL_IDENTITY, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.CLEAR_TOKEN]: { type: EXT_MSG.CLEAR_TOKEN, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.COPY_PASSWORD]: { type: EXT_MSG.COPY_PASSWORD, password: null, error: "INTERNAL_ERROR" },
    [EXT_MSG.COPY_TOTP]: { type: EXT_MSG.COPY_TOTP, code: null, error: "INTERNAL_ERROR" },
    [EXT_MSG.FETCH_PASSWORDS]: { type: EXT_MSG.FETCH_PASSWORDS, entries: null, error: "INTERNAL_ERROR" },
    [EXT_MSG.GET_STATUS]: { type: EXT_MSG.GET_STATUS, hasToken: false, expiresAt: null, vaultUnlocked: false },
    [EXT_MSG.GET_TOKEN]: { type: EXT_MSG.GET_TOKEN, token: null, issuerUrl: null },
    [EXT_MSG.HTTP_AUTH_PROMPT_DECIDE]: { type: EXT_MSG.HTTP_AUTH_PROMPT_DECIDE, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.HTTP_AUTH_PROMPT_GET]: { type: EXT_MSG.HTTP_AUTH_PROMPT_GET, prompt: null, error: "INTERNAL_ERROR" },
    [EXT_MSG.HTTP_AUTH_REGISTER]: { type: EXT_MSG.HTTP_AUTH_REGISTER, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.HTTP_AUTH_REMOVE]: { type: EXT_MSG.HTTP_AUTH_REMOVE, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.LOCK_VAULT]: { type: EXT_MSG.LOCK_VAULT, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.RESET_DPOP_KEY]: { type: EXT_MSG.RESET_DPOP_KEY, ok: false, error: "INTERNAL_ERROR" },
    [EXT_MSG.UNLOCK_VAULT]: { type: EXT_MSG.UNLOCK_VAULT, ok: false, error: "INTERNAL_ERROR" },
  };

  /** Minimal, type-valid message for each gated type. */
  function buildMessage(type: string): Record<string, unknown> {
    switch (type) {
      case EXT_MSG.AUTOFILL:
      case EXT_MSG.AUTOFILL_CREDIT_CARD:
      case EXT_MSG.AUTOFILL_IDENTITY:
        return { type, entryId: "pw-1", tabId: 1, expectedOrigin: POPUP_ORIGIN };
      case EXT_MSG.COPY_PASSWORD:
      case EXT_MSG.COPY_TOTP:
        return { type, entryId: "pw-1" };
      case EXT_MSG.UNLOCK_VAULT:
        return { type, passphrase: "pw" };
      case EXT_MSG.HTTP_AUTH_REGISTER:
        return { type, origin: "https://example.com", entryId: "pw-1" };
      case EXT_MSG.HTTP_AUTH_REMOVE:
        // A malformed origin: the real handler answers INVALID_URL, the failsafe INTERNAL_ERROR.
        return { type, origin: "not-an-origin" };
      case EXT_MSG.HTTP_AUTH_PROMPT_GET:
        return { type, promptId: "no-such-prompt" };
      case EXT_MSG.HTTP_AUTH_PROMPT_DECIDE:
        return { type, promptId: "no-such-prompt", decision: "send" };
      default:
        return { type };
    }
  }

  function evilContentSender(): { url: string; tab: { id: number; url: string } } {
    return { url: "https://evil.example/", tab: { id: 1, url: "https://evil.example/" } };
  }

  function optionsPageSender(): { url: string; tab: { id: number; url: string } } {
    return {
      url: chrome.runtime.getURL("src/options/index.html"),
      tab: { id: 9, url: "chrome-extension://test-extension-id/src/options/index.html" },
    };
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(PASSWORD_BY_ID_PREFIX)) {
          return {
            ok: true,
            json: async () => ({
              id: "pw-1",
              encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
              encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
              entryType: EXT_ENTRY_TYPE.LOGIN,
              aadVersion: 1,
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return { ok: true, json: async () => [] };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    await loadBackground();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    setDecryptedPlaintext("aa", JSON.stringify({ password: "secret", username: "alice" }));
    setDecryptedPlaintext("11", JSON.stringify({ username: "alice", urlHost: "example.com" }));
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockClear();
    chromeMock!.tabs.sendMessage.mockClear();
    chromeMock!.scripting.executeScript.mockClear();
    sessionStorageMocks.persistSession.mockClear();
    dpopKeyMocks.resetInMemoryKeyCache.mockClear();
  });

  for (const type of EXTENSION_PAGE_ONLY_MESSAGES) {
    // KEEPALIVE_PING has its own dedicated tests below: its allow row never
    // calls sendResponse at all, which this generic loop (built around
    // `sendMessage`'s response-awaiting promise) cannot express without
    // hanging.
    if (type === EXT_MSG.KEEPALIVE_PING) continue;

    it(`denies ${type} from a content sender: failsafe response, no side effect`, async () => {
      const res = await sendMessageWithSender(buildMessage(type), evilContentSender());

      expect(res).toEqual(FAILSAFE_RESPONSE[type]);
      const dataCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([url]) => !String(url).includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH),
      );
      expect(dataCalls).toHaveLength(0);
      expect(chromeMock?.tabs.sendMessage).not.toHaveBeenCalled();
      expect(chromeMock?.scripting.executeScript).not.toHaveBeenCalled();
      expect(sessionStorageMocks.persistSession).not.toHaveBeenCalled();
      if (type === EXT_MSG.RESET_DPOP_KEY) {
        expect(dpopKeyMocks.resetInMemoryKeyCache).not.toHaveBeenCalled();
      }
    });

    it(`allows ${type} from the popup sender (real handler runs, not the failsafe)`, async () => {
      const res = await sendMessage(buildMessage(type));
      expect(res).not.toEqual(FAILSAFE_RESPONSE[type]);
    });

    it(`allows ${type} from the options-page sender with tab set (real handler runs, not the failsafe)`, async () => {
      const res = await sendMessageWithSender(buildMessage(type), optionsPageSender());
      expect(res).not.toEqual(FAILSAFE_RESPONSE[type]);
    });
  }

  // KEEPALIVE_PING's real handler is a no-op that never calls sendResponse at
  // all (it only needs to keep the SW alive) — the opposite shape of its
  // deny row, which DOES get a response (the generic failsafe default
  // branch). The generic allow assertion above would hang waiting for a
  // response that never arrives, so this is asserted on its own.
  it("denies KEEPALIVE_PING from a content sender: failsafe response", async () => {
    const res = await sendMessageWithSender({ type: EXT_MSG.KEEPALIVE_PING }, evilContentSender());
    expect(res).toEqual({ type: EXT_MSG.KEEPALIVE_PING, ok: false, error: "INTERNAL_ERROR" });
  });

  it("allows KEEPALIVE_PING from the popup sender: no sendResponse call at all (today's no-op)", async () => {
    const keepaliveResponses: unknown[] = [];
    messageHandlers[0](
      { type: EXT_MSG.KEEPALIVE_PING },
      { url: chrome.runtime.getURL("popup/index.html") },
      (response: unknown) => keepaliveResponses.push(response),
    );
    // Control: a message dispatched after it passes the same hydration await
    // and then does more work before answering. Once it has answered, the
    // KEEPALIVE_PING handler has run to completion, so its silence is real.
    const status = await sendMessage({ type: EXT_MSG.GET_STATUS });
    expect(status).toEqual(expect.objectContaining({ type: EXT_MSG.GET_STATUS }));
    expect(keepaliveResponses).toEqual([]);
  });

  // A CONTENT_ALLOWED_MESSAGES member must NOT be refused by the gate: it is
  // processed by its real handler even from a content sender.
  it("does not refuse a CONTENT_ALLOWED_MESSAGES member (CHECK_PENDING_SAVE) from a content sender", async () => {
    expect(CONTENT_ALLOWED_MESSAGES.has(EXT_MSG.CHECK_PENDING_SAVE as never)).toBe(true);
    const sender = {
      tab: { id: 55, url: "https://nomatch.test/login" },
      url: "https://nomatch.test/login",
    };
    await sendMessageWithSender(
      { type: EXT_MSG.LOGIN_DETECTED, url: "https://nomatch.test/login", username: "alice", password: "s3cret" },
      sender,
    );
    const res = await sendMessageWithSender({ type: EXT_MSG.CHECK_PENDING_SAVE }, sender);
    // The gate would have answered with the failsafe `{ action: "none" }` —
    // identical to a legitimate "nothing pending" response — so the
    // distinguishing proof is that the just-created pending save IS returned.
    expect(res).toEqual(
      expect.objectContaining({ type: EXT_MSG.CHECK_PENDING_SAVE, action: "save", password: "s3cret" }),
    );
  });
});

// ── C6: the save-banner push is pinned at delivery time, not at `complete` ──
describe("C6 save-banner push pinned at delivery time", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return {
            ok: true,
            json: async () => ({
              token: "refreshed-tok",
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
              scope: ["passwords:read", "vault:unlock-data"],
            }),
          };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
          return { ok: true, status: 200, json: async () => ({ verified: true }) };
        }
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return {
            ok: true,
            json: async () => ({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
            }),
          };
        }
        if (url.includes(EXT_API_PATH.PASSWORDS)) {
          return {
            ok: true,
            json: async () => [
              {
                id: "pw-1",
                encryptedOverview: { ciphertext: "11", iv: "22", authTag: "33" },
                entryType: EXT_ENTRY_TYPE.LOGIN,
                aadVersion: 1,
              },
            ],
          };
        }
        return { ok: false, json: async () => ({}) };
      }),
    );
    await loadBackground();
    applyToken("t", Date.now() + 60_000, "");
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
  });

  async function createPendingSave(tabId: number, host: string, password: string): Promise<void> {
    const sender = {
      tab: { id: tabId, url: `https://${host}/login` },
      url: `https://${host}/login`,
    };
    await sendMessageWithSender(
      { type: "LOGIN_DETECTED", url: `https://${host}/login`, username: "alice", password },
      sender,
    );
  }

  const pushCalls = () =>
    (chromeMock?.tabs.sendMessage.mock.calls ?? []).filter(
      (c: unknown[]) => (c[1] as { type?: string })?.type === "PSSO_SHOW_SAVE_BANNER",
    );

  it("C6 deny: a navigation inside the 500ms window leaves the probed document off-host — no push, pending deleted", async () => {
    vi.useFakeTimers();
    try {
      await createPendingSave(77, "nomatch.test", "s3cret");
      // `complete` fires while the tab is still on the submitting host, so the
      // existing complete-time check passes and the 500ms timer is scheduled.
      const handler = tabUpdatedHandlers[0];
      handler(77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });
      // Before the timer fires, the frame navigates away — the probe at
      // delivery time must catch this, not just the complete-time check.
      probeUrls = { 0: "https://other.example/redirected" };

      await vi.advanceTimersByTimeAsync(500);

      expect(pushCalls()).toEqual([]);
      // The entry is deleted on a host mismatch at delivery time (mirrors the
      // complete-time deletion for the same reason).
      const res = await sendMessageWithSender(
        { type: "CHECK_PENDING_SAVE" },
        { tab: { id: 77, url: "https://nomatch.test/dashboard" }, url: "https://nomatch.test/dashboard" },
      );
      expect(res).toEqual(expect.objectContaining({ type: "CHECK_PENDING_SAVE", action: "none" }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not push to a subdomain of the login host at complete time", async () => {
    vi.useFakeTimers();
    try {
      await createPendingSave(77, "nomatch.test", "s3cret");
      const handler = tabUpdatedHandlers[0];
      handler(77, { status: "complete" }, { id: 77, url: "https://evil.nomatch.test/landing" });
      probeUrls = { 0: "https://evil.nomatch.test/landing" };

      await vi.advanceTimersByTimeAsync(500);

      expect(pushCalls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not push when the probed document is a subdomain of the login host", async () => {
    vi.useFakeTimers();
    try {
      await createPendingSave(77, "nomatch.test", "s3cret");
      const handler = tabUpdatedHandlers[0];
      handler(77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });
      probeUrls = { 0: "https://evil.nomatch.test/landing" };

      await vi.advanceTimersByTimeAsync(500);

      expect(pushCalls()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("C6 allow: a matching probe at delivery time sends exactly once, addressed by documentId", async () => {
    vi.useFakeTimers();
    try {
      await createPendingSave(77, "nomatch.test", "s3cret");
      const handler = tabUpdatedHandlers[0];
      handler(77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });
      probeUrls = { 0: "https://nomatch.test/dashboard2" };

      await vi.advanceTimersByTimeAsync(500);

      const calls = pushCalls();
      expect(calls.length).toBe(1);
      expect(calls[0][2]).toEqual({ documentId: documentIdFor(0) });
      expect((calls[0][1] as { password?: string }).password).toBe("s3cret");
    } finally {
      vi.useRealTimers();
    }
  });

  it("C6: a probe failure at delivery time pushes nothing but keeps the pending entry for the CHECK_PENDING_SAVE pull", async () => {
    vi.useFakeTimers();
    try {
      await createPendingSave(77, "nomatch.test", "s3cret");
      const handler = tabUpdatedHandlers[0];
      handler(77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });
      // The frame 0 probe resolves to no document at all (gone).
      chromeMock!.scripting.executeScript.queueFrameAnswer(0, null);

      await vi.advanceTimersByTimeAsync(500);

      expect(pushCalls()).toEqual([]);
      // Kept: the real top frame can still pull it via CHECK_PENDING_SAVE.
      const res = await sendMessageWithSender(
        { type: "CHECK_PENDING_SAVE" },
        { tab: { id: 77, url: "https://nomatch.test/dashboard" }, url: "https://nomatch.test/dashboard" },
      );
      expect(res).toEqual(
        expect.objectContaining({ type: "CHECK_PENDING_SAVE", action: "save", password: "s3cret" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("C6: a pending entry replaced before the timer fires makes the FIRST timer push nothing", async () => {
    vi.useFakeTimers();
    try {
      await createPendingSave(77, "nomatch.test", "pw1");
      const handler = tabUpdatedHandlers[0];
      handler(77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });

      // A second LOGIN_DETECTED for the same tab replaces the pending entry
      // (and its own `complete` reschedules a second timer) before the first
      // timer's 500ms elapse.
      await createPendingSave(77, "nomatch.test", "pw2");
      handler(77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });
      probeUrls = { 0: "https://nomatch.test/dashboard2" };

      await vi.advanceTimersByTimeAsync(500);

      // Exactly one push happened (from the second, current timer), and it
      // carries the SECOND password — the stale first timer pushed nothing.
      const calls = pushCalls();
      expect(calls.length).toBe(1);
      expect((calls[0][1] as { password?: string }).password).toBe("pw2");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── #885: the vault epoch ────────────────────────────────────────────────
// Each test parks one operation at the last await before its sink (a one-shot
// hold from helpers/deferred), locks or reconnects while it is parked, releases
// it, and asserts on the sink itself: the page message, the injection, the
// clipboard write, the POST, the response, the alarm. Its positive control
// releases the same hold without the lock and sees the sink. Every held input
// (ciphertext, URL, settings read) is one only that operation uses, and every
// hold is armed after the unlock's own background work has settled.
describe("vault epoch: an operation stops at the lock it straddles (#885)", () => {
  type Fixture = { id: string; blob: string; overview: string; entryType: string };
  let fixture: Fixture;
  let fetchMock: ReturnType<typeof vi.fn>;
  // The account unlock-data answers for; a re-unlock as another user makes a
  // stale result distinguishable from the current vault's.
  let unlockUserId: string;

  const cipher = (ciphertext: string) => ({ ciphertext, iv: "22", authTag: "33" });
  const LOGIN_OVERVIEW = { title: "Example", username: "alice", urlHost: "example.com" };
  const NO_RECEIVER_ERROR = () => new Error(NO_RECEIVER);

  // The by-id record and the one-entry list both serve `next`.
  function serve(next: Fixture, blob: Record<string, unknown>, overview: Record<string, unknown>): void {
    fixture = next;
    setDecryptedPlaintext(next.blob, JSON.stringify(blob));
    setDecryptedPlaintext(next.overview, JSON.stringify(overview));
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
    // A URL-less active tab: every context-menu rebuild (after unlock, lock,
    // cache change) takes the URL-less reset path and never reads the entry
    // cache, so it can neither take a hold nor warm a cache a test needs cold.
    chromeMock.tabs.query.mockResolvedValue([{ id: 1, url: undefined }]);
    chromeMock.tabs.get.mockResolvedValue({ id: 1, url: undefined });
    // scheduleClipboardClear chains .catch on alarms.clear (the TOTP auto-copy).
    chromeMock.alarms.clear.mockResolvedValue(true);
    fixture = { id: "pw-0", blob: "e0-blob", overview: "e0-ov", entryType: EXT_ENTRY_TYPE.LOGIN };
    unlockUserId = "user-1";
    // Every refresh rotates to a new token value.
    let refreshes = 0;
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
        refreshes += 1;
        return {
          ok: true,
          json: async () => ({
            token: `refreshed-tok-${refreshes}`,
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            scope: ["passwords:read", "vault:unlock-data"],
          }),
        };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) {
        return { ok: true, status: 200, json: async () => ({ verified: true }) };
      }
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
        return {
          ok: true,
          json: async () => ({
            userId: unlockUserId,
            accountSalt: "00",
            encryptedSecretKey: "aa",
            secretKeyIv: "bb",
            secretKeyAuthTag: "cc",
            verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
          }),
        };
      }
      if (url.includes(PASSWORD_BY_ID_PREFIX)) {
        return {
          ok: true,
          json: async () => ({
            id: fixture.id,
            encryptedBlob: cipher(fixture.blob),
            encryptedOverview: cipher(fixture.overview),
            entryType: fixture.entryType,
            aadVersion: 1,
          }),
        };
      }
      if (url.includes(EXT_API_PATH.PASSWORDS)) {
        if (init?.method === "POST") {
          return { ok: true, status: 201, json: async () => ({ id: "created" }) };
        }
        return {
          ok: true,
          json: async () => [
            {
              id: fixture.id,
              encryptedOverview: cipher(fixture.overview),
              entryType: fixture.entryType,
              aadVersion: 1,
            },
          ],
        };
      }
      return { ok: false, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", fetchMock);
    await loadBackground();
  });

  const connect = (cnfJkt = "") => applyToken("t", Date.now() + 3_600_000, cnfJkt);
  const unlock = () => sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
  const lock = () => sendMessage({ type: "LOCK_VAULT" });
  const flush = () => new Promise((r) => setTimeout(r, 20));
  // What interrupts a parked operation: a lock, or a lock and a fresh unlock
  // (as another user) before the operation resumes. Only the second tells an
  // epoch check from an "is the vault unlocked now?" check — after the
  // re-unlock the vault is unlocked again, just not for this operation.
  const INTERRUPTIONS: Array<[string, () => Promise<void>]> = [
    ["a lock", async () => {
      await lock();
    }],
    ["a lock and re-unlock", async () => {
      await lock();
      unlockUserId = "user-2";
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
    }],
  ];
  const fetchCalls = (pathPart: string, method?: string) =>
    fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).includes(pathPart) &&
        (method === undefined || ((init as RequestInit | undefined)?.method ?? "GET") === method),
    ).length;

  // Connect, unlock, and let the verified unlock's token refresh and the
  // context-menu rebuild finish before a test arms a hold.
  async function unlockAndSettle(): Promise<void> {
    connect();
    expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
    await vi.waitFor(() => expect(fetchCalls(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)).toBeGreaterThan(0));
    await settleMenu();
  }

  const contentSender = (frameId: number, url = "https://example.com/login") => ({
    tab: { id: 1, url: "https://example.com/login" },
    url,
    frameId,
    documentId: documentIdFor(frameId),
  });
  const pageMessagesCarrying = (secret: string) =>
    (chromeMock!.tabs.sendMessage.mock.calls as unknown[][]).filter((c) =>
      JSON.stringify(c[1]).includes(secret),
    );
  const clipboardWrites = () =>
    (chromeMock!.runtime.sendMessage.mock.calls as unknown[][])
      .map((c) => c[0] as { type?: string; text?: string })
      .filter((m) => m?.type === "clipboard-write" && !!m.text);
  const vaultLockAlarms = () =>
    (chromeMock!.alarms.create.mock.calls as unknown[][]).filter(([name]) => name === ALARM_VAULT_LOCK);
  const keepaliveStarts = () =>
    (chromeMock!.runtime.sendMessage.mock.calls as unknown[][]).filter(
      (c) => (c[0] as { type?: string })?.type === "start-keepalive",
    );
  // startKeepalive runs fire-and-forget (after the unlock answered, or at the
  // hydrate tail); the offscreen document it creates first is its last await.
  const holdKeepaliveOffscreen = () =>
    holdNextCall(chromeMock!.offscreen.createDocument, (params: { justification?: string }) =>
      params?.justification === "Clipboard access and SW keepalive");
  const persistedSecretKeys = () =>
    sessionStorageMocks.persistSession.mock.calls
      .map((c: unknown[]) => (c[0] as SessionState).vaultSecretKey)
      .filter((k: unknown) => k !== undefined);

  // ── A1/A4: fetchFreshEntries / getCachedSnapshot / FETCH_PASSWORDS ──

  describe("FETCH_PASSWORDS (A1/A4)", () => {
    beforeEach(() => {
      serve(
        { id: "pw-a1", blob: "a1-blob", overview: "a1-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        { password: "a1-secret" },
        { ...LOGIN_OVERVIEW, title: "Stale" },
      );
    });

    it("answers VAULT_LOCKED, not entries, when the vault locks during the overview decrypt", async () => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, "a1-ov");
      const pending = sendMessage({ type: "FETCH_PASSWORDS" });
      await hold.reached;
      await lock();
      hold.release();

      expect(await pending).toEqual({ type: "FETCH_PASSWORDS", entries: null, error: "VAULT_LOCKED" });
    });

    it("positive control: the same held decrypt released without a lock answers the entries", async () => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, "a1-ov");
      const pending = sendMessage({ type: "FETCH_PASSWORDS" });
      await hold.reached;
      hold.release();

      expect(await pending).toEqual({
        type: "FETCH_PASSWORDS",
        entries: [{ id: "pw-a1", title: "Stale", username: "alice", urlHost: "example.com", entryType: EXT_ENTRY_TYPE.LOGIN }],
      });
    });

    it("never caches the stale overview for the next unlock", async () => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, "a1-ov");
      const pending = sendMessage({ type: "FETCH_PASSWORDS" });
      await hold.reached;
      await lock();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      // The server now holds a different overview; a read that hits a cache
      // the stale fetch filled would still show "Stale".
      serve(
        { id: "pw-a1", blob: "a1-blob", overview: "a1-ov-fresh", entryType: EXT_ENTRY_TYPE.LOGIN },
        { password: "a1-secret" },
        { ...LOGIN_OVERVIEW, title: "Fresh" },
      );
      hold.release();

      expect(await pending).toEqual({ type: "FETCH_PASSWORDS", entries: null, error: "VAULT_LOCKED" });
      const matches = (await sendMessageWithSender(
        { type: "GET_MATCHES_FOR_URL" },
        contentSender(0),
      )) as { entries: Array<{ title: string }> };
      expect(matches.entries.map((e) => e.title)).toEqual(["Fresh"]);
    });
  });

  // ── A10: GET_*_MATCHES_FOR_URL ──

  describe.each([
    ["GET_MATCHES_FOR_URL", EXT_ENTRY_TYPE.LOGIN],
    ["GET_CC_MATCHES_FOR_URL", EXT_ENTRY_TYPE.CREDIT_CARD],
    ["GET_IDENTITY_MATCHES_FOR_URL", EXT_ENTRY_TYPE.IDENTITY],
  ])("%s (A10)", (type, entryType) => {
    beforeEach(() => {
      serve(
        { id: "pw-a10", blob: "a10-blob", overview: `a10-ov-${type}`, entryType },
        {},
        LOGIN_OVERVIEW,
      );
    });

    it.each(INTERRUPTIONS)("answers vaultLocked: true, not an empty unlocked list, after %s mid-lookup", async (_name, interrupt) => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, `a10-ov-${type}`);
      const pending = sendMessageWithSender({ type }, contentSender(0));
      await hold.reached;
      await interrupt();
      hold.release();

      expect(await pending).toEqual({ type, entries: [], vaultLocked: true, suppressInline: false });
    });

    it("positive control: released without a lock it answers the match", async () => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, `a10-ov-${type}`);
      const pending = sendMessageWithSender({ type }, contentSender(0));
      await hold.reached;
      hold.release();

      const res = (await pending) as { entries: Array<{ id: string }>; vaultLocked: boolean };
      expect(res.vaultLocked).toBe(false);
      expect(res.entries.map((e) => e.id)).toEqual(["pw-a10"]);
    });
  });

  // ── A7 / A8: COPY_PASSWORD / COPY_TOTP ──

  describe.each([
    {
      type: "COPY_PASSWORD",
      blob: { password: "a7-secret" },
      locked: { type: "COPY_PASSWORD", password: null, error: "VAULT_LOCKED" },
      check: (res: Record<string, unknown>) => expect(res).toEqual({ type: "COPY_PASSWORD", password: "a7-secret" }),
    },
    {
      type: "COPY_TOTP",
      blob: { totp: { secret: "JBSWY3DPEHPK3PXP" } },
      locked: { type: "COPY_TOTP", code: null, error: "VAULT_LOCKED" },
      check: (res: Record<string, unknown>) => expect(res.code).toMatch(/^\d{6}$/),
    },
  ])("$type (A7/A8)", ({ type, blob, locked, check }) => {
    beforeEach(() => {
      serve(
        { id: "pw-a7", blob: `a7-blob-${type}`, overview: "a7-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        blob,
        LOGIN_OVERVIEW,
      );
    });

    it.each(INTERRUPTIONS)("answers VAULT_LOCKED with no secret after %s during the blob decrypt", async (_name, interrupt) => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, `a7-blob-${type}`);
      const pending = sendMessage({ type, entryId: "pw-a7" });
      await hold.reached;
      await interrupt();
      hold.release();

      expect(await pending).toEqual(locked);
    });

    it("positive control: released without a lock it answers the secret", async () => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, `a7-blob-${type}`);
      const pending = sendMessage({ type, entryId: "pw-a7" });
      await hold.reached;
      hold.release();

      check((await pending) as Record<string, unknown>);
    });
  });

  // ── A6: performAutofillForEntry deliveries ──

  describe("autofill deliveries (A6)", () => {
    const fillFromContent = (frameId = 7, url?: string) =>
      sendMessageWithSender({ type: "AUTOFILL_FROM_CONTENT", entryId: "pw-a6" }, contentSender(frameId, url));
    const fillFromPopup = () =>
      sendMessage({ type: "AUTOFILL", entryId: "pw-a6", tabId: 1, expectedOrigin: "https://example.com" });

    beforeEach(() => {
      serve(
        { id: "pw-a6", blob: "a6-blob", overview: "a6-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        { password: "a6-secret", username: "alice" },
        LOGIN_OVERVIEW,
      );
    });

    describe.each([
      { name: "content (documentId first send)", fill: () => fillFromContent(), type: "AUTOFILL_FROM_CONTENT" },
      { name: "popup (tab-wide first send)", fill: fillFromPopup, type: "AUTOFILL" },
    ])("first send: $name", ({ fill, type }) => {
      it.each(INTERRUPTIONS)("sends no page message carrying the password after %s during the last decrypt", async (_name, interrupt) => {
        await unlockAndSettle();
        const hold = holdDecrypt(cryptoMocks.decryptData, "a6-ov");
        const pending = fill();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type, ok: false, error: "VAULT_LOCKED" });
        expect(pageMessagesCarrying("a6-secret")).toEqual([]);
        expect(injectionsCarrying("a6-secret")).toEqual([]);
      });

      it("positive control: released without a lock the password is sent", async () => {
        await unlockAndSettle();
        const hold = holdDecrypt(cryptoMocks.decryptData, "a6-ov");
        const pending = fill();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type, ok: true, error: undefined });
        expect(pageMessagesCarrying("a6-secret")).toHaveLength(1);
      });
    });

    it.each(INTERRUPTIONS)("resend loop: %s during the bundle injection stops the resend", async (_name, interrupt) => {
      await unlockAndSettle();
      chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
      const hold = holdBundleInjection(chromeMock!.scripting.executeScript);
      const pending = fillFromContent();
      await hold.reached;
      await interrupt();
      hold.release();

      expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
      // Only the first, pre-lock attempt (which found no receiver) carried it.
      expect(pageMessagesCarrying("a6-secret")).toHaveLength(1);
      // The probe and the bundle ran (the control), and no func carried it.
      expect(injectionKinds()).toEqual(["probe", "bundle"]);
      expect(injectionsCarrying("a6-secret")).toEqual([]);
    });

    it("resend loop positive control: released without a lock the resend delivers", async () => {
      await unlockAndSettle();
      chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
      const hold = holdBundleInjection(chromeMock!.scripting.executeScript);
      const pending = fillFromContent();
      await hold.reached;
      hold.release();

      expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
      expect(pageMessagesCarrying("a6-secret")).toHaveLength(2);
    });

    describe("CREDIT_CARD resend (deliverToRequester)", () => {
      beforeEach(() => {
        serve(
          { id: "pw-a6", blob: "a6-cc-blob", overview: "a6-cc-ov", entryType: EXT_ENTRY_TYPE.CREDIT_CARD },
          { cardNumber: "4111111111111111", cardholderName: "Alice" },
          { title: "Card", cardholderName: "Alice" },
        );
      });

      it.each(INTERRUPTIONS)("%s during the bundle injection answers VAULT_LOCKED and sends no card", async (_name, interrupt) => {
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
        const hold = holdBundleInjection(chromeMock!.scripting.executeScript);
        const pending = fillFromContent();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
        expect(pageMessagesCarrying("4111111111111111")).toHaveLength(1);
      });

      it("positive control: released without a lock the resend delivers the card", async () => {
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
        const hold = holdBundleInjection(chromeMock!.scripting.executeScript);
        const pending = fillFromContent();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
        expect(pageMessagesCarrying("4111111111111111")).toHaveLength(2);
      });
    });

    // An about:blank frame inheriting the entry's origin passes the origin
    // check but is outside the fill scope: no bundle goes in, so the fill
    // fails after the first send. A lock while the fallback runs must still
    // read as the lock, not as the inject failure.
    describe("out-of-scope fallback", () => {
      const outOfScope = () => {
        probeUrls = { 7: "about:blank" };
        probeOrigins = { 7: "https://example.com" };
      };

      it.each(INTERRUPTIONS)("%s during the fallback's document probe answers VAULT_LOCKED", async (_name, interrupt) => {
        outOfScope();
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
        const hold = holdProbe(chromeMock!.scripting.executeScript);
        const pending = fillFromContent();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
        expect(injectionKinds()).toEqual(["probe"]);
        expect(injectionsCarrying("a6-secret")).toEqual([]);
      });

      it("positive control: released without a lock it answers AUTOFILL_INJECT_FAILED", async () => {
        outOfScope();
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
        const hold = holdProbe(chromeMock!.scripting.executeScript);
        const pending = fillFromContent();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
        expect(injectionKinds()).toEqual(["probe"]);
        expect(injectionsCarrying("a6-secret")).toEqual([]);
        // The first send carried the password and found no receiver; nothing followed.
        expect(pageMessagesCarrying("a6-secret")).toHaveLength(1);
      });
    });

    // A probe that finds no usable document ends the fill early, outside the
    // fallback's catch. A lock while the probe ran must still read as the lock.
    describe("failed document probe", () => {
      const PROBE_FAILURE = new Error("probe failed");

      it.each(INTERRUPTIONS)("%s during a LOGIN fallback probe that then fails answers VAULT_LOCKED", async (_name, interrupt) => {
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
        const hold = holdProbe(chromeMock!.scripting.executeScript);
        const pending = fillFromContent();
        await hold.reached;
        await interrupt();
        hold.fail(PROBE_FAILURE);

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
        expect(pageMessagesCarrying("a6-secret")).toHaveLength(1);
      });

      it("positive control: the LOGIN fallback probe failing without a lock answers AUTOFILL_INJECT_FAILED", async () => {
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
        const hold = holdProbe(chromeMock!.scripting.executeScript);
        const pending = fillFromContent();
        await hold.reached;
        hold.fail(PROBE_FAILURE);

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
        expect(pageMessagesCarrying("a6-secret")).toHaveLength(1);
      });

      describe("CREDIT_CARD", () => {
        beforeEach(() => {
          serve(
            { id: "pw-a6", blob: "a6-cc-blob", overview: "a6-cc-ov", entryType: EXT_ENTRY_TYPE.CREDIT_CARD },
            { cardNumber: "4111111111111111", cardholderName: "Alice" },
            { title: "Card", cardholderName: "Alice" },
          );
        });

        it.each(INTERRUPTIONS)("%s during the resend's probe that then fails answers VAULT_LOCKED", async (_name, interrupt) => {
          await unlockAndSettle();
          chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
          const hold = holdProbe(chromeMock!.scripting.executeScript);
          const pending = fillFromContent();
          await hold.reached;
          await interrupt();
          hold.fail(PROBE_FAILURE);

          expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
        });

        it("positive control: the resend's probe failing without a lock answers AUTOFILL_INJECT_FAILED", async () => {
          await unlockAndSettle();
          chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
          const hold = holdProbe(chromeMock!.scripting.executeScript);
          const pending = fillFromContent();
          await hold.reached;
          hold.fail(PROBE_FAILURE);

          expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "AUTOFILL_INJECT_FAILED" });
        });

        it.each(INTERRUPTIONS)("%s during a popup fill's first probe that then fails answers VAULT_LOCKED", async (_name, interrupt) => {
          await unlockAndSettle();
          const hold = holdProbe(chromeMock!.scripting.executeScript);
          const pending = fillFromPopup();
          await hold.reached;
          await interrupt();
          hold.fail(PROBE_FAILURE);

          expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
          expect(pageMessagesCarrying("4111111111111111")).toEqual([]);
        });

        it("positive control: a popup fill's first probe failing without a lock answers AUTOFILL_INJECT_FAILED", async () => {
          await unlockAndSettle();
          const hold = holdProbe(chromeMock!.scripting.executeScript);
          const pending = fillFromPopup();
          await hold.reached;
          hold.fail(PROBE_FAILURE);

          expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "AUTOFILL_INJECT_FAILED" });
          expect(pageMessagesCarrying("4111111111111111")).toEqual([]);
        });
      });
    });

    describe("TOTP auto-copy", () => {
      beforeEach(() => {
        serve(
          { id: "pw-a6", blob: "a6-totp-blob", overview: "a6-totp-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
          { password: "a6-secret", username: "alice", totp: { secret: "JBSWY3DPEHPK3PXP" } },
          LOGIN_OVERVIEW,
        );
      });

      const sentTotp = () =>
        (chromeMock!.tabs.sendMessage.mock.calls[0]?.[1] as { totpCode?: string } | undefined)?.totpCode;

      it.each(INTERRUPTIONS)("%s while the offscreen document is being readied copies nothing; the fill still answers ok", async (_name, interrupt) => {
        await unlockAndSettle();
        const hold = holdNextCall(chromeMock!.runtime.getContexts);
        const pending = fillFromContent();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
        expect(sentTotp()).toMatch(/^\d{6}$/);
        expect(clipboardWrites()).toEqual([]);
      });

      it("positive control: released without a lock the code is copied", async () => {
        await unlockAndSettle();
        const hold = holdNextCall(chromeMock!.runtime.getContexts);
        const pending = fillFromContent();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
        expect(clipboardWrites()).toEqual([{ target: "offscreen", type: "clipboard-write", text: sentTotp() }]);
      });

      // S1: the copy follows the fill. A fill that never landed copies no code;
      // one that lands through the resend copies it once.
      it("a failed inject-and-resend answers AUTOFILL_INJECT_FAILED and copies nothing", async () => {
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValue(NO_RECEIVER_ERROR());

        expect(await fillFromContent()).toEqual({
          type: "AUTOFILL_FROM_CONTENT",
          ok: false,
          error: "AUTOFILL_INJECT_FAILED",
        });
        // There was a code to copy: every send carried it.
        expect(sentTotp()).toMatch(/^\d{6}$/);
        expect(chromeMock!.tabs.sendMessage).toHaveBeenCalledTimes(1 + BUNDLE_RESEND_ATTEMPTS);
        expect(clipboardWrites()).toEqual([]);
      });

      it("a fill landing through the resend copies the code exactly once", async () => {
        await unlockAndSettle();
        chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());

        expect(await fillFromContent()).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: true, error: undefined });
        expect(injectionKinds()).toEqual(["probe", "bundle"]);
        expect(clipboardWrites()).toEqual([{ target: "offscreen", type: "clipboard-write", text: sentTotp() }]);
      });
    });

    // ── C5: a fill reports what it wrote ──
    describe("fill answer (C5)", () => {
      // The channel closing after a listener promised an answer: the message
      // may have been received, so it is never re-delivered.
      const PORT_CLOSED = () => new Error("The message port closed before a response was received.");
      const CHANNEL_CLOSED = () =>
        new Error(
          "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received",
        );
      // The popup's broadcast is followed by one send pinned to the top
      // document whenever no frame filled, so it takes two sends to reach the
      // fallback there.
      const fills = [
        { name: "content", fill: () => fillFromContent(), type: "AUTOFILL_FROM_CONTENT", sendsBeforeFallback: 1 },
        { name: "popup", fill: fillFromPopup, type: "AUTOFILL", sendsBeforeFallback: 2 },
      ];

      describe("LOGIN with TOTP", () => {
        beforeEach(() => {
          serve(
            { id: "pw-a6", blob: "a6-c5-blob", overview: "a6-c5-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
            { password: "a6-secret", username: "alice", totp: { secret: "JBSWY3DPEHPK3PXP" } },
            LOGIN_OVERVIEW,
          );
        });
        const sentTotp = () =>
          (chromeMock!.tabs.sendMessage.mock.calls[0]?.[1] as { totpCode?: string } | undefined)?.totpCode;

        describe.each(fills)("$name first send", ({ fill, type, sendsBeforeFallback }) => {
          it.each([
            { answer: { filled: 0 } },
            { answer: undefined },
            { answer: null },
            { answer: {} },
            { answer: { filled: "1" } },
            { answer: { filled: 0.5 } },
          ])("an answer of $answer is AUTOFILL_NOTHING_FILLED and copies nothing", async ({ answer }) => {
            await unlockAndSettle();
            chromeMock!.tabs.sendMessage.mockResolvedValue(answer);

            expect(await fill()).toEqual({ type, ok: false, error: "AUTOFILL_NOTHING_FILLED" });
            expect(sentTotp()).toMatch(/^\d{6}$/);
            expect(clipboardWrites()).toEqual([]);
          });

          it("positive control: an answer of { filled: 1 } is ok and copies the code once", async () => {
            await unlockAndSettle();
            chromeMock!.tabs.sendMessage.mockResolvedValueOnce({ filled: 1 });

            expect(await fill()).toEqual({ type, ok: true, error: undefined });
            expect(clipboardWrites()).toEqual([{ target: "offscreen", type: "clipboard-write", text: sentTotp() }]);
          });

          it("a rejection other than no-receiver injects nothing, resends nothing and copies nothing", async () => {
            await unlockAndSettle();
            chromeMock!.tabs.sendMessage.mockRejectedValueOnce(CHANNEL_CLOSED());

            expect(await fill()).toEqual({ type, ok: false, error: "AUTOFILL_FAILED" });
            expect(injectionKinds()).toEqual([]);
            expect(chromeMock!.tabs.sendMessage).toHaveBeenCalledTimes(1);
            expect(clipboardWrites()).toEqual([]);
          });

          // "The message port closed" is Chrome's rejection when the listeners
          // that got the message gave no answer: a delivery, never resent.
          it("a message-port-closed rejection is AUTOFILL_NOTHING_FILLED, not resent and copies nothing", async () => {
            await unlockAndSettle();
            chromeMock!.tabs.sendMessage.mockRejectedValue(PORT_CLOSED());

            expect(await fill()).toEqual({ type, ok: false, error: "AUTOFILL_NOTHING_FILLED" });
            expect(injectionKinds()).not.toContain("bundle");
            expect(chromeMock!.tabs.sendMessage).toHaveBeenCalledTimes(sendsBeforeFallback);
            expect(clipboardWrites()).toEqual([]);
          });

          it("control: a no-receiver rejection injects and resends", async () => {
            await unlockAndSettle();
            for (let i = 0; i < sendsBeforeFallback; i += 1) {
              chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR());
            }

            expect(await fill()).toEqual({ type, ok: true, error: undefined });
            expect(injectionKinds()).toEqual(["probe", "bundle"]);
            expect(chromeMock!.tabs.sendMessage).toHaveBeenCalledTimes(sendsBeforeFallback + 1);
          });

          it.each(INTERRUPTIONS)("%s during a send answered { filled: 0 } answers VAULT_LOCKED", async (_name, interrupt) => {
            await unlockAndSettle();
            chromeMock!.tabs.sendMessage.mockImplementationOnce(async () => {
              await interrupt();
              return { filled: 0 };
            });

            expect(await fill()).toEqual({ type, ok: false, error: "VAULT_LOCKED" });
            expect(clipboardWrites()).toEqual([]);
          });

          it.each(INTERRUPTIONS)("%s during a send the channel then closes answers VAULT_LOCKED", async (_name, interrupt) => {
            await unlockAndSettle();
            chromeMock!.tabs.sendMessage.mockImplementationOnce(async () => {
              await interrupt();
              throw CHANNEL_CLOSED();
            });

            expect(await fill()).toEqual({ type, ok: false, error: "VAULT_LOCKED" });
            expect(injectionKinds()).toEqual([]);
          });
        });

        it("a resend rejected with message port closed is AUTOFILL_NOTHING_FILLED, not retried, and copies nothing", async () => {
          await unlockAndSettle();
          chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR()).mockRejectedValueOnce(PORT_CLOSED());

          expect(await fillFromContent()).toEqual({
            type: "AUTOFILL_FROM_CONTENT",
            ok: false,
            error: "AUTOFILL_NOTHING_FILLED",
          });
          expect(chromeMock!.tabs.sendMessage).toHaveBeenCalledTimes(2);
          expect(clipboardWrites()).toEqual([]);
        });

        // The background judges the resend's answer too.
        it("a resend answered { filled: 0 } is AUTOFILL_NOTHING_FILLED and copies nothing", async () => {
          await unlockAndSettle();
          chromeMock!.tabs.sendMessage
            .mockRejectedValueOnce(NO_RECEIVER_ERROR())
            .mockResolvedValueOnce({ filled: 0 });

          expect(await fillFromContent()).toEqual({
            type: "AUTOFILL_FROM_CONTENT",
            ok: false,
            error: "AUTOFILL_NOTHING_FILLED",
          });
          expect(injectionKinds()).toEqual(["probe", "bundle"]);
          expect(clipboardWrites()).toEqual([]);
        });
      });

      describe("CREDIT_CARD (deliverToRequester)", () => {
        beforeEach(() => {
          serve(
            { id: "pw-a6", blob: "a6-c5-cc-blob", overview: "a6-c5-cc-ov", entryType: EXT_ENTRY_TYPE.CREDIT_CARD },
            { cardNumber: "4111111111111111", cardholderName: "Alice" },
            { title: "Card", cardholderName: "Alice" },
          );
        });

        it.each([
          { name: "{ filled: 0 }", arrange: () => chromeMock!.tabs.sendMessage.mockResolvedValueOnce({ filled: 0 }), error: "AUTOFILL_NOTHING_FILLED", kinds: [] },
          { name: "no answer", arrange: () => chromeMock!.tabs.sendMessage.mockResolvedValueOnce(undefined), error: "AUTOFILL_NOTHING_FILLED", kinds: [] },
          { name: "a message-port-closed rejection", arrange: () => chromeMock!.tabs.sendMessage.mockRejectedValueOnce(PORT_CLOSED()), error: "AUTOFILL_NOTHING_FILLED", kinds: [] },
          {
            name: "a resend rejected with message port closed",
            arrange: () =>
              chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR()).mockRejectedValueOnce(PORT_CLOSED()),
            error: "AUTOFILL_NOTHING_FILLED",
            kinds: ["probe", "bundle"],
          },
          { name: "a closed channel", arrange: () => chromeMock!.tabs.sendMessage.mockRejectedValueOnce(CHANNEL_CLOSED()), error: "AUTOFILL_FAILED", kinds: [] },
          {
            name: "a resend answering { filled: 0 }",
            arrange: () =>
              chromeMock!.tabs.sendMessage.mockRejectedValueOnce(NO_RECEIVER_ERROR()).mockResolvedValueOnce({ filled: 0 }),
            error: "AUTOFILL_NOTHING_FILLED",
            kinds: ["probe", "bundle"],
          },
          { name: "{ filled: 1 } (control)", arrange: () => chromeMock!.tabs.sendMessage.mockResolvedValueOnce({ filled: 1 }), error: undefined, kinds: [] },
        ])("a first send met with $name", async ({ arrange, error, kinds }) => {
          await unlockAndSettle();
          arrange();

          expect(await fillFromContent()).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: error === undefined, error });
          expect(injectionKinds()).toEqual(kinds);
        });

        it.each(INTERRUPTIONS)("%s during a send answered { filled: 0 } answers VAULT_LOCKED", async (_name, interrupt) => {
          await unlockAndSettle();
          chromeMock!.tabs.sendMessage.mockImplementationOnce(async () => {
            await interrupt();
            return { filled: 0 };
          });

          expect(await fillFromContent()).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
        });

        it.each(INTERRUPTIONS)("%s during a send the channel then closes answers VAULT_LOCKED", async (_name, interrupt) => {
          await unlockAndSettle();
          chromeMock!.tabs.sendMessage.mockImplementationOnce(async () => {
            await interrupt();
            throw CHANNEL_CLOSED();
          });

          expect(await fillFromContent()).toEqual({ type: "AUTOFILL_FROM_CONTENT", ok: false, error: "VAULT_LOCKED" });
          expect(injectionKinds()).toEqual([]);
        });

        // C4's pin arm: a probed http document behind the popup's https origin.
        it.each(INTERRUPTIONS)("%s during the probe that finds an insecure page answers VAULT_LOCKED", async (_name, interrupt) => {
          probeUrls = { 0: "http://example.com/checkout" };
          await unlockAndSettle();
          const hold = holdProbe(chromeMock!.scripting.executeScript);
          const pending = fillFromPopup();
          await hold.reached;
          await interrupt();
          hold.release();

          expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
          expect(pageMessagesCarrying("4111111111111111")).toEqual([]);
        });

        it("positive control: the probe finding an insecure page without a lock answers INSECURE_PAGE_FILL_REFUSED", async () => {
          probeUrls = { 0: "http://example.com/checkout" };
          await unlockAndSettle();
          const hold = holdProbe(chromeMock!.scripting.executeScript);
          const pending = fillFromPopup();
          await hold.reached;
          hold.release();

          expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
          expect(pageMessagesCarrying("4111111111111111")).toEqual([]);
        });
      });

      // F4: every failure decided from the decrypted entry belongs to the
      // vault state the decrypt ran in; a lock during it outranks the failure.
      describe("failures decided after the decrypt", () => {
        describe.each([
          {
            name: "NO_PASSWORD",
            blob: { username: "alice" },
            fill: () => fillFromContent(),
            type: "AUTOFILL_FROM_CONTENT",
          },
          {
            name: "ORIGIN_MISMATCH",
            blob: { password: "a6-secret", username: "alice" },
            fill: () => fillFromContent(7, "https://other.example/login"),
            type: "AUTOFILL_FROM_CONTENT",
          },
          {
            name: "INSECURE_PAGE_FILL_REFUSED",
            blob: { password: "a6-secret", username: "alice" },
            fill: () => fillFromContent(7, "http://example.com/login"),
            type: "AUTOFILL_FROM_CONTENT",
          },
        ])("$name", ({ name, blob, fill, type }) => {
          beforeEach(() => {
            serve(
              { id: "pw-a6", blob: "a6-f4-blob", overview: "a6-f4-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
              blob,
              LOGIN_OVERVIEW,
            );
          });

          async function runHeld(interrupt?: () => Promise<void>) {
            await unlockAndSettle();
            const hold = holdDecrypt(cryptoMocks.decryptData, "a6-f4-ov");
            const pending = fill();
            await hold.reached;
            if (interrupt) await interrupt();
            hold.release();
            return pending;
          }

          it.each(INTERRUPTIONS)("%s during the last decrypt answers VAULT_LOCKED", async (_name, interrupt) => {
            expect(await runHeld(interrupt)).toEqual({ type, ok: false, error: "VAULT_LOCKED" });
            expect(pageMessagesCarrying("a6-secret")).toEqual([]);
          });

          it("positive control: released without a lock it answers the failure itself", async () => {
            expect(await runHeld()).toEqual({ type, ok: false, error: name });
            expect(pageMessagesCarrying("a6-secret")).toEqual([]);
          });
        });
      });

      // C4's popup pre-check runs after the decrypts; a lock during them
      // outranks the refusal.
      describe("insecure popup page", () => {
        const fillHttpPopup = () =>
          sendMessage({ type: "AUTOFILL", entryId: "pw-a6", tabId: 1, expectedOrigin: "http://example.com" });

        it.each(INTERRUPTIONS)("%s during the last decrypt answers VAULT_LOCKED", async (_name, interrupt) => {
          await unlockAndSettle();
          const hold = holdDecrypt(cryptoMocks.decryptData, "a6-ov");
          const pending = fillHttpPopup();
          await hold.reached;
          await interrupt();
          hold.release();

          expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
          expect(pageMessagesCarrying("a6-secret")).toEqual([]);
        });

        it("positive control: released without a lock it answers INSECURE_PAGE_FILL_REFUSED", async () => {
          await unlockAndSettle();
          const hold = holdDecrypt(cryptoMocks.decryptData, "a6-ov");
          const pending = fillHttpPopup();
          await hold.reached;
          hold.release();

          expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "INSECURE_PAGE_FILL_REFUSED" });
          expect(pageMessagesCarrying("a6-secret")).toEqual([]);
        });
      });
    });
  });

  // ── C7 characterization: the entry fetch and decrypt behind AUTOFILL ──
  // Pinned at the message level so the extraction of fetchAndDecryptEntry
  // (http-auth-dialog plan C7) cannot change what a fill decrypts or answers.

  describe("AUTOFILL entry fetch and decrypt (C7)", () => {
    const BY_ID_PATH = extApiPath.passwordById("pw-c7");
    const fillFromPopup = () =>
      sendMessage({ type: "AUTOFILL", entryId: "pw-c7", tabId: 1, expectedOrigin: "https://example.com" });
    // The AAD each decryptData call received, decoded from the observable
    // buildPersonalEntryAAD mock below; undefined when the call passed none.
    const aadsFor = (ciphertext: string) =>
      (cryptoMocks.decryptData.mock.calls as unknown[][])
        .filter(([encrypted]) => (encrypted as { ciphertext?: string })?.ciphertext === ciphertext)
        .map(([, , aad]) => (aad === undefined ? undefined : new TextDecoder().decode(aad as Uint8Array)));

    // Replace the by-id answer; every other path keeps the describe's fetch mock.
    function serveById(respond: (body: Record<string, unknown>) => unknown): void {
      const base = fetchMock.getMockImplementation() as (
        url: string,
        init?: RequestInit,
      ) => Promise<{ json: () => Promise<unknown> }>;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith(BY_ID_PATH)) return base(url, init);
        const res = await base(url, init);
        return respond((await res.json()) as Record<string, unknown>);
      });
    }
    const serverError = (body: unknown) => () => ({ ok: false, status: 404, json: async () => body });

    beforeEach(() => {
      // The shared mock answers one constant AAD for every field, which would
      // make a BLOB/OVERVIEW swap invisible. Encode the inputs instead.
      cryptoMocks.buildPersonalEntryAAD.mockImplementation(
        (userId: string, entryId: string, vaultType: string) =>
          new TextEncoder().encode(`${userId}/${entryId}/${vaultType}`),
      );
      serve(
        { id: "pw-c7", blob: "c7-blob", overview: "c7-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        { password: "c7-secret", username: "alice" },
        LOGIN_OVERVIEW,
      );
    });

    afterEach(() => {
      cryptoMocks.buildPersonalEntryAAD.mockReturnValue(new Uint8Array([1, 2]));
    });

    it("decrypts the blob with the BLOB AAD and the overview with the OVERVIEW AAD", async () => {
      await unlockAndSettle();

      expect(await fillFromPopup()).toEqual({ type: "AUTOFILL", ok: true, error: undefined });
      expect(aadsFor("c7-blob")).toEqual(["user-1/pw-c7/blob"]);
      expect(aadsFor("c7-ov")).toEqual(["user-1/pw-c7/overview"]);
      // Both under the vault key.
      const keys = (cryptoMocks.decryptData.mock.calls as unknown[][])
        .filter(([encrypted]) => ["c7-blob", "c7-ov"].includes((encrypted as { ciphertext: string }).ciphertext))
        .map(([, key]) => key);
      expect(keys).toEqual(["enc-key", "enc-key"]);
    });

    it.each([
      ["0", (body: Record<string, unknown>) => ({ ...body, aadVersion: 0 })],
      ["absent", ({ aadVersion: _omitted, ...body }: Record<string, unknown>) => body],
    ])("passes no AAD to either decrypt when aadVersion is %s", async (_name, rewrite) => {
      serveById((body) => ({ ok: true, json: async () => rewrite(body) }));
      await unlockAndSettle();

      expect(await fillFromPopup()).toEqual({ type: "AUTOFILL", ok: true, error: undefined });
      expect(aadsFor("c7-blob")).toEqual([undefined]);
      expect(aadsFor("c7-ov")).toEqual([undefined]);
    });

    it.each([
      ["blob", "c7-blob"],
      ["overview", "c7-ov"],
    ])("answers INVALID_ENTRY with no plaintext when the %s is not JSON", async (_name, ciphertext) => {
      setDecryptedPlaintext(ciphertext, '{"password":"c7-plain-leak');
      await unlockAndSettle();

      const res = await fillFromPopup();
      expect(res).toEqual({ type: "AUTOFILL", ok: false, error: "INVALID_ENTRY" });
      expect(JSON.stringify(res)).not.toContain("c7-plain-leak");
      expect(pageMessagesCarrying("c7-plain-leak")).toEqual([]);
    });

    it("passes the server's body.error through on a failed fetch", async () => {
      serveById(serverError({ error: "NOT_FOUND" }));
      await unlockAndSettle();

      expect(await fillFromPopup()).toEqual({ type: "AUTOFILL", ok: false, error: "NOT_FOUND" });
      expect(aadsFor("c7-blob")).toEqual([]);
    });

    it("answers FETCH_FAILED on a failed fetch whose body names no error", async () => {
      serveById(serverError({}));
      await unlockAndSettle();

      expect(await fillFromPopup()).toEqual({ type: "AUTOFILL", ok: false, error: "FETCH_FAILED" });
    });

    describe("a lock during the personal fetch", () => {
      it.each(INTERRUPTIONS)("answers VAULT_LOCKED and delivers nothing after %s", async (_name, interrupt) => {
        await unlockAndSettle();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = fillFromPopup();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
        expect(pageMessagesCarrying("c7-secret")).toEqual([]);
        expect(injectionsCarrying("c7-secret")).toEqual([]);
      });

      it.each(INTERRUPTIONS)("outranks the entry's own INVALID_ENTRY after %s", async (_name, interrupt) => {
        setDecryptedPlaintext("c7-blob", "not json");
        await unlockAndSettle();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = fillFromPopup();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
      });

      it("positive control: released without a lock the invalid entry answers INVALID_ENTRY", async () => {
        setDecryptedPlaintext("c7-blob", "not json");
        await unlockAndSettle();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = fillFromPopup();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "INVALID_ENTRY" });
      });

      it.each(INTERRUPTIONS)("outranks the server's error code after %s", async (_name, interrupt) => {
        serveById(serverError({ error: "NOT_FOUND" }));
        await unlockAndSettle();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = fillFromPopup();
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "VAULT_LOCKED" });
      });

      it("positive control: released without a lock the server's error code passes through", async () => {
        serveById(serverError({ error: "NOT_FOUND" }));
        await unlockAndSettle();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = fillFromPopup();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL", ok: false, error: "NOT_FOUND" });
      });

      it("positive control: released without a lock the password is delivered", async () => {
        await unlockAndSettle();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = fillFromPopup();
        await hold.reached;
        hold.release();

        expect(await pending).toEqual({ type: "AUTOFILL", ok: true, error: undefined });
        expect(pageMessagesCarrying("c7-secret")).toHaveLength(1);
      });
    });

    // The extracted helper itself, as the HTTP-auth path will call it.
    describe("fetchAndDecryptEntry, personal path", () => {
      const vaultEpoch = () => import("../background/vault-epoch");

      it("returns the decrypted blob, overview and entry type", async () => {
        await unlockAndSettle();
        const epoch = (await vaultEpoch()).currentVaultEpoch();

        expect(await bgModule!.fetchAndDecryptEntry("pw-c7", undefined, epoch)).toEqual({
          ok: true,
          blob: { password: "c7-secret", username: "alice" },
          overview: LOGIN_OVERVIEW,
          entryType: EXT_ENTRY_TYPE.LOGIN,
        });
        expect(aadsFor("c7-blob")).toEqual(["user-1/pw-c7/blob"]);
        expect(aadsFor("c7-ov")).toEqual(["user-1/pw-c7/overview"]);
      });

      it("answers VAULT_LOCKED without a fetch while the vault is locked", async () => {
        connect();
        const epoch = (await vaultEpoch()).currentVaultEpoch();

        expect(await bgModule!.fetchAndDecryptEntry("pw-c7", undefined, epoch)).toEqual({
          ok: false,
          error: "VAULT_LOCKED",
        });
        expect(fetchCalls(BY_ID_PATH)).toBe(0);
      });

      it("answers VAULT_LOCKED without a fetch for an epoch that is no longer current", async () => {
        await unlockAndSettle();
        const { currentVaultEpoch } = await vaultEpoch();
        const stale = currentVaultEpoch();
        await lock();
        unlockUserId = "user-2";
        expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
        expect(currentVaultEpoch()).not.toBe(stale);

        expect(await bgModule!.fetchAndDecryptEntry("pw-c7", undefined, stale)).toEqual({
          ok: false,
          error: "VAULT_LOCKED",
        });
        expect(fetchCalls(BY_ID_PATH)).toBe(0);
      });

      it.each(INTERRUPTIONS)("answers VAULT_LOCKED after %s during the fetch", async (_name, interrupt) => {
        await unlockAndSettle();
        const epoch = (await vaultEpoch()).currentVaultEpoch();
        const hold = holdFetch(fetchMock, BY_ID_PATH);
        const pending = bgModule!.fetchAndDecryptEntry("pw-c7", undefined, epoch);
        await hold.reached;
        await interrupt();
        hold.release();

        expect(await pending).toEqual({ ok: false, error: "VAULT_LOCKED" });
      });
    });
  });

  // ── A11: LOGIN_DETECTED ──

  describe("LOGIN_DETECTED (A11)", () => {
    const sender = { tab: { id: 31, url: "https://example.com/login" }, url: "https://example.com/login" };
    const detect = () =>
      sendMessageWithSender(
        { type: "LOGIN_DETECTED", url: "https://example.com/login", username: "alice", password: "a11-new" },
        sender,
      );

    beforeEach(() => {
      serve(
        { id: "pw-a11", blob: "a11-blob", overview: "a11-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        { password: "a11-old" },
        LOGIN_OVERVIEW,
      );
    });

    it.each(INTERRUPTIONS)("%s during the stored password's decrypt leaves no update prompt to pull", async (_name, interrupt) => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, "a11-blob");
      const pending = detect();
      await hold.reached;
      await interrupt();
      hold.release();

      expect(await pending).toEqual({ type: "LOGIN_DETECTED", action: "none" });
      expect(await sendMessageWithSender({ type: "CHECK_PENDING_SAVE" }, sender)).toEqual({
        type: "CHECK_PENDING_SAVE",
        action: "none",
      });
    });

    it("positive control: released without a lock it offers the update", async () => {
      await unlockAndSettle();
      const hold = holdDecrypt(cryptoMocks.decryptData, "a11-blob");
      const pending = detect();
      await hold.reached;
      hold.release();

      expect(await pending).toEqual(
        expect.objectContaining({ type: "LOGIN_DETECTED", action: "update", existingEntryId: "pw-a11" }),
      );
      expect(await sendMessageWithSender({ type: "CHECK_PENDING_SAVE" }, sender)).toEqual(
        expect.objectContaining({ type: "CHECK_PENDING_SAVE", action: "update", password: "a11-new" }),
      );
    });
  });

  // ── A19: the tabs.onUpdated pending-save push ──

  describe("pending-save push (A19)", () => {
    const pushes = () =>
      (chromeMock!.tabs.sendMessage.mock.calls as unknown[][]).filter(
        (c) => (c[1] as { type?: string })?.type === "PSSO_SHOW_SAVE_BANNER",
      );

    async function scheduleSavePush(): Promise<void> {
      const sender = { tab: { id: 77, url: "https://nomatch.test/login" }, url: "https://nomatch.test/login" };
      expect(
        await sendMessageWithSender(
          { type: "LOGIN_DETECTED", url: "https://nomatch.test/login", username: "alice", password: "a19-pw" },
          sender,
        ),
      ).toEqual(expect.objectContaining({ action: "save" }));
      probeUrls = { 0: "https://nomatch.test/dashboard" };
      tabUpdatedHandlers[0](77, { status: "complete" }, { id: 77, url: "https://nomatch.test/dashboard" });
    }

    it.each(INTERRUPTIONS)("%s during the delivery-time probe pushes no banner", async (_name, interrupt) => {
      await unlockAndSettle();
      vi.useFakeTimers();
      try {
        await scheduleSavePush();
        const hold = holdProbe(chromeMock!.scripting.executeScript);
        await vi.advanceTimersByTimeAsync(500);
        await hold.reached;
        await interrupt();
        hold.release();
        await vi.advanceTimersByTimeAsync(0);

        expect(pushes()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("positive control: the same timing without a lock pushes the banner", async () => {
      await unlockAndSettle();
      vi.useFakeTimers();
      try {
        await scheduleSavePush();
        const hold = holdProbe(chromeMock!.scripting.executeScript);
        await vi.advanceTimersByTimeAsync(500);
        await hold.reached;
        hold.release();
        await vi.advanceTimersByTimeAsync(0);

        expect(pushes()).toHaveLength(1);
        expect((pushes()[0][1] as { password?: string }).password).toBe("a19-pw");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ── A18: UNLOCK_VAULT commits only for the state it started in (C2) ──

  describe("UNLOCK_VAULT (A18)", () => {
    beforeEach(() => {
      connect(STATIC_TEST_JKT);
    });

    // The last await before the commit is verifyKey; every earlier one is
    // covered too, since the commit check runs after all of them.
    it.each([
      ["the unlock-data fetch", () => holdFetch(fetchMock, EXT_API_PATH.VAULT_UNLOCK_DATA)],
      ["deriveWrappingKey", () => holdNextCall(cryptoMocks.deriveWrappingKey)],
      ["unwrapSecretKey", () => holdNextCall(cryptoMocks.unwrapSecretKey)],
      ["deriveEncryptionKey", () => holdNextCall(cryptoMocks.deriveEncryptionKey)],
      ["deriveAuthKeyBytes", () => holdNextCall(cryptoMocks.deriveAuthKeyBytes)],
      ["computeAuthHash", () => holdNextCall(cryptoMocks.computeAuthHash)],
      ["verifyKey", () => holdNextCall(cryptoMocks.verifyKey)],
    ])("a lock during %s commits no key", async (_await, arm) => {
      serve(
        { id: "pw-a18", blob: "a18-blob", overview: "a18-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        { password: "a18-secret" },
        LOGIN_OVERVIEW,
      );
      const hold = arm();
      const pending = unlock();
      await hold.reached;
      await lock();
      hold.release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: false, error: "VAULT_LOCKED" });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(
        expect.objectContaining({ hasToken: true, vaultUnlocked: false }),
      );
      expect(await sendMessage({ type: "COPY_PASSWORD", entryId: "pw-a18" })).toEqual({
        type: "COPY_PASSWORD",
        password: null,
        error: "VAULT_LOCKED",
      });
      expect(persistedSecretKeys()).toEqual([]);
      expect(fetchCalls(EXT_API_PATH.VAULT_UNLOCK_VERIFY)).toBe(0);
    });

    it("positive control: the held verifyKey released without a lock commits and persists the key", async () => {
      const hold = holdNextCall(cryptoMocks.verifyKey);
      const pending = unlock();
      await hold.reached;
      hold.release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: true });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(expect.objectContaining({ vaultUnlocked: true }));
      expect(persistedSecretKeys().length).toBeGreaterThan(0);
    });

    it("a reconnect during verifyKey commits no key under the new connection", async () => {
      const hold = holdNextCall(cryptoMocks.verifyKey);
      const pending = unlock();
      await hold.reached;
      applyToken("t-2", Date.now() + 3_600_000, STATIC_TEST_JKT);
      hold.release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: false, error: "VAULT_LOCKED" });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(
        expect.objectContaining({ hasToken: true, vaultUnlocked: false }),
      );
      expect(persistedSecretKeys()).toEqual([]);
    });

    it("a token refresh during verifyKey still commits (a refresh is not a new vault state)", async () => {
      const hold = holdNextCall(cryptoMocks.verifyKey);
      const pending = unlock();
      await hold.reached;
      alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
      await vi.waitFor(() => expect(fetchCalls(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)).toBe(1));
      await flush();
      hold.release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: true });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(expect.objectContaining({ vaultUnlocked: true }));
    });

    it("a wrong passphrase leaves no vault secret for a later persist to write", async () => {
      cryptoMocks.verifyKey.mockResolvedValueOnce(false);
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: false, error: "INVALID_PASSPHRASE" });
      // Re-applying the same token persists the session state again.
      connect(STATIC_TEST_JKT);

      expect(sessionStorageMocks.persistSession).toHaveBeenCalled();
      expect(persistedSecretKeys()).toEqual([]);
    });

    it("positive control: the right passphrase leaves the vault secret for that persist", async () => {
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      sessionStorageMocks.persistSession.mockClear();
      connect(STATIC_TEST_JKT);

      expect(persistedSecretKeys()).toEqual([expect.any(String)]);
    });

    // After the commit the unlock reads the auto-lock policy (the tail) and
    // fires recordUnlockPresence; both read settings. Armed inside verifyKey so
    // the order of the reads after it is fixed: presence first, then the tail.
    const armSettingsHoldAfterVerify = (skip: number) => {
      let hold: ReturnType<typeof holdSettingsRead> | undefined;
      cryptoMocks.verifyKey.mockImplementationOnce(async () => {
        hold = holdSettingsRead(chromeMock!.storage.local.get, { skip });
        return true;
      });
      return () => {
        if (!hold) throw new Error("verifyKey was not reached");
        return hold;
      };
    };

    it("tail: a lock while reading the auto-lock policy arms no lock alarm and answers VAULT_LOCKED", async () => {
      const held = armSettingsHoldAfterVerify(1);
      const pending = unlock();
      await vi.waitFor(() => expect(cryptoMocks.verifyKey).toHaveBeenCalled());
      await held().reached;
      await lock();
      held().release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: false, error: "VAULT_LOCKED" });
      await flush();
      expect(vaultLockAlarms()).toEqual([]);
      expect(keepaliveStarts()).toEqual([]);
    });

    it("tail positive control: released without a lock it arms the lock alarm", async () => {
      const held = armSettingsHoldAfterVerify(1);
      const pending = unlock();
      await vi.waitFor(() => expect(cryptoMocks.verifyKey).toHaveBeenCalled());
      await held().reached;
      held().release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: true });
      expect(vaultLockAlarms()).toEqual([[ALARM_VAULT_LOCK, { delayInMinutes: 15 }]]);
    });

    it("recordUnlockPresence: a lock before its POST sends no unlock-verify", async () => {
      const held = armSettingsHoldAfterVerify(0);
      const pending = unlock();
      await vi.waitFor(() => expect(cryptoMocks.verifyKey).toHaveBeenCalled());
      await held().reached;
      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: true });
      await lock();
      held().release();
      await flush();

      expect(fetchCalls(EXT_API_PATH.VAULT_UNLOCK_VERIFY)).toBe(0);
    });

    it("recordUnlockPresence positive control: released without a lock it posts unlock-verify", async () => {
      const held = armSettingsHoldAfterVerify(0);
      const pending = unlock();
      await vi.waitFor(() => expect(cryptoMocks.verifyKey).toHaveBeenCalled());
      await held().reached;
      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: true });
      held().release();
      await flush();

      expect(fetchCalls(EXT_API_PATH.VAULT_UNLOCK_VERIFY, "POST")).toBe(1);
    });

    // The unlock-verify POST's last await is its DPoP proof; the epoch is
    // checked after it, immediately before the request leaves.
    const holdVerifyProof = () =>
      holdNextCall(dpopKeyMocks.signDpopProof, ({ route, method }: { route: string; method: string }) =>
        route === EXT_API_PATH.VAULT_UNLOCK_VERIFY && method === "POST");

    it("recordUnlockPresence: a lock while the unlock-verify proof is signed sends no unlock-verify", async () => {
      const hold = holdVerifyProof();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      await hold.reached;
      await lock();
      hold.release();
      await flush();

      expect(fetchCalls(EXT_API_PATH.VAULT_UNLOCK_VERIFY)).toBe(0);
    });

    it("recordUnlockPresence positive control: the held proof released without a lock posts unlock-verify", async () => {
      const hold = holdVerifyProof();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      await hold.reached;
      hold.release();
      await flush();

      expect(fetchCalls(EXT_API_PATH.VAULT_UNLOCK_VERIFY, "POST")).toBe(1);
    });

    it("keepalive: a lock while the offscreen document is created starts no keepalive", async () => {
      const hold = holdKeepaliveOffscreen();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      await hold.reached;
      await lock();
      hold.release();
      await flush();

      expect(keepaliveStarts()).toEqual([]);
    });

    it("keepalive positive control: released without a lock it starts the keepalive", async () => {
      const hold = holdKeepaliveOffscreen();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      await hold.reached;
      hold.release();
      await flush();

      expect(keepaliveStarts()).toHaveLength(1);
    });

    // An unlock that committed and then finds its epoch moved rolls back its
    // own commit, and only its own.
    it("a reconnect that keeps the vault, during the tail, rolls the stale unlock's commit back", async () => {
      // No presence refresh: re-applying the same token must not be a token change.
      const base = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<unknown>;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
        url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)
          ? { ok: false, status: 500, json: async () => ({}) }
          : base(url, init),
      );
      const held = armSettingsHoldAfterVerify(1);
      const pending = unlock();
      await vi.waitFor(() => expect(cryptoMocks.verifyKey).toHaveBeenCalled());
      await held().reached;
      // Same token: the epoch moves, the committed key stays.
      connect(STATIC_TEST_JKT);
      held().release();

      expect(await pending).toEqual({ type: "UNLOCK_VAULT", ok: false, error: "VAULT_LOCKED" });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(
        expect.objectContaining({ hasToken: true, vaultUnlocked: false }),
      );
    });

    it("a stale unlock rolling back does not clear a later unlock that committed over it", async () => {
      const held = armSettingsHoldAfterVerify(1);
      const stale = unlock();
      await vi.waitFor(() => expect(cryptoMocks.verifyKey).toHaveBeenCalled());
      await held().reached;
      await lock();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      held().release();

      expect(await stale).toEqual({ type: "UNLOCK_VAULT", ok: false, error: "VAULT_LOCKED" });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(
        expect.objectContaining({ hasToken: true, vaultUnlocked: true }),
      );
    });
  });

  // ── discardRestoredSession: a discarded restore moves the epoch (D2) ──

  describe("discarded restored session", () => {
    // A restored session whose DPoP binding check is parked at
    // getDpopThumbprint; the unlock proceeds after the bounded hydration wait
    // under the restored token.
    async function restoreWithHeldThumbprint(tokenCnfJkt: string): Promise<ReturnType<typeof holdNextCall>> {
      vi.resetModules();
      chromeMock = installChromeMock();
      chromeMock.tabs.query.mockResolvedValue([{ id: 1, url: undefined }]);
      sessionStorageMocks.loadSession.mockResolvedValueOnce({
        token: "restored-tok",
        expiresAt: Date.now() + 3_600_000,
        userId: "user-1",
        tokenCnfJkt,
        issuerUrl: "https://localhost:3000",
        tenantAutoLockMinutes: 0,
        requireVaultTimeoutLogout: false,
        personalKeyVersion: 1,
      } as unknown as SessionState);
      const thumbprint = holdNextCall(dpopKeyMocks.getDpopThumbprint);
      await loadBackground();
      await thumbprint.reached;
      return thumbprint;
    }

    async function unlockAcrossHydration(thumbprint: ReturnType<typeof holdNextCall>): Promise<unknown> {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const verify = holdNextCall(cryptoMocks.verifyKey);
        const pending = unlock();
        await vi.advanceTimersByTimeAsync(5_000);
        await verify.reached;
        thumbprint.release();
        await vi.advanceTimersByTimeAsync(0);
        verify.release();
        return await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    it("an unlock parked while the restored session is discarded commits no key", async () => {
      const thumbprint = await restoreWithHeldThumbprint("a-different-dpop-key-thumbprint");

      expect(await unlockAcrossHydration(thumbprint)).toEqual({
        type: "UNLOCK_VAULT",
        ok: false,
        error: "VAULT_LOCKED",
      });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(
        expect.objectContaining({ hasToken: false, vaultUnlocked: false }),
      );
    });

    it("positive control: with a matching binding the restored session stays and the unlock commits", async () => {
      const thumbprint = await restoreWithHeldThumbprint(STATIC_TEST_JKT);

      expect(await unlockAcrossHydration(thumbprint)).toEqual({ type: "UNLOCK_VAULT", ok: true });
      expect(await sendMessage({ type: "GET_STATUS" })).toEqual(
        expect.objectContaining({ hasToken: true, vaultUnlocked: true }),
      );
    });
  });

  // ── registerActivity / hydrate tail: the vault-lock alarm is a sink ──

  describe("vault-lock alarm re-arm (registerActivity, hydrate tail)", () => {
    it("registerActivity: a lock while reading the auto-lock policy arms no alarm", async () => {
      await unlockAndSettle();
      const hold = holdSettingsRead(chromeMock!.storage.local.get);
      void commandHandlers[0]("psso-epoch-activity");
      await hold.reached;
      chromeMock!.alarms.create.mockClear();
      await lock();
      hold.release();
      await flush();

      expect(vaultLockAlarms()).toEqual([]);
    });

    it("registerActivity positive control: released without a lock it re-arms the alarm", async () => {
      await unlockAndSettle();
      const hold = holdSettingsRead(chromeMock!.storage.local.get);
      void commandHandlers[0]("psso-epoch-activity");
      await hold.reached;
      chromeMock!.alarms.create.mockClear();
      hold.release();
      await flush();

      expect(vaultLockAlarms()).toEqual([[ALARM_VAULT_LOCK, { delayInMinutes: 15 }]]);
    });

    // A restored unlocked session with a tenant auto-lock of 0 (fall through to
    // the local setting) and a known logout policy, so hydrate reads settings
    // only for its tail and fetches no tenant policy.
    async function hydrateToTail(): Promise<ReturnType<typeof holdSettingsRead>> {
      vi.resetModules();
      chromeMock = installChromeMock();
      sessionStorageMocks.loadSession.mockResolvedValueOnce({
        token: "hydrated-tok",
        expiresAt: Date.now() + 3_600_000,
        userId: "user-1",
        vaultSecretKey: "00",
        tokenCnfJkt: STATIC_TEST_JKT,
        issuerUrl: "https://localhost:3000",
        tenantAutoLockMinutes: 0,
        requireVaultTimeoutLogout: false,
        personalKeyVersion: 1,
      } as unknown as SessionState);
      const derive = holdNextCall(cryptoMocks.deriveEncryptionKey);
      await loadBackground();
      await derive.reached;
      const tail = holdSettingsRead(chromeMock.storage.local.get);
      derive.release();
      await tail.reached;
      return tail;
    }

    it("hydrate tail: a lock while reading the auto-lock policy arms no alarm and starts no keepalive", async () => {
      const tail = await hydrateToTail();
      await commandHandlers[0](CMD_LOCK_VAULT);
      tail.release();
      await flush();

      expect(vaultLockAlarms()).toEqual([]);
      expect(keepaliveStarts()).toEqual([]);
    });

    it("hydrate tail positive control: released without a lock it arms the alarm", async () => {
      const tail = await hydrateToTail();
      tail.release();
      await flush();

      expect(vaultLockAlarms()).toEqual([[ALARM_VAULT_LOCK, { delayInMinutes: 15 }]]);
    });

    it("hydrate keepalive: a lock while the offscreen document is created starts no keepalive", async () => {
      const tail = await hydrateToTail();
      const hold = holdKeepaliveOffscreen();
      tail.release();
      await hold.reached;
      await commandHandlers[0](CMD_LOCK_VAULT);
      hold.release();
      await flush();

      expect(keepaliveStarts()).toEqual([]);
    });

    it("hydrate keepalive positive control: released without a lock it starts the keepalive", async () => {
      const tail = await hydrateToTail();
      const hold = holdKeepaliveOffscreen();
      tail.release();
      await hold.reached;
      hold.release();
      await flush();

      expect(keepaliveStarts()).toHaveLength(1);
    });
  });

  // ── updateBadgeForTab: no per-host count written by a superseded update ──

  describe("updateBadgeForTab", () => {
    const TAB = 5;
    const PAGE = "https://example.com/page";

    beforeEach(() => {
      serve(
        { id: "pw-badge", blob: "badge-blob", overview: "badge-ov", entryType: EXT_ENTRY_TYPE.LOGIN },
        {},
        LOGIN_OVERVIEW,
      );
    });

    // serverUrl is https://localhost:3000, so this is the app's own page.
    const OWN_APP_PAGE = "https://localhost:3000/dashboard";

    async function holdBadgeUpdate(url = PAGE) {
      await unlockAndSettle();
      await sendMessage({ type: "FETCH_PASSWORDS" });
      const hold = holdNextCall(chromeMock!.storage.local.get, (key: unknown) => key === "serverUrl");
      tabUpdatedHandlers[0](TAB, { status: "complete" }, { id: TAB, url });
      await hold.reached;
      return hold;
    }
    const tabWrites = () =>
      (chromeMock!.action.setBadgeText.mock.calls as unknown[][])
        .map(([arg]) => arg as { tabId?: number; text?: string })
        .filter((arg) => arg.tabId === TAB);
    const countWrites = () => tabWrites().filter((arg) => arg.text === "1");

    // clearVault clears the per-tab badges so the global locked badge shows;
    // even an empty per-tab text written after it would hide that badge again.
    it.each([
      ["a page with a match", PAGE],
      ["the app's own page", OWN_APP_PAGE],
    ])("a lock during isOwnAppPage writes nothing to the tab's badge for %s, not even an empty text", async (_name, url) => {
      const hold = await holdBadgeUpdate(url);
      await lock();
      chromeMock!.action.setBadgeText.mockClear();
      hold.release();
      await flush();

      expect(tabWrites()).toEqual([]);
    });

    it("positive control: released without a lock the app's own page gets the empty per-tab text", async () => {
      const hold = await holdBadgeUpdate(OWN_APP_PAGE);
      chromeMock!.action.setBadgeText.mockClear();
      hold.release();
      await flush();

      expect(tabWrites()).toEqual([{ text: "", tabId: TAB }]);
    });

    it("a lock (and re-unlock) during isOwnAppPage writes no count from the stale update", async () => {
      const hold = await holdBadgeUpdate();
      await lock();
      expect(await unlock()).toEqual({ type: "UNLOCK_VAULT", ok: true });
      await sendMessage({ type: "FETCH_PASSWORDS" });
      chromeMock!.action.setBadgeText.mockClear();
      hold.release();
      await flush();

      expect(countWrites()).toEqual([]);
    });

    it("positive control: released without a lock it writes the count", async () => {
      const hold = await holdBadgeUpdate();
      chromeMock!.action.setBadgeText.mockClear();
      hold.release();
      await flush();

      expect(countWrites()).toHaveLength(1);
    });
  });

  // ── Wiring: the real swFetch refuses a deps module's stale epoch ──

  describe("swFetch wiring for the deps modules (A12, A15) and its retries", () => {
    const isOverviewPlaintext = (marker: string) => (plaintext: unknown) =>
      typeof plaintext === "string" && plaintext.includes(marker) && !plaintext.includes("passkeyPrivateKeyJwk");

    const saveLogin = () =>
      sendMessageWithSender(
        { type: "SAVE_LOGIN", username: "dave", password: "a12-secret" },
        { frameId: 0, url: "https://example.org/login", tab: { id: 1, url: "https://example.org/login" } },
      );

    it("login-save: SAVE_LOGIN straddling a lock POSTs nothing and answers VAULT_LOCKED", async () => {
      await unlockAndSettle();
      const hold = holdNextCall(cryptoMocks.encryptData, isOverviewPlaintext('"urlHost"'));
      const pending = saveLogin();
      await hold.reached;
      await lock();
      hold.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: false, error: "VAULT_LOCKED" });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(0);
    });

    it("login-save positive control: released without a lock it POSTs", async () => {
      await unlockAndSettle();
      const hold = holdNextCall(cryptoMocks.encryptData, isOverviewPlaintext('"urlHost"'));
      const pending = saveLogin();
      await hold.reached;
      hold.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
    });

    // swFetch's 401 retries resend the same encrypted body; each re-asserts the
    // epoch first. The POST is held and answered 401 so the retry path runs.
    const isPasswordsPost = (url: string, init?: RequestInit) =>
      String(url).endsWith(EXT_API_PATH.PASSWORDS) && init?.method === "POST";
    const unauthorized = () => ({ ok: false, status: 401, json: async () => ({ error: "UNAUTHORIZED" }) });
    const refreshViaAlarm = async () => {
      const before = fetchCalls(EXT_API_PATH.EXTENSION_TOKEN_REFRESH);
      alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
      await vi.waitFor(() => expect(fetchCalls(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)).toBe(before + 1));
      await flush();
    };

    // The send's last await is its DPoP proof: swFetchAuthenticated checks the
    // epoch after signing, immediately before fetch. A check made before the
    // signing call would let a lock during it through.
    const holdPasswordsPostProof = () =>
      holdNextCall(dpopKeyMocks.signDpopProof, ({ route, method }: { route: string; method: string }) =>
        route === EXT_API_PATH.PASSWORDS && method === "POST");

    it("swFetch: a lock while the POST's proof is signed sends no POST", async () => {
      await unlockAndSettle();
      const proof = holdPasswordsPostProof();
      const pending = saveLogin();
      await proof.reached;
      await lock();
      proof.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: false, error: "VAULT_LOCKED" });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(0);
    });

    it("swFetch positive control: the held proof released without a lock sends the POST", async () => {
      await unlockAndSettle();
      const proof = holdPasswordsPostProof();
      const pending = saveLogin();
      await proof.reached;
      proof.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
    });

    // The rotated-token retry: the first POST is answered 401 after a refresh
    // rotated the token; the retry's proof is then held.
    async function parkRotatedTokenRetryAtProof() {
      await unlockAndSettle();
      const post = holdNextCall(fetchMock, isPasswordsPost, { result: unauthorized });
      const pending = saveLogin();
      await post.reached;
      await refreshViaAlarm();
      const retryProof = holdPasswordsPostProof();
      post.release();
      await retryProof.reached;
      return { pending, retryProof };
    }

    it("swFetch: a lock while the rotated-token retry's proof is signed sends no retry", async () => {
      const { pending, retryProof } = await parkRotatedTokenRetryAtProof();
      await lock();
      retryProof.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: false, error: "VAULT_LOCKED" });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
    });

    it("swFetch positive control: the rotated-token retry's held proof released without a lock is sent", async () => {
      const { pending, retryProof } = await parkRotatedTokenRetryAtProof();
      retryProof.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(2);
    });

    it("swFetch: the retry after a concurrent token rotation is not sent across a lock", async () => {
      await unlockAndSettle();
      const hold = holdNextCall(fetchMock, isPasswordsPost, { result: unauthorized });
      const pending = saveLogin();
      await hold.reached;
      await refreshViaAlarm();
      await lock();
      hold.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: false, error: "VAULT_LOCKED" });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
    });

    it("swFetch positive control: without a lock the rotated-token retry is sent", async () => {
      await unlockAndSettle();
      const hold = holdNextCall(fetchMock, isPasswordsPost, { result: unauthorized });
      const pending = saveLogin();
      await hold.reached;
      await refreshViaAlarm();
      hold.release();

      expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(2);
    });

    describe("near-expiry refresh-and-retry", () => {
      afterEach(() => {
        vi.restoreAllMocks();
      });
      // 14 minutes on: inside the refresh buffer of the 15-minute token the
      // unlock's refresh issued, still before its expiry.
      const nearExpiry = () => {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 14 * 60_000);
      };

      it("swFetch: the retry after a near-expiry refresh is not sent across a lock", async () => {
        await unlockAndSettle();
        const hold = holdNextCall(fetchMock, isPasswordsPost, { result: unauthorized });
        const pending = saveLogin();
        await hold.reached;
        await lock();
        nearExpiry();
        hold.release();

        expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: false, error: "VAULT_LOCKED" });
        expect(fetchCalls(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)).toBe(2);
        expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
      });

      it("swFetch positive control: without a lock the near-expiry retry is sent", async () => {
        await unlockAndSettle();
        const hold = holdNextCall(fetchMock, isPasswordsPost, { result: unauthorized });
        const pending = saveLogin();
        await hold.reached;
        nearExpiry();
        hold.release();

        expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });
        expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(2);
      });

      // The first POST is answered 401 near expiry; the refresh runs, and the
      // retry's proof is held.
      async function parkNearExpiryRetryAtProof() {
        await unlockAndSettle();
        const post = holdNextCall(fetchMock, isPasswordsPost, { result: unauthorized });
        const pending = saveLogin();
        await post.reached;
        nearExpiry();
        const retryProof = holdPasswordsPostProof();
        post.release();
        await retryProof.reached;
        return { pending, retryProof };
      }

      it("swFetch: a lock while the near-expiry retry's proof is signed sends no retry", async () => {
        const { pending, retryProof } = await parkNearExpiryRetryAtProof();
        await lock();
        retryProof.release();

        expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: false, error: "VAULT_LOCKED" });
        expect(fetchCalls(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)).toBe(2);
        expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
      });

      it("swFetch positive control: the near-expiry retry's held proof released without a lock is sent", async () => {
        const { pending, retryProof } = await parkNearExpiryRetryAtProof();
        retryProof.release();

        expect(await pending).toEqual({ type: "SAVE_LOGIN", ok: true, error: undefined });
        expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(2);
      });
    });

    const createPasskey = () =>
      sendMessageWithSender(
        {
          type: "PASSKEY_CREATE_CREDENTIAL",
          rpId: "example.com",
          rpName: "Example",
          userId: "dXNlci0x",
          userName: "alice@example.com",
          userDisplayName: "Alice",
          excludeCredentialIds: [],
          clientDataJSON: JSON.stringify({
            type: "webauthn.create",
            challenge: "Y2hhbGxlbmdl",
            origin: "https://example.com",
          }),
        },
        { frameId: 0, tab: { id: 9, url: "https://example.com/register" }, url: "https://example.com/register" },
      );

    it("passkey-provider: PASSKEY_CREATE_CREDENTIAL straddling a lock POSTs nothing and answers VAULT_LOCKED", async () => {
      await unlockAndSettle();
      const hold = holdNextCall(cryptoMocks.encryptData, isOverviewPlaintext('"relyingPartyId"'));
      const pending = createPasskey();
      await hold.reached;
      await lock();
      hold.release();

      expect(await pending).toEqual({ type: "PASSKEY_CREATE_CREDENTIAL", ok: false, error: "VAULT_LOCKED" });
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(0);
    });

    it("passkey-provider positive control: released without a lock it POSTs", async () => {
      await unlockAndSettle();
      const hold = holdNextCall(cryptoMocks.encryptData, isOverviewPlaintext('"relyingPartyId"'));
      const pending = createPasskey();
      await hold.reached;
      hold.release();

      expect(await pending).toEqual(expect.objectContaining({ type: "PASSKEY_CREATE_CREDENTIAL", ok: true }));
      expect(fetchCalls(EXT_API_PATH.PASSWORDS, "POST")).toBe(1);
    });
  });
});

// ── PASSKEY_REQUIRED (#963) ──────────────────────────────────────────────
describe("PASSKEY_REQUIRED refusal ends the connection", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
  });

  // A fresh Response per call: a body can be read once. Routes a test does not
  // care about answer 500, which no path treats as a reason to disconnect (a
  // 200 "{}" would make a background refresh install an undefined token).
  const passkeyRequired = () =>
    new Response(JSON.stringify({ error: "PASSKEY_REQUIRED" }), { status: 403 });

  const UNLOCK_DATA = {
    userId: "user-1",
    accountSalt: "00",
    encryptedSecretKey: "aa",
    secretKeyIv: "bb",
    secretKeyAuthTag: "cc",
    verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
  };

  // A refusal that reports when the classifier's read of its body (from the
  // clone) has finished. Everything the extension does with the verdict after
  // that read is microtasks, so one macrotask later the decision has been made.
  function trackedRefusal(error: string): { res: Response; bodyRead: Promise<void> } {
    const bodyRead = deferred<void>();
    const res = new Response(JSON.stringify({ error }), { status: 403 });
    const clone = res.clone.bind(res);
    res.clone = () => {
      const copy = clone();
      const json = copy.json.bind(copy);
      copy.json = () => json().finally(() => bodyRead.resolve());
      return copy;
    };
    return { res, bodyRead: bodyRead.promise };
  }
  const afterMicrotasks = () => new Promise((r) => setTimeout(r, 0));

  function revokeCalls(mock: { mock: { calls: unknown[][] } }, token: string): number {
    return mock.mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith(EXT_API_PATH.EXTENSION_TOKEN) &&
        (init as RequestInit | undefined)?.method === "DELETE" &&
        bearerOf(init).includes(token),
    ).length;
  }

  async function status(): Promise<{ hasToken: boolean; vaultUnlocked: boolean; disconnectReason?: string | null }> {
    return (await sendMessage({ type: "GET_STATUS" })) as {
      hasToken: boolean;
      vaultUnlocked: boolean;
      disconnectReason?: string | null;
    };
  }

  it("a refused API call disconnects with the passkey reason, revokes the token and stops refreshing", async () => {
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-pk",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS)) return passkeyRequired();
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await vi.waitFor(async () => expect((await status()).hasToken).toBe(false));

    expect((await status()).disconnectReason).toBe(DISCONNECT_REASON.PASSKEY_REQUIRED);
    await vi.waitFor(() => expect(revokeCalls(fetchMock, "tok-pk")).toBe(1));
    expect(chromeMock!.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_REFRESH);
    // The TTL alarm would otherwise later overwrite the reason with EXPIRED.
    expect(chromeMock!.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_TTL);

    // swFetch's only retry branch runs before the classification, and the
    // revoke awaited above is issued after it: any retry would be counted here.
    expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-pk")).toBe(1);
    expect(callsWith(fetchMock, EXT_API_PATH.EXTENSION_TOKEN_REFRESH, "tok-pk")).toBe(0);
  });

  it("control: a 403 with another error code leaves the connection in place", async () => {
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-403",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const refusal = trackedRefusal("FORBIDDEN");
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS)) return refusal.res;
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await refusal.bodyRead;
    await afterMicrotasks();

    expect((await status()).hasToken).toBe(true);
    expect(revokeCalls(fetchMock, "tok-403")).toBe(0);
  });

  it("a refused password list locks and disconnects with the passkey reason", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
        return new Response(JSON.stringify(UNLOCK_DATA), { status: 200 });
      }
      if (url.endsWith(EXT_API_PATH.PASSWORDS)) return passkeyRequired();
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    applyToken("tok-list", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    expect((await status()).vaultUnlocked).toBe(true);

    const res = (await sendMessage({ type: "FETCH_PASSWORDS" })) as { entries: unknown };
    expect(res.entries).toBeNull();

    const after = await status();
    expect(after).toEqual(expect.objectContaining({ hasToken: false, vaultUnlocked: false }));
    await vi.waitFor(async () =>
      expect((await status()).disconnectReason).toBe(DISCONNECT_REASON.PASSKEY_REQUIRED),
    );
  });

  it("a refused unlock-presence report disconnects with the passkey reason", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_VERIFY)) return passkeyRequired();
      if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
        return new Response(JSON.stringify(UNLOCK_DATA), { status: 200 });
      }
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    applyToken("tok-verify", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });

    await vi.waitFor(async () => expect((await status()).hasToken).toBe(false));
    expect((await status()).disconnectReason).toBe(DISCONNECT_REASON.PASSKEY_REQUIRED);
  });

  it("a refused token refresh records the passkey reason, not a revocation", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) return passkeyRequired();
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    applyToken("tok-refresh", Date.now() + 600_000, STATIC_TEST_JKT);
    chromeMock!.alarms.create.mockClear();
    alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });

    await vi.waitFor(async () => expect((await status()).hasToken).toBe(false));
    expect((await status()).disconnectReason).toBe(DISCONNECT_REASON.PASSKEY_REQUIRED);
    // No further refresh is scheduled.
    expect(chromeMock!.alarms.create).not.toHaveBeenCalledWith(ALARM_TOKEN_REFRESH, expect.anything());
  });

  it("does not end a newer connection when an older connection's call is refused", async () => {
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((r) => { releaseStatus = r; });
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-old",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const refusal = trackedRefusal("PASSKEY_REQUIRED");
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS) && bearerOf(init).includes("tok-old")) {
        await statusGate;
        return refusal.res;
      }
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await vi.waitFor(() =>
      expect(callsWith(fetchMock, EXT_API_PATH.VAULT_STATUS, "tok-old")).toBe(1),
    );
    applyToken("tok-new", Date.now() + 600_000, STATIC_TEST_JKT);
    releaseStatus();
    // The refusal was read and judged; only the generation guard keeps it from
    // ending tok-new.
    await refusal.bodyRead;
    await afterMicrotasks();

    expect((await status()).hasToken).toBe(true);
    expect(revokeCalls(fetchMock, "tok-new")).toBe(0);
  });

  it("reconnecting clears the recorded passkey reason", async () => {
    sessionStorageMocks.loadSession.mockResolvedValueOnce({
      token: "tok-before",
      expiresAt: Date.now() + 600_000,
      userId: "u-1",
      tokenCnfJkt: STATIC_TEST_JKT,
      issuerUrl: "https://localhost:3000",
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes(EXT_API_PATH.VAULT_STATUS) && bearerOf(init).includes("tok-before")) {
        return passkeyRequired();
      }
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await loadBackground();
    await vi.waitFor(async () =>
      expect((await status()).disconnectReason).toBe(DISCONNECT_REASON.PASSKEY_REQUIRED),
    );

    applyToken("tok-after", Date.now() + 600_000, STATIC_TEST_JKT);
    await vi.waitFor(async () => {
      const stored = await chrome.storage.session.get(DISCONNECT_REASON_KEY);
      expect(stored[DISCONNECT_REASON_KEY]).toBeUndefined();
    });
    expect((await status()).hasToken).toBe(true);
  });
});

describe("a stale TTL alarm keeps the recorded disconnect reason", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    chromeMock = installChromeMock();
  });

  async function reason(): Promise<string | null | undefined> {
    const res = (await sendMessage({ type: "GET_STATUS" })) as {
      hasToken: boolean;
      disconnectReason?: string | null;
    };
    expect(res.hasToken).toBe(false);
    return res.disconnectReason;
  }

  // The alarm handler awaits the (settled) hydration promise and then acts
  // synchronously; a macrotask later its effect, if any, has been recorded.
  const alarmHandled = () => new Promise((r) => setTimeout(r, 0));

  it("a refresh refused as FORBIDDEN clears the TTL alarm and stays REVOKED if it fires anyway", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.EXTENSION_TOKEN_REFRESH)) {
          return new Response(JSON.stringify({ error: "FORBIDDEN" }), { status: 403 });
        }
        return new Response("{}", { status: 500 });
      }),
    );
    await loadBackground();
    applyToken("tok-ttl-revoked", Date.now() + 600_000, STATIC_TEST_JKT);
    chromeMock!.alarms.clear.mockClear();
    alarmHandlers[0]({ name: ALARM_TOKEN_REFRESH });
    await vi.waitFor(async () => expect(await reason()).toBe(DISCONNECT_REASON.REVOKED));
    expect(chromeMock!.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_TTL);

    // A TTL alarm whose removal raced the clear still fires.
    alarmHandlers[0]({ name: ALARM_TOKEN_TTL });
    await alarmHandled();

    expect(await reason()).toBe(DISCONNECT_REASON.REVOKED);
  });

  it("a timeout logout clears the TTL alarm and stays TIMEOUT_LOGOUT if it fires anyway", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes(EXT_API_PATH.VAULT_UNLOCK_DATA)) {
          return new Response(
            JSON.stringify({
              userId: "user-1",
              accountSalt: "00",
              encryptedSecretKey: "aa",
              secretKeyIv: "bb",
              secretKeyAuthTag: "cc",
              verificationArtifact: { ciphertext: "11", iv: "22", authTag: "33" },
              requireVaultTimeoutLogout: true,
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 500 });
      }),
    );
    await loadBackground();
    applyToken("tok-ttl-logout", Date.now() + 600_000, STATIC_TEST_JKT);
    await sendMessage({ type: "UNLOCK_VAULT", passphrase: "pw" });
    chromeMock!.alarms.clear.mockClear();
    alarmHandlers[0]({ name: ALARM_VAULT_LOCK });
    await vi.waitFor(async () => expect(await reason()).toBe(DISCONNECT_REASON.TIMEOUT_LOGOUT));
    expect(chromeMock!.alarms.clear).toHaveBeenCalledWith(ALARM_TOKEN_TTL);

    alarmHandlers[0]({ name: ALARM_TOKEN_TTL });
    await alarmHandled();

    expect(await reason()).toBe(DISCONNECT_REASON.TIMEOUT_LOGOUT);
  });

  it("control: the TTL alarm still ends a live connection as EXPIRED", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    await loadBackground();
    applyToken("tok-ttl-live", Date.now() + 600_000, STATIC_TEST_JKT);

    alarmHandlers[0]({ name: ALARM_TOKEN_TTL });

    await vi.waitFor(async () => expect(await reason()).toBe(DISCONNECT_REASON.EXPIRED));
  });
});
