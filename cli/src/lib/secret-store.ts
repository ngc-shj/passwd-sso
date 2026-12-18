/**
 * Secret store for the service-account private key and token.
 *
 * A reference is `file:<path>` or `keychain:<service>`.
 *
 *   file:     O_EXCL|O_NOFOLLOW create at 0600; reads open O_NOFOLLOW and judge
 *             the opened descriptor (regular file, ours, no group/world bits);
 *             the parent directory must not be group/world-writable and must
 *             belong to us or root.
 *   keychain: macOS only. The stored item is the base64url text of the secret
 *             under account "passwd-sso". It is written through `security -i`
 *             with the secret hex-encoded on stdin (never on argv, where `ps`
 *             shows it). `security -i` can exit 0 after a command inside it
 *             failed, so a write counts only when stderr stayed empty AND an
 *             immediate read-back returns what was written.
 *
 * Neither backend isolates the secret from other processes of the same user.
 */

import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export type SecretStoreErrorCode =
  | "INVALID_REF"
  | "UNSUPPORTED_PLATFORM"
  | "ALREADY_EXISTS"
  | "NOT_FOUND"
  | "INSECURE_FILE"
  | "INSECURE_DIRECTORY"
  | "WRITE_FAILED"
  | "WRITE_UNVERIFIED"
  | "KEYCHAIN_ERROR"
  | "KEYCHAIN_NOT_INTERACTIVE";

/** Named failure of the secret store. Messages never contain secret material. */
export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;
  constructor(code: SecretStoreErrorCode, message: string) {
    super(message);
    this.name = "SecretStoreError";
    this.code = code;
  }
}

export type SecretRef =
  | { kind: "file"; path: string }
  | { kind: "keychain"; service: string };

export const KEYCHAIN_ACCOUNT = "passwd-sso";
const DEFAULT_SECURITY_BIN = "/usr/bin/security";
const KEYCHAIN_SERVICE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
// `security` exits with the low byte of the OSStatus: errSecItemNotFound
// (-25300) → 44, errSecInteractionNotAllowed (-25308) → 36.
const SECURITY_ITEM_NOT_FOUND = 44;
const SECURITY_INTERACTION_NOT_ALLOWED = 36;
// errSecInteractionNotAllowed is what a plain ssh session gets for the login
// keychain (a read prints nothing, so the exit code is the only signal); a
// LaunchAgent in the user's GUI session does not.
const KEYCHAIN_NOT_INTERACTIVE_MESSAGE =
  "The login keychain cannot be used from this session (macOS: user interaction is not allowed), " +
  "as in an ssh session. Run from the logged-in user's session (e.g. a LaunchAgent), " +
  "unlock it first with `security unlock-keychain`, or use a file: reference.";

export function parseSecretRef(ref: string): SecretRef {
  if (typeof ref === "string") {
    if (ref.startsWith("file:")) {
      const path = ref.slice("file:".length);
      if (path.length > 0 && !path.includes("\0")) {
        return { kind: "file", path: resolve(path) };
      }
    } else if (ref.startsWith("keychain:")) {
      const service = ref.slice("keychain:".length);
      if (KEYCHAIN_SERVICE_RE.test(service) && !service.startsWith("-")) {
        return { kind: "keychain", service };
      }
      throw new SecretStoreError(
        "INVALID_REF",
        "Invalid keychain reference: the service must match [A-Za-z0-9._-]{1,128} and not start with '-'.",
      );
    }
  }
  throw new SecretStoreError(
    "INVALID_REF",
    "Invalid secret reference: expected file:<path> or keychain:<service>.",
  );
}

interface SecurityResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SecretStoreDeps {
  platform?: NodeJS.Platform;
  securityBin?: string;
  spawn?: typeof nodeSpawn;
  /** Owner uid the file backend demands. Defaults to the process uid. */
  uid?: number;
}

export interface SecretStore {
  /** The secret at `ref`, or null when nothing is stored there. */
  read(ref: string): Promise<string | null>;
  /** Store a new secret; refuses an existing one. Verified before returning. */
  create(ref: string, secret: string): Promise<void>;
  /** Store a secret, overwriting any existing one. Verified before returning. */
  replace(ref: string, secret: string): Promise<void>;
}

export function createSecretStore(deps: SecretStoreDeps = {}): SecretStore {
  const platform = deps.platform ?? process.platform;
  const securityBin = deps.securityBin ?? DEFAULT_SECURITY_BIN;
  const spawn = deps.spawn ?? nodeSpawn;

  // ─── file: backend ────────────────────────────────────────────────────────

  function ownUid(): number {
    const uid = deps.uid ?? process.getuid?.();
    if (uid === undefined) {
      throw new SecretStoreError(
        "UNSUPPORTED_PLATFORM",
        "The file: backend needs POSIX ownership checks, which this platform lacks.",
      );
    }
    return uid;
  }

  function assertSafeParent(path: string, uid: number): void {
    const dir = dirname(path);
    const st = statSync(dir);
    if (!st.isDirectory() || (st.uid !== uid && st.uid !== 0) || (st.mode & 0o022) !== 0) {
      throw new SecretStoreError(
        "INSECURE_DIRECTORY",
        `Refusing ${dir}: the directory must be owned by you or root and not group/world-writable.`,
      );
    }
  }

  function readFileSecret(path: string): string | null {
    const uid = ownUid();
    try {
      assertSafeParent(path, uid);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    let fd: number;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (code === "ELOOP") {
        throw new SecretStoreError("INSECURE_FILE", `Refusing ${path}: it is a symbolic link.`);
      }
      throw err;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0) {
        throw new SecretStoreError(
          "INSECURE_FILE",
          `Refusing ${path}: it must be a regular file owned by you with no group/world access (chmod 600).`,
        );
      }
      return readFileSync(fd, "utf-8");
    } finally {
      closeSync(fd);
    }
  }

  function writeNewFile(path: string, secret: string): void {
    const fd = openSync(
      path,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(fd, secret);
    } finally {
      closeSync(fd);
    }
  }

  function createFile(path: string, secret: string): void {
    assertSafeParent(path, ownUid());
    try {
      writeNewFile(path, secret);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new SecretStoreError("ALREADY_EXISTS", `${path} already exists.`);
      }
      throw err;
    }
  }

  function replaceFile(path: string, secret: string): void {
    assertSafeParent(path, ownUid());
    // Write a fresh 0600 sibling and rename it over the target: rename replaces
    // a symlink itself instead of following it, and never leaves a torn file.
    const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    writeNewFile(temp, secret);
    try {
      renameSync(temp, path);
    } catch (err) {
      unlinkSync(temp);
      throw err;
    }
  }

  // ─── keychain: backend ────────────────────────────────────────────────────

  function assertDarwin(): void {
    if (platform !== "darwin") {
      throw new SecretStoreError(
        "UNSUPPORTED_PLATFORM",
        `The keychain: backend is available on macOS only (this is ${platform}); use a file: reference.`,
      );
    }
  }

  function runSecurity(args: string[], stdin?: string): Promise<SecurityResult> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(securityBin, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf-8");
      child.stderr.setEncoding("utf-8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      // A child that exits before reading its stdin is judged by its exit and
      // stderr, not by the broken pipe.
      child.stdin.on("error", () => {});
      child.on("error", () => {
        reject(new SecretStoreError("KEYCHAIN_ERROR", "Could not run the macOS security tool."));
      });
      // "close", not "exit": the pipes are drained by then.
      child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
      child.stdin.end(stdin);
    });
  }

  async function readKeychain(service: string): Promise<string | null> {
    const res = await runSecurity([
      "find-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT, "-w",
    ]);
    if (res.code === SECURITY_ITEM_NOT_FOUND || /could not be found/i.test(res.stderr)) {
      return null;
    }
    if (res.code === SECURITY_INTERACTION_NOT_ALLOWED) {
      throw new SecretStoreError("KEYCHAIN_NOT_INTERACTIVE", KEYCHAIN_NOT_INTERACTIVE_MESSAGE);
    }
    if (res.code !== 0) {
      throw new SecretStoreError("KEYCHAIN_ERROR", `security find-generic-password failed (exit ${res.code}).`);
    }
    const text = res.stdout.replace(/\r?\n$/, "");
    if (!BASE64URL_RE.test(text)) {
      throw new SecretStoreError("KEYCHAIN_ERROR", "The stored keychain item is not in the expected format.");
    }
    return Buffer.from(text, "base64url").toString("utf-8");
  }

  async function writeKeychain(service: string, secret: string, overwrite: boolean): Promise<void> {
    const hex = Buffer.from(Buffer.from(secret, "utf-8").toString("base64url"), "ascii").toString("hex");
    const flags = overwrite ? " -U" : "";
    const line = `add-generic-password${flags} -s ${service} -a ${KEYCHAIN_ACCOUNT} -X ${hex}\n`;
    const res = await runSecurity(["-i"], line);
    if (res.code === SECURITY_INTERACTION_NOT_ALLOWED) {
      throw new SecretStoreError("KEYCHAIN_NOT_INTERACTIVE", `${KEYCHAIN_NOT_INTERACTIVE_MESSAGE} Nothing was stored.`);
    }
    if (res.code !== 0 || res.stderr.trim().length > 0) {
      throw new SecretStoreError("WRITE_FAILED", "The macOS security tool reported an error; nothing was stored.");
    }
  }

  // ─── dispatch ─────────────────────────────────────────────────────────────

  async function verified(ref: SecretRef, secret: string): Promise<void> {
    const stored = ref.kind === "file" ? readFileSecret(ref.path) : await readKeychain(ref.service);
    if (stored !== secret) {
      throw new SecretStoreError(
        "WRITE_UNVERIFIED",
        "The secret could not be read back after writing; do not rely on it being stored.",
      );
    }
  }

  return {
    async read(refText) {
      const ref = parseSecretRef(refText);
      if (ref.kind === "file") return readFileSecret(ref.path);
      assertDarwin();
      return readKeychain(ref.service);
    },

    async create(refText, secret) {
      const ref = parseSecretRef(refText);
      if (ref.kind === "file") {
        createFile(ref.path, secret);
      } else {
        assertDarwin();
        if ((await readKeychain(ref.service)) !== null) {
          throw new SecretStoreError("ALREADY_EXISTS", `keychain:${ref.service} already holds a secret.`);
        }
        await writeKeychain(ref.service, secret, false);
      }
      await verified(ref, secret);
    },

    async replace(refText, secret) {
      const ref = parseSecretRef(refText);
      if (ref.kind === "file") {
        replaceFile(ref.path, secret);
      } else {
        assertDarwin();
        await writeKeychain(ref.service, secret, true);
      }
      await verified(ref, secret);
    },
  };
}
