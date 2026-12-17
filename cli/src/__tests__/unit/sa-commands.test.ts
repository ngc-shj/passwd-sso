import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saKeygenCommand, saPubkeyCommand, saTokenSetCommand } from "../../commands/sa.js";
import { saPublicKeyFingerprint } from "../../lib/crypto-sa-grant.js";
import { createSecretStore } from "../../lib/secret-store.js";
import { createFakeSecurity, type FakeSecurity } from "../helpers/fake-security.js";

const CLI_ROOT = new URL("../../../", import.meta.url).pathname;

describe("sa commands", () => {
  let dir: string;
  let fake: FakeSecurity;
  let out: string[];
  let logSpy: ReturnType<typeof vi.spyOn>;

  const fileStore = createSecretStore();
  const keychainStore = () => createSecretStore({ platform: "darwin", securityBin: fake.bin });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "psso-sa-cmd-"));
    fake = createFakeSecurity();
    out = [];
    logSpy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  });
  afterEach(() => {
    logSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    fake.cleanup();
  });

  function printedJwk(): string {
    const line = out.find((l) => l.startsWith("Public key: "));
    if (!line) throw new Error("no public key printed");
    return line.slice("Public key: ".length);
  }

  it("keygen prints the canonical public JWK and its fingerprint, never the private key", async () => {
    const key = `file:${join(dir, "sa.key")}`;
    await saKeygenCommand({ key }, { store: fileStore });

    const jwk = printedJwk();
    expect(Object.keys(JSON.parse(jwk))).toEqual(["crv", "kty", "x", "y"]);
    expect(out).toContain(`Fingerprint: ${await saPublicKeyFingerprint(jwk)}`);
    const stored = JSON.parse(readFileSync(join(dir, "sa.key"), "utf8"));
    expect(out.join("\n")).not.toContain(stored.d);
  });

  it("pubkey reprints what keygen printed", async () => {
    const key = `file:${join(dir, "sa.key")}`;
    await saKeygenCommand({ key }, { store: fileStore });
    const first = [...out];
    out.length = 0;
    await saPubkeyCommand({ key }, { store: fileStore });
    expect(out).toEqual(first);
  });

  it.each([
    ["file", () => `file:${join(dir, "sa.key")}`, () => fileStore],
    ["keychain", () => "keychain:sa.refuse", keychainStore],
  ])("keygen on an existing %s key refuses, prints nothing and keeps the old secret; --replace rotates", async (_n, ref, mk) => {
    const store = mk();
    await saKeygenCommand({ key: ref() }, { store });
    const oldSecret = await store.read(ref());
    const oldJwk = printedJwk();
    out.length = 0;

    await expect(saKeygenCommand({ key: ref() }, { store })).rejects.toThrow(/--replace/);
    expect(out).toEqual([]);
    expect(await store.read(ref())).toBe(oldSecret);

    await saKeygenCommand({ key: ref(), replace: true }, { store });
    expect(await store.read(ref())).not.toBe(oldSecret);
    expect(printedJwk()).not.toBe(oldJwk);
    expect(out.join("\n")).toMatch(/refresh/i);
  });

  it("keygen on a fresh keychain ref succeeds", async () => {
    await saKeygenCommand({ key: "keychain:sa.fresh" }, { store: keychainStore() });
    expect(printedJwk()).toContain('"kty":"EC"');
  });

  it.each(["stderr", "drop", "wrong"] as const)(
    "keygen fails and prints no public key when the keychain write is %s",
    async (mode) => {
      fake.setMode(mode);
      await expect(saKeygenCommand({ key: "keychain:sa.bad" }, { store: keychainStore() })).rejects.toThrow();
      expect(out).toEqual([]);
    },
  );

  it("token set stores the trimmed token from stdin and may replace it", async () => {
    const ref = `file:${join(dir, "token")}`;
    await saTokenSetCommand({ tokenRef: ref }, { store: fileStore, readStdin: async () => "sa_one\n" });
    await saTokenSetCommand({ tokenRef: ref }, { store: fileStore, readStdin: async () => "sa_two\n" });
    expect(await fileStore.read(ref)).toBe("sa_two");
  });

  it("token set on the keychain uses -U so tokens can rotate", async () => {
    const store = keychainStore();
    await saTokenSetCommand({ tokenRef: "keychain:sa.tok" }, { store, readStdin: async () => "sa_one" });
    await saTokenSetCommand({ tokenRef: "keychain:sa.tok" }, { store, readStdin: async () => "sa_two" });
    expect(await store.read("keychain:sa.tok")).toBe("sa_two");
  });

  it("token set refuses a non-token and does not echo it", async () => {
    const ref = `file:${join(dir, "token")}`;
    const err = await saTokenSetCommand({ tokenRef: ref }, { store: fileStore, readStdin: async () => "hunter2-password" })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("hunter2");
    expect(existsSync(join(dir, "token"))).toBe(false);
  });

  describe("the real CLI process", () => {
    function cli(args: string[]) {
      return spawnSync(join(CLI_ROOT, "node_modules/.bin/tsx"), ["src/index.ts", ...args], {
        cwd: CLI_ROOT, encoding: "utf8",
      });
    }

    it("exits non-zero and prints no key when the file key already exists", async () => {
      const key = join(dir, "sa.key");
      expect(cli(["sa", "keygen", "--key", `file:${key}`]).status).toBe(0);
      const before = readFileSync(key, "utf8");
      const second = cli(["sa", "keygen", "--key", `file:${key}`]);
      expect(second.status).toBe(1);
      expect(second.stdout).toBe("");
      expect(readFileSync(key, "utf8")).toBe(before);
    });

    it.skipIf(process.platform === "darwin")("exits non-zero with a named error for keychain: off macOS", () => {
      const r = cli(["sa", "keygen", "--key", "keychain:svc"]);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/macOS only/);
    });
  });
});
