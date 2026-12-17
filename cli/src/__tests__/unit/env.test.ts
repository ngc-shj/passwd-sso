import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { shellQuote } from "../../lib/shell-quote.js";

vi.mock("../../lib/secrets-config.js", () => ({
  loadSecretsConfig: vi.fn(),
  getSecretsServerUrl: vi.fn(),
  getPasswordPath: vi.fn(),
}));

vi.mock("../../lib/api-client.js", () => ({
  getToken: vi.fn(),
  getTokenServerUrl: vi.fn(),
}));

vi.mock("../../commands/unlock.js", () => ({
  autoUnlockIfNeeded: vi.fn(),
}));

vi.mock("../../lib/vault-state.js", () => ({
  getEncryptionKey: vi.fn(),
  getUserId: vi.fn(),
}));

vi.mock("../../lib/crypto.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/crypto.js")>()),
  decryptData: vi.fn(),
}));

vi.mock("../../lib/output.js", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  table: vi.fn(),
  json: vi.fn(),
  masked: vi.fn(),
}));

const { loadSecretsConfig, getSecretsServerUrl, getPasswordPath } = await import("../../lib/secrets-config.js");
const { getToken, getTokenServerUrl } = await import("../../lib/api-client.js");
const { autoUnlockIfNeeded } = await import("../../commands/unlock.js");
const { getEncryptionKey, getUserId } = await import("../../lib/vault-state.js");
const output = await import("../../lib/output.js");
const { decryptData } = await import("../../lib/crypto.js");
const { envCommand } = await import("../../commands/env.js");

describe("envCommand", () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let exitCode: number | undefined;

  beforeEach(() => {
    exitCode = undefined;
    vi.mocked(loadSecretsConfig).mockReset();
    vi.mocked(getSecretsServerUrl).mockReset();
    vi.mocked(getPasswordPath).mockReset();
    vi.mocked(getToken).mockReset();
    vi.mocked(getTokenServerUrl).mockReset();
    vi.mocked(autoUnlockIfNeeded).mockReset();
    vi.mocked(getEncryptionKey).mockReset();
    vi.mocked(getUserId).mockReset();
    vi.mocked(output.error).mockReset();
    vi.mocked(output.warn).mockReset();
    vi.unstubAllGlobals();

    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCode = code;
      throw new Error("__exit__");
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("exits with code 1 when loadSecretsConfig throws", async () => {
    vi.mocked(loadSecretsConfig).mockImplementation(() => {
      throw new Error("placeholder entry ID");
    });

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("placeholder entry ID"),
    );
  });

  it("exits with code 1 when getSecretsServerUrl throws (no saved login)", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: {},
    });
    vi.mocked(getSecretsServerUrl).mockImplementation(() => {
      throw new Error("Server URL not configured. Run `passwd-sso login -s <server-url>` once to configure it.");
    });

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("Server URL not configured"),
    );
  });

  it("exits with code 1 when no token and no apiKey", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({ secrets: {} });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://example.com");
    vi.mocked(getToken).mockResolvedValue(null);

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(vi.mocked(getToken)).toHaveBeenCalled();
    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("Not logged in"),
    );
  });

  it("exits with code 1 when vault is not unlocked", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: {},
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://example.com");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(false);

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(vi.mocked(autoUnlockIfNeeded)).toHaveBeenCalled();
    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("Vault is not unlocked"),
    );
  });

  // Tokens go only to the server that issued them; an apiKey uses the
  // secrets-config server as before.
  it("fails on a decrypted blob that is not JSON without surfacing any of its text", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://config.example.com");
    vi.mocked(getTokenServerUrl).mockReturnValue("https://issuer.example.com");
    vi.mocked(getToken).mockResolvedValue("login-token" as never);
    vi.mocked(getPasswordPath).mockReturnValue("/api/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "entry-1", aadVersion: 1, encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" } }),
    }));
    vi.mocked(decryptData).mockResolvedValue('{"password":S3cr3t-Passw0rd-VeryLong}');

    const err = await envCommand({ format: "json" }).then(() => null, (e: unknown) => e);
    expect(String((err as Error).message)).toBe("Entry entry-1 is not valid JSON.");
    expect(String((err as Error).message)).not.toContain("S3cr3t");
  });

  it("fetches from the credential server when using a login token", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://config.example.com");
    vi.mocked(getTokenServerUrl).mockReturnValue("https://issuer.example.com");
    vi.mocked(getToken).mockResolvedValue("login-token" as never);
    vi.mocked(getPasswordPath).mockReturnValue("/api/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: "NOT_FOUND" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://issuer.example.com/api/passwords/entry-1");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer login-token");
  });

  it("reports a refused redirect on the entry fetch with the server and the fix", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://config.example.com");
    vi.mocked(getPasswordPath).mockReturnValue("/api/v1/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: new Error("unexpected redirect") })));

    await expect(envCommand({ format: "shell" })).rejects.toThrow(
      "The server at https://config.example.com redirected the request",
    );
  });

  it("fetches from the secrets-config server when using an apiKey", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://config.example.com");
    vi.mocked(getTokenServerUrl).mockReturnValue("https://issuer.example.com");
    vi.mocked(getPasswordPath).mockReturnValue("/api/v1/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: "NOT_FOUND" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(fetchMock.mock.calls[0][0]).toBe("https://config.example.com/api/v1/passwords/entry-1");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer api_test");
  });

  // C1: a 403 PASSKEY_REQUIRED body from the v1 entry fetch prints a
  // dedicated message rather than the generic "HTTP <status>" line.
  it("prints the passkey message when the entry fetch answers 403 PASSKEY_REQUIRED", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://example.com");
    vi.mocked(getPasswordPath).mockReturnValue("/api/v1/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ error: "PASSKEY_REQUIRED" }),
      }),
    );

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("requires a passkey"),
    );
    expect(vi.mocked(output.error)).not.toHaveBeenCalledWith(
      expect.stringContaining("HTTP 403"),
    );
  });

  // T-4: a non-passkey 403 (e.g. insufficient API key scope) must NOT be
  // mistaken for the passkey message — only the generic "HTTP 403" line.
  it("prints the generic HTTP status for a 403 that is not PASSKEY_REQUIRED", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://example.com");
    vi.mocked(getPasswordPath).mockReturnValue("/api/v1/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ error: "API_KEY_SCOPE_INSUFFICIENT" }),
      }),
    );

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("HTTP 403"),
    );
    expect(vi.mocked(output.error)).not.toHaveBeenCalledWith(
      expect.stringContaining("requires a passkey"),
    );
  });

  // Paired with the cell above: a generic (non-passkey) failure still prints
  // the HTTP status, unchanged.
  it("prints the HTTP status for a generic entry-fetch failure", async () => {
    vi.mocked(loadSecretsConfig).mockReturnValue({
      apiKey: "api_test",
      secrets: { FOO: { entry: "entry-1", field: "password" } },
    });
    vi.mocked(getSecretsServerUrl).mockReturnValue("https://example.com");
    vi.mocked(getPasswordPath).mockReturnValue("/api/v1/passwords/entry-1");
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue({} as never);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ error: "NOT_FOUND" }),
      }),
    );

    await expect(envCommand({ format: "shell" })).rejects.toThrow();

    expect(exitCode).toBe(1);
    expect(vi.mocked(output.error)).toHaveBeenCalledWith(
      expect.stringContaining("HTTP 404"),
    );
  });
});

// C3 — the shared quoting helper (promoted verbatim from this file's former
// private `shellEscape`, I3.3). The shell is the oracle: this asserts a
// round-trip through a real /bin/sh, not an expected quoting spelling.
describe("shellQuote (promoted from env.ts, C3)", () => {
  const ADVERSARIAL_VALUES = [
    "a b",
    "a'b",
    'a"b',
    "$(id)",
    "`id`",
    "a;rm -rf /",
    "a\nb",
    "a&b",
    "~/x",
    "!x",
    "",
  ];

  it.each(ADVERSARIAL_VALUES)("round-trips %j through a real shell", (value) => {
    const quoted = shellQuote(value);
    const out = execFileSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], {
      encoding: "utf-8",
    });
    expect(out).toBe(value);
  });

  it("leaves a value in the safe charset unquoted", () => {
    expect(shellQuote("/tmp/eval.sock")).toBe("/tmp/eval.sock");
  });
});
