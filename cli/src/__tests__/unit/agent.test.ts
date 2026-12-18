import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// --- Mocks ---
vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

vi.mock("./agent-decrypt.js", () => ({
  decryptAgentCommand: vi.fn(),
}));

vi.mock("../../commands/agent-decrypt.js", () => ({
  decryptAgentCommand: vi.fn(),
}));

vi.mock("../../commands/unlock.js", () => ({
  autoUnlockIfNeeded: vi.fn(),
  readPassphrase: vi.fn(),
  unlockWithPassphrase: vi.fn(),
}));

vi.mock("../../lib/vault-state.js", () => ({
  getEncryptionKey: vi.fn(),
  getUserId: vi.fn(),
  getSecretKeyBytes: vi.fn(),
  setEncryptionKey: vi.fn(),
  isUnlocked: vi.fn(),
}));

vi.mock("../../lib/api-client.js", () => ({
  apiRequest: vi.fn(),
  assertLoggedIn: vi.fn(),
}));

vi.mock("../../lib/crypto.js", async (importOriginal) => ({
  parseDecryptedJson: (await importOriginal<typeof import("../../lib/crypto.js")>()).parseDecryptedJson,
  decryptData: vi.fn(),
  hexEncode: vi.fn(() => "deadbeef"),
  hexDecode: vi.fn(() => new Uint8Array(0)),
  deriveEncryptionKey: vi.fn(),
}));

vi.mock("../../lib/crypto-aad.js", () => ({
  buildPersonalEntryAAD: vi.fn(() => new Uint8Array(0)),
}));

vi.mock("../../lib/ssh-key-agent.js", () => ({
  loadKey: vi.fn(),
  clearKeys: vi.fn(),
}));

vi.mock("../../lib/ssh-agent-socket.js", () => ({
  startAgent: vi.fn(() => "/tmp/test-ssh.sock"),
  stopAgent: vi.fn(),
  setAgentDeps: vi.fn(),
}));

vi.mock("../../lib/ssh-sign-authorizer.js", () => ({
  authorizeSign: vi.fn(),
}));

vi.mock("../../lib/ssh-confirm.js", () => ({
  confirmSign: vi.fn(),
}));

vi.mock("../../lib/output.js", () => ({
  error: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  warn: vi.fn(),
}));

const { spawn } = await import("node:child_process");
const { decryptAgentCommand } = await import("../../commands/agent-decrypt.js");
const { autoUnlockIfNeeded, readPassphrase } = await import("../../commands/unlock.js");
const { getEncryptionKey, getUserId, getSecretKeyBytes, isUnlocked } = await import("../../lib/vault-state.js");
const { apiRequest, assertLoggedIn } = await import("../../lib/api-client.js");
const { decryptData } = await import("../../lib/crypto.js");
const { loadKey } = await import("../../lib/ssh-key-agent.js");
const { startAgent } = await import("../../lib/ssh-agent-socket.js");
const output = await import("../../lib/output.js");

const { agentCommand, foregroundHintLines } = await import("../../commands/agent.js");

describe("agentCommand", () => {
  let stdoutOutput: string;
  let exitCode: number | undefined;

  beforeEach(() => {
    stdoutOutput = "";
    exitCode = undefined;
    vi.clearAllMocks();

    vi.spyOn(process.stdout, "write").mockImplementation((msg) => {
      stdoutOutput += String(msg);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      exitCode = code;
      throw new Error(`process.exit(${code})`);
    });
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      stdoutOutput += String(msg) + "\n";
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("delegates to decryptAgentCommand when opts.decrypt is true", async () => {
    vi.mocked(decryptAgentCommand).mockResolvedValue(undefined);

    await agentCommand({ decrypt: true, eval: true });

    expect(decryptAgentCommand).toHaveBeenCalledWith({ eval: true });
    expect(autoUnlockIfNeeded).not.toHaveBeenCalled();
  });

  it("exits when autoUnlockIfNeeded returns false", async () => {
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(false);

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("Vault is locked"),
    );
  });

  it("exits when getEncryptionKey returns null", async () => {
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue(null);

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("Encryption key not available"),
    );
  });

  it("exits when API returns error fetching SSH keys", async () => {
    const mockKey = { type: "secret" } as unknown as CryptoKey;
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue(mockKey);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.mocked(apiRequest).mockResolvedValue({ ok: false, status: 500, data: [] });

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("Failed to fetch SSH keys"),
    );
  });

  it("exits when no SSH keys found (empty array)", async () => {
    const mockKey = { type: "secret" } as unknown as CryptoKey;
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue(mockKey);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.mocked(apiRequest).mockResolvedValue({ ok: true, status: 200, data: [] });

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("No SSH keys found"),
    );
  });

  it("exits when no valid SSH keys could be loaded (all fail to decrypt)", async () => {
    const mockKey = { type: "secret" } as unknown as CryptoKey;
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue(mockKey);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.mocked(apiRequest).mockResolvedValue({
      ok: true,
      status: 200,
      data: [
        {
          id: "entry-1",
          entryType: "SSH_KEY",
          encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
          aadVersion: 1,
        },
      ],
    });

    // decryptData throws → key not loaded
    vi.mocked(decryptData).mockRejectedValue(new Error("Decrypt failed"));

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("No valid SSH keys could be loaded"),
    );
  });

  it("warns about a blob that is not JSON without printing any of its text", async () => {
    const mockKey = { type: "secret" } as unknown as CryptoKey;
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue(mockKey);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.mocked(apiRequest).mockResolvedValue({
      ok: true,
      status: 200,
      data: [
        {
          id: "entry-1",
          entryType: "SSH_KEY",
          encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
          aadVersion: 0,
        },
      ],
    });
    vi.mocked(decryptData).mockResolvedValue('{"privateKey":S3cr3t-Passw0rd-VeryLong}');

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    const warned = vi.mocked(output.warn).mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).toContain("not valid JSON");
    expect(warned).not.toContain("S3cr3t");
  });

  it("exits when decrypted blob has no privateKey or publicKey", async () => {
    const mockKey = { type: "secret" } as unknown as CryptoKey;
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getEncryptionKey).mockReturnValue(mockKey);
    vi.mocked(getUserId).mockReturnValue("user-1");
    vi.mocked(apiRequest).mockResolvedValue({
      ok: true,
      status: 200,
      data: [
        {
          id: "entry-1",
          entryType: "SSH_KEY",
          encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
          aadVersion: 0,
        },
      ],
    });

    // Blob with no privateKey/publicKey — loadKey should not be called
    vi.mocked(decryptData).mockResolvedValue(JSON.stringify({ title: "My Key" }));

    await expect(agentCommand({})).rejects.toThrow("process.exit(1)");

    expect(loadKey).not.toHaveBeenCalled();
    expect(exitCode).toBe(1);
    expect(output.error).toHaveBeenCalledWith(
      expect.stringContaining("No valid SSH keys could be loaded"),
    );
  });

  describe("age key guard in loadSshKeys (C4)", () => {
    const FAKE_AGE_MARKER = "AGE-SECRET-KEY-1";
    const OPENSSH_PUBLIC_KEY = `ssh-ed25519 ${Buffer.from("openssh-test-blob").toString("base64")}`;

    function mockVaultWithBlobs(blobs: Record<string, unknown>[]) {
      vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
      vi.mocked(getEncryptionKey).mockReturnValue({ type: "secret" } as unknown as CryptoKey);
      vi.mocked(getUserId).mockReturnValue("user-1");
      vi.mocked(apiRequest).mockResolvedValue({
        ok: true,
        status: 200,
        data: blobs.map((_, i) => ({
          id: `entry-${i}`,
          entryType: "SSH_KEY",
          encryptedBlob: { ciphertext: "aa", iv: "bb", authTag: "cc" },
          // aadVersion 0 skips buildPersonalEntryAAD, whose VAULT_TYPE the crypto-aad mock does not export
          aadVersion: 0,
        })),
      });
      for (const blob of blobs) {
        vi.mocked(decryptData).mockResolvedValueOnce(JSON.stringify(blob));
      }
    }

    async function expectNothingLoaded(blob: Record<string, unknown>) {
      mockVaultWithBlobs([blob]);
      // If the guard regresses, a loaded key reaches startAgent and the foreground
      // loop would await forever; fail there at once instead of by test timeout.
      vi.mocked(startAgent).mockImplementation(() => {
        throw new Error("reached startAgent: an age entry was loaded");
      });
      vi.spyOn(globalThis, "setInterval").mockReturnValue(0 as unknown as NodeJS.Timeout);

      try {
        await expect(agentCommand({})).rejects.toThrow("process.exit(1)");
      } finally {
        vi.mocked(startAgent).mockImplementation(() => "/tmp/test-ssh.sock");
      }

      expect(loadKey).not.toHaveBeenCalled();
      expect(exitCode).toBe(1);
    }

    it("does not load an age entry whose publicKey has a second base64 token that parsePublicKeyBlob would accept", async () => {
      await expectNothingLoaded({
        keyType: "age",
        privateKey: `${FAKE_AGE_MARKER}NOT-A-REAL-KEY`,
        publicKey: "age1notarealrecipient AAAA",
      });
    });

    it("does not load an entry with keyType age even when its privateKey has no age marker", async () => {
      // keyType alone decides here: a passwd-sso JSON import can carry keyType "age"
      // with arbitrary privateKey text.
      await expectNothingLoaded({
        keyType: "age",
        privateKey: "opaque-imported-key-text",
        publicKey: "age1notarealrecipient AAAA",
      });
    });

    it("does not load an entry with null keyType whose privateKey is a multi-line age-keygen file", async () => {
      await expectNothingLoaded({
        keyType: null,
        privateKey: `# created: 1970-01-01T00:00:00Z\n# public key: age1notarealrecipient\n${FAKE_AGE_MARKER}NOT-A-REAL-KEY\n`,
        publicKey: "age1notarealrecipient AAAA",
      });
    });

    it("does not load an entry whose privateKey holds the lowercase age marker", async () => {
      await expectNothingLoaded({
        privateKey: `${FAKE_AGE_MARKER.toLowerCase()}not-a-real-key`,
        publicKey: "age1notarealrecipient AAAA",
      });
    });

    it("does not load an entry whose privateKey holds a post-quantum age secret", async () => {
      await expectNothingLoaded({
        privateKey: `AGE-SECRET-KEY-PQ-1${"NOT-A-REAL-KEY"}`,
        publicKey: "age1notarealrecipient AAAA",
      });
    });

    it("does not load an entry whose privateKey upper-cases to the age marker via a non-ASCII character", async () => {
      // "\u017f" (long s) upper-cases to "S"
      const marker = "AGE-\u017fECRET-KEY-1";
      expect(marker.toUpperCase()).toContain(FAKE_AGE_MARKER);
      await expectNothingLoaded({
        privateKey: `${marker}NOT-A-REAL-KEY`,
        publicKey: "age1notarealrecipient AAAA",
      });
    });

    it("still loads an OpenSSH entry in the same run as an age entry", async () => {
      vi.mocked(isUnlocked).mockReturnValue(true);
      // Foreground mode never resolves once keys are loaded; keep its lock-poll interval from leaking.
      vi.spyOn(globalThis, "setInterval").mockReturnValue(0 as unknown as NodeJS.Timeout);
      mockVaultWithBlobs([
        { keyType: "age", privateKey: `${FAKE_AGE_MARKER}NOT-A-REAL-KEY`, publicKey: "age1notarealrecipient AAAA" },
        { keyType: "ed25519", privateKey: "openssh-private-key-text", publicKey: OPENSSH_PUBLIC_KEY, comment: "c" },
      ]);

      void agentCommand({});
      // vi.waitFor polls with setInterval, which is stubbed above; yield to the event loop instead.
      for (let i = 0; i < 10 && vi.mocked(loadKey).mock.calls.length === 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(loadKey).toHaveBeenCalledTimes(1);

      expect(loadKey).toHaveBeenCalledWith(
        "entry-1",
        "openssh-private-key-text",
        expect.any(Buffer),
        "c",
        undefined,
        undefined,
      );
    });

    it("reports no loadable keys and exits 1 for an age-only vault", async () => {
      await expectNothingLoaded({
        keyType: "age",
        privateKey: `${FAKE_AGE_MARKER}NOT-A-REAL-KEY`,
        publicKey: "age1notarealrecipient AAAA",
      });
      expect(output.error).toHaveBeenCalledWith("No valid SSH keys could be loaded.");
    });
  });

  it("in eval mode, forks a detached daemon and prints SSH_AUTH_SOCK on the child's socketPath", async () => {
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
    vi.mocked(getSecretKeyBytes).mockReturnValue(new Uint8Array([1, 2, 3]));
    vi.mocked(getUserId).mockReturnValue("user-1");

    // Fake detached child: capture event handlers so the test can drive them.
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const fakeChild = {
      pid: 4242,
      send: vi.fn(),
      on: vi.fn((event: string, cb: (arg?: unknown) => void) => {
        handlers[event] = cb;
      }),
      unref: vi.fn(),
      disconnect: vi.fn(),
      kill: vi.fn(),
    };
    vi.mocked(spawn).mockReturnValue(fakeChild as unknown as ChildProcess);

    // forkDaemon registers handlers and returns (no infinite wait in the parent).
    await agentCommand({ eval: true });

    // Spawned detached with the daemon env flag and the vault secret sent via IPC.
    expect(spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({
        detached: true,
        env: expect.objectContaining({ _PSSO_SSH_DAEMON: "1" }),
      }),
    );
    expect(fakeChild.send).toHaveBeenCalledWith({ secretHex: "deadbeef", userId: "user-1" });

    // When the child reports its socket path, the parent prints the export
    // lines and exits(0) so `eval $(...)` returns.
    expect(() => handlers["message"]({ socketPath: "/tmp/eval.sock" })).toThrow(
      "process.exit(0)",
    );
    // shellQuote leaves a "safe" value (letters/digits/./-//:@ only) unquoted —
    // this path and this PID both fall in that safe charset.
    expect(stdoutOutput).toContain("SSH_AUTH_SOCK=/tmp/eval.sock;");
    expect(stdoutOutput).toContain("SSH_AGENT_PID=4242;");
    expect(fakeChild.unref).toHaveBeenCalled();
    expect(fakeChild.disconnect).toHaveBeenCalled();
    expect(exitCode).toBe(0);
  });

  describe("shell quoting of the eval-mode output (C3)", () => {
    it("foregroundHintLines quotes an awkward socket path so it round-trips through a real shell", async () => {
      const { execFileSync } = await vi.importActual<typeof import("node:child_process")>(
        "node:child_process",
      );
      const socketPath = "/tmp/a'b c.sock";
      const [exportLine] = foregroundHintLines(socketPath);

      const out = execFileSync(
        "/bin/sh",
        ["-c", `${exportLine}; printf '%s' "$SSH_AUTH_SOCK"`],
        { encoding: "utf-8" },
      );
      expect(out).toBe(socketPath);
    });

    it("eval-mode output for a socket path with a space and a single quote is eval-able and sets $SSH_AUTH_SOCK exactly", async () => {
      vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
      vi.mocked(getSecretKeyBytes).mockReturnValue(new Uint8Array([1, 2, 3]));
      vi.mocked(getUserId).mockReturnValue("user-1");

      const handlers: Record<string, (arg?: unknown) => void> = {};
      const fakeChild = {
        pid: 4242,
        send: vi.fn(),
        on: vi.fn((event: string, cb: (arg?: unknown) => void) => {
          handlers[event] = cb;
        }),
        unref: vi.fn(),
        disconnect: vi.fn(),
        kill: vi.fn(),
      };
      vi.mocked(spawn).mockReturnValue(fakeChild as unknown as ChildProcess);

      await agentCommand({ eval: true });

      const socketPath = "/tmp/a'b c.sock";
      expect(() => handlers["message"]({ socketPath })).toThrow("process.exit(0)");

      // stdoutOutput already ends in a newline after the trap line — no
      // separator is added, or a leading `;` after that newline would be a
      // syntax error.
      const emitted = stdoutOutput;
      const { execFileSync } = await vi.importActual<typeof import("node:child_process")>(
        "node:child_process",
      );
      const out = execFileSync("/bin/sh", ["-c", `${emitted}printf '%s' "$SSH_AUTH_SOCK"`], {
        encoding: "utf-8",
      });
      expect(out).toBe(socketPath);
    });

    it("firing the emitted trap removes exactly the reported socket and leaves a decoy file intact", async () => {
      vi.mocked(autoUnlockIfNeeded).mockResolvedValue(true);
      vi.mocked(getSecretKeyBytes).mockReturnValue(new Uint8Array([1, 2, 3]));
      vi.mocked(getUserId).mockReturnValue("user-1");

      const handlers: Record<string, (arg?: unknown) => void> = {};
      const fakeChild = {
        pid: 4242,
        send: vi.fn(),
        on: vi.fn((event: string, cb: (arg?: unknown) => void) => {
          handlers[event] = cb;
        }),
        unref: vi.fn(),
        disconnect: vi.fn(),
        kill: vi.fn(),
      };
      vi.mocked(spawn).mockReturnValue(fakeChild as unknown as ChildProcess);

      await agentCommand({ eval: true });

      const dir = mkdtempSync(join(tmpdir(), "psso-trap-test-"));
      const socketPath = join(dir, "a'b c.sock");
      const decoyPath = join(dir, "decoy.txt");
      writeFileSync(socketPath, "");
      writeFileSync(decoyPath, "keep me");

      try {
        expect(() => handlers["message"]({ socketPath })).toThrow("process.exit(0)");

        const trapLine = stdoutOutput.split("\n").find((line) => line.startsWith("trap "));
        expect(trapLine).toBeDefined();

        const { execFileSync } = await vi.importActual<typeof import("node:child_process")>(
          "node:child_process",
        );
        // The trap line already ends with a `;` — appending `exit` fires it,
        // exactly as `sh -c "<trap line>; exit"` per C3's acceptance criteria.
        execFileSync("/bin/sh", ["-c", `${trapLine} exit`], { encoding: "utf-8" });

        expect(existsSync(socketPath)).toBe(false);
        expect(existsSync(decoyPath)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("routes to the daemon child when _PSSO_SSH_DAEMON is set (registers IPC handler)", () => {
    // Mock process.on to a no-op so runDaemonChild's listener is NOT registered
    // on the real process — otherwise it would intercept vitest's own IPC.
    const onSpy = vi
      .spyOn(process, "on")
      .mockImplementation(() => process as unknown as NodeJS.Process);
    // vi.stubEnv (auto-unstubbed via setup.ts afterEach) — no direct process.env mutation.
    vi.stubEnv("_PSSO_SSH_DAEMON", "1");
    try {
      // runDaemonChild waits for an IPC message — do not await it.
      void agentCommand({});
      expect(onSpy).toHaveBeenCalledWith("message", expect.any(Function));
      // It must NOT unlock in the child (the key arrives via IPC).
      expect(autoUnlockIfNeeded).not.toHaveBeenCalled();
    } finally {
      onSpy.mockRestore();
    }
  });

  // Keep this the LAST test in this describe: an unconsumed mockImplementationOnce
  // survives clearAllMocks, so last position guarantees no later test can inherit it.
  it("rejects with 'Not logged in' before prompting in --eval mode when not logged in", async () => {
    vi.mocked(autoUnlockIfNeeded).mockResolvedValue(false);
    const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    vi.mocked(assertLoggedIn).mockImplementationOnce(() => {
      throw new Error("Not logged in. Run `passwd-sso login` first.");
    });

    try {
      await expect(agentCommand({ eval: true })).rejects.toThrow("Not logged in");

      expect(readPassphrase).not.toHaveBeenCalled();
    } finally {
      if (originalIsTTY) {
        Object.defineProperty(process.stdin, "isTTY", originalIsTTY);
      }
    }
  });
});
