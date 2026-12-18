import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretStore, parseSecretRef, SecretStoreError } from "../../lib/secret-store.js";
import { createFakeSecurity, type FakeSecurity } from "../helpers/fake-security.js";

const SECRET = '{"kty":"EC","d":"super-secret-d"}';

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SecretStoreError) return err.code;
    throw err;
  }
  return "RESOLVED";
}

describe("secret store: file backend", () => {
  let dir: string;
  const store = createSecretStore();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "psso-secret-store-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates a 0600 file and reads it back", async () => {
    const ref = `file:${join(dir, "key")}`;
    await store.create(ref, SECRET);
    expect(statSync(join(dir, "key")).mode & 0o777).toBe(0o600);
    expect(await store.read(ref)).toBe(SECRET);
  });

  it("returns null for a missing file", async () => {
    expect(await store.read(`file:${join(dir, "absent")}`)).toBeNull();
  });

  it("refuses to create over an existing file and leaves it unchanged", async () => {
    const ref = `file:${join(dir, "key")}`;
    await store.create(ref, "old");
    expect(await codeOf(store.create(ref, "new"))).toBe("ALREADY_EXISTS");
    expect(await store.read(ref)).toBe("old");
  });

  it("refuses to create through a dangling symlink and writes nothing at its target", async () => {
    const target = join(dir, "target");
    symlinkSync(target, join(dir, "key"));
    expect(await codeOf(store.create(`file:${join(dir, "key")}`, SECRET))).toBe("ALREADY_EXISTS");
    expect(existsSync(target)).toBe(false);
  });

  it("refuses to read a symlink", async () => {
    writeFileSync(join(dir, "real"), SECRET, { mode: 0o600 });
    symlinkSync(join(dir, "real"), join(dir, "link"));
    expect(await codeOf(store.read(`file:${join(dir, "link")}`))).toBe("INSECURE_FILE");
  });

  it.each([0o640, 0o604, 0o660, 0o644])("refuses to read a file with mode %o", async (mode) => {
    const path = join(dir, "key");
    writeFileSync(path, SECRET, { mode: 0o600 });
    chmodSync(path, mode);
    expect(await codeOf(store.read(`file:${path}`))).toBe("INSECURE_FILE");
  });

  it("refuses to read a non-regular file", async () => {
    expect(await codeOf(store.read("file:/dev/null"))).toBe("INSECURE_FILE");
  });

  it("refuses a group-writable parent directory for read and create", async () => {
    const parent = join(dir, "shared");
    mkdirSync(parent);
    writeFileSync(join(parent, "key"), SECRET, { mode: 0o600 });
    chmodSync(parent, 0o770);
    expect(await codeOf(store.read(`file:${join(parent, "key")}`))).toBe("INSECURE_DIRECTORY");
    expect(await codeOf(store.create(`file:${join(parent, "other")}`, SECRET))).toBe("INSECURE_DIRECTORY");
  });

  it("refuses a parent directory owned by someone else", async () => {
    // The uid seam stands in for "the parent belongs to another user".
    const foreign = createSecretStore({ uid: (process.getuid?.() ?? 0) + 1 });
    await store.create(`file:${join(dir, "key")}`, SECRET);
    expect(await codeOf(foreign.read(`file:${join(dir, "key")}`))).toBe("INSECURE_DIRECTORY");
  });

  it("replace overwrites, keeps 0600 and leaves no temp file", async () => {
    const ref = `file:${join(dir, "token")}`;
    await store.replace(ref, "one");
    await store.replace(ref, "two");
    expect(await store.read(ref)).toBe("two");
    expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["token"]);
  });

  it("replace over a symlink swaps the link and does not write through it", async () => {
    writeFileSync(join(dir, "victim"), "untouched", { mode: 0o600 });
    symlinkSync(join(dir, "victim"), join(dir, "token"));
    await store.replace(`file:${join(dir, "token")}`, "fresh");
    expect(readFileSync(join(dir, "victim"), "utf8")).toBe("untouched");
    expect(await store.read(`file:${join(dir, "token")}`)).toBe("fresh");
  });
});

describe("secret store: keychain backend", () => {
  let fake: FakeSecurity;
  const darwin = () => createSecretStore({ platform: "darwin", securityBin: fake.bin });

  beforeEach(() => {
    fake = createFakeSecurity();
  });
  afterEach(() => {
    fake.cleanup();
  });

  it("replace: one `security -i` write with the secret only on stdin as -X hex, then one read-back", async () => {
    await darwin().replace("keychain:svc.one", SECRET);

    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toEqual(["-i"]);
    const b64 = Buffer.from(SECRET).toString("base64url");
    const hex = Buffer.from(b64, "ascii").toString("hex");
    expect(calls[0].stdin).toBe(`add-generic-password -U -s svc.one -a passwd-sso -X ${hex}\n`);
    expect(calls[1].args).toEqual(["find-generic-password", "-s", "svc.one", "-a", "passwd-sso", "-w"]);
    for (const c of calls) {
      const argv = c.args.join(" ");
      expect(argv).not.toContain(hex);
      expect(argv).not.toContain(b64);
      expect(argv).not.toContain("super-secret-d");
    }
  });

  it("round-trips the secret through the keychain", async () => {
    const store = darwin();
    await store.replace("keychain:svc.rt", SECRET);
    expect(await store.read("keychain:svc.rt")).toBe(SECRET);
  });

  it("create probes first and writes without -U", async () => {
    await darwin().create("keychain:svc.new", SECRET);
    const calls = fake.calls();
    expect(calls.map((c) => c.args[0])).toEqual(["find-generic-password", "-i", "find-generic-password"]);
    expect(calls[1].stdin).not.toContain(" -U ");
  });

  it("a write that prints to stderr (exit 0) fails and stores nothing", async () => {
    fake.setMode("stderr");
    const store = darwin();
    expect(await codeOf(store.create("keychain:svc.err", SECRET))).toBe("WRITE_FAILED");
    expect(await store.read("keychain:svc.err")).toBeNull();
  });

  it("names a keychain the session cannot use (ssh) on write, and stores nothing", async () => {
    const store = darwin();
    fake.setMode("noninteractive");
    const err = await store.replace("keychain:svc.ssh", SECRET).then(() => null, (e: unknown) => e as SecretStoreError);
    expect(err?.code).toBe("KEYCHAIN_NOT_INTERACTIVE");
    expect(err?.message).toMatch(/LaunchAgent/);
    fake.setMode("ok");
    expect(await store.read("keychain:svc.ssh")).toBeNull();
  });

  it("names a keychain the session cannot use (ssh) on read", async () => {
    const store = darwin();
    await store.replace("keychain:svc.ssh-read", SECRET);
    fake.setMode("noninteractive");
    expect(await codeOf(store.read("keychain:svc.ssh-read"))).toBe("KEYCHAIN_NOT_INTERACTIVE");
  });

  it("a silently dropped write (empty stderr, exit 0) is caught by the read-back", async () => {
    fake.setMode("drop");
    expect(await codeOf(darwin().create("keychain:svc.drop", SECRET))).toBe("WRITE_UNVERIFIED");
  });

  it("a write that stores a different value is caught by the read-back", async () => {
    fake.setMode("wrong");
    expect(await codeOf(darwin().create("keychain:svc.wrong", SECRET))).toBe("WRITE_UNVERIFIED");
  });

  it("create refuses an existing item and leaves the old secret unchanged; a fresh ref and replace are allowed", async () => {
    const store = darwin();
    await store.create("keychain:svc.keep", "old");

    const before = fake.calls().length;
    expect(await codeOf(store.create("keychain:svc.keep", "new"))).toBe("ALREADY_EXISTS");
    // only the probe ran: no write spawn after the refusal
    expect(fake.calls().slice(before).map((c) => c.args[0])).toEqual(["find-generic-password"]);
    expect(await store.read("keychain:svc.keep")).toBe("old");

    await store.create("keychain:svc.fresh", "fresh");
    expect(await store.read("keychain:svc.fresh")).toBe("fresh");

    await store.replace("keychain:svc.keep", "new");
    expect(await store.read("keychain:svc.keep")).toBe("new");
  });

  it.each([
    ['a"b'], ["a;b"], ["a\nb"], ["-x"], ["a b"], ["a$(b)"], [""], ["x".repeat(129)],
  ])("refuses service %j with zero spawns", async (service) => {
    const store = darwin();
    const ref = `keychain:${service}`;
    expect(await codeOf(store.read(ref))).toBe("INVALID_REF");
    expect(await codeOf(store.create(ref, SECRET))).toBe("INVALID_REF");
    expect(await codeOf(store.replace(ref, SECRET))).toBe("INVALID_REF");
    expect(fake.calls()).toEqual([]);
  });

  it("names the platform error off macOS and spawns nothing", async () => {
    const store = createSecretStore({ platform: "linux", securityBin: fake.bin });
    expect(await codeOf(store.read("keychain:svc"))).toBe("UNSUPPORTED_PLATFORM");
    expect(await codeOf(store.create("keychain:svc", SECRET))).toBe("UNSUPPORTED_PLATFORM");
    expect(await codeOf(store.replace("keychain:svc", SECRET))).toBe("UNSUPPORTED_PLATFORM");
    expect(fake.calls()).toEqual([]);
  });

  it("reports a missing security binary as a named error", async () => {
    const store = createSecretStore({ platform: "darwin", securityBin: join(fake.dir, "absent") });
    expect(await codeOf(store.read("keychain:svc"))).toBe("KEYCHAIN_ERROR");
  });
});

describe("parseSecretRef", () => {
  it.each(["", "svc", "http://x", "file:", "keychain:"])("rejects %j", (ref) => {
    expect(() => parseSecretRef(ref)).toThrow(SecretStoreError);
  });
});
