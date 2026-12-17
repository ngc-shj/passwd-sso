import { createHash } from "node:crypto";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
  wrapItemKeyForServiceAccount,
  unwrapItemKeyAsServiceAccount,
  InvalidPublicKeyError,
  PrivateKeySuppliedError,
  CURRENT_SA_GRANT_WRAP_VERSION,
  type SaGrantWrapContext,
} from "./crypto-sa-grant";
import { generateItemKey, deriveItemEncryptionKey } from "./crypto-team";
import { generateECDHKeyPair } from "./crypto-emergency";
import { hexEncode } from "./crypto-client";

const CTX: SaGrantWrapContext = {
  teamId: "team-1",
  entryId: "entry-1",
  serviceAccountId: "sa-1",
  itemKeyId: "item-key-1",
  wrapVersion: CURRENT_SA_GRANT_WRAP_VERSION,
};

async function newServiceAccount() {
  const pair = await generateECDHKeyPair();
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const canonical = await canonicalEcPublicJwk(
    JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }),
  );
  return { privateKey: pair.privateKey, canonical };
}

/**
 * Records the raw key material handed to WebCrypto `importKey(raw, ..., HKDF)`:
 * a live view (to check it was zeroed afterwards) and its bytes at call time.
 */
function spyOnHkdfImports() {
  const seen: { view: Uint8Array; atCall: number[] }[] = [];
  const importKey = crypto.subtle.importKey.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "importKey").mockImplementation(((...args: Parameters<SubtleCrypto["importKey"]>) => {
    const [format, keyData, algorithm] = args;
    if (format === "raw" && algorithm === "HKDF") {
      const data = keyData as BufferSource;
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      seen.push({ view, atCall: Array.from(view) });
    }
    return importKey(...args);
  }) as SubtleCrypto["importKey"]);
  return seen;
}

function expectZeroedAfterUse(seen: { view: Uint8Array; atCall: number[] }[]) {
  expect(seen).toHaveLength(1);
  // Positive control: it held a real secret when it was used.
  expect(seen[0].atCall.some((b) => b !== 0)).toBe(true);
  expect(Array.from(seen[0].view).every((b) => b === 0)).toBe(true);
}

describe("canonicalEcPublicJwk", () => {
  it("returns the canonical fixed-order form for a valid key, whatever the input member order", async () => {
    const sa = await newServiceAccount();
    const { x, y } = JSON.parse(sa.canonical);
    const shuffled = JSON.stringify({ y, x, crv: "P-256", kty: "EC" });
    expect(await canonicalEcPublicJwk(shuffled)).toBe(sa.canonical);
    expect(sa.canonical).toBe(JSON.stringify({ crv: "P-256", kty: "EC", x, y }));
  });

  it("refuses a JWK carrying the private member d with PrivateKeySuppliedError", async () => {
    const pair = await generateECDHKeyPair();
    const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
    await expect(canonicalEcPublicJwk(privateJwk)).rejects.toBeInstanceOf(PrivateKeySuppliedError);
  });

  it("refuses d even when no other member is valid", async () => {
    await expect(canonicalEcPublicJwk('{"d":"x"}')).rejects.toBeInstanceOf(PrivateKeySuppliedError);
  });

  it("refuses another curve", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-384" }, true, [
      "deriveBits",
    ]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    await expect(canonicalEcPublicJwk(JSON.stringify(jwk))).rejects.toBeInstanceOf(InvalidPublicKeyError);
  });

  it("refuses a point that is not on the curve", async () => {
    const zero = "A".repeat(43);
    const offCurve = JSON.stringify({ kty: "EC", crv: "P-256", x: zero, y: zero });
    await expect(canonicalEcPublicJwk(offCurve)).rejects.toBeInstanceOf(InvalidPublicKeyError);
  });

  it("refuses extra members (key_ops, ext, alg, use, kid)", async () => {
    const sa = await newServiceAccount();
    for (const extra of [{ key_ops: [] }, { ext: true }, { alg: "ECDH-ES" }, { use: "enc" }, { kid: "k" }]) {
      await expect(
        canonicalEcPublicJwk(JSON.stringify({ ...JSON.parse(sa.canonical), ...extra })),
      ).rejects.toBeInstanceOf(InvalidPublicKeyError);
    }
  });

  it("refuses a missing member, a wrong kty, a padded or short coordinate", async () => {
    const sa = await newServiceAccount();
    const base = JSON.parse(sa.canonical);
    const { y: _y, ...noY } = base;
    const bad = [
      noY,
      { ...base, kty: "OKP" },
      { ...base, x: `${base.x}=` },
      { ...base, x: base.x.slice(1) },
      { ...base, y: 5 },
    ];
    for (const candidate of bad) {
      await expect(canonicalEcPublicJwk(JSON.stringify(candidate))).rejects.toBeInstanceOf(
        InvalidPublicKeyError,
      );
    }
  });

  it("refuses input over 1 KiB before parsing", async () => {
    const oversize = `{"kty":"EC","pad":"${"a".repeat(1100)}"}`;
    await expect(canonicalEcPublicJwk(oversize)).rejects.toBeInstanceOf(InvalidPublicKeyError);
  });

  it("refuses non-JSON, arrays and scalars", async () => {
    for (const input of ["not json", "[]", "null", "42", '"s"']) {
      await expect(canonicalEcPublicJwk(input)).rejects.toBeInstanceOf(InvalidPublicKeyError);
    }
  });

  it("never echoes the input in an error message", async () => {
    const secret = "SECRET-MARKER-d3adb33f";
    const inputs = [
      `{"kty":"EC","crv":"P-256","d":"${secret}"}`,
      `{"kty":"EC","crv":"P-256","x":"${secret}"}`,
      `not json ${secret}`,
      `{"junk":"${secret}"`,
    ];
    for (const input of inputs) {
      const err = await canonicalEcPublicJwk(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).stack ?? "").not.toContain(secret);
    }
  });
});

describe("saPublicKeyFingerprint", () => {
  it("is the lowercase hex SHA-256 of the canonical string", async () => {
    const sa = await newServiceAccount();
    expect(await saPublicKeyFingerprint(sa.canonical)).toBe(
      createHash("sha256").update(sa.canonical, "utf8").digest("hex"),
    );
  });

  it("differs between keys", async () => {
    const a = await newServiceAccount();
    const b = await newServiceAccount();
    expect(await saPublicKeyFingerprint(a.canonical)).not.toBe(await saPublicKeyFingerprint(b.canonical));
  });
});

describe("wrapItemKeyForServiceAccount / unwrapItemKeyAsServiceAccount", () => {
  it("round-trips an ItemKey that then derives the entry encryption key", async () => {
    const sa = await newServiceAccount();
    const itemKey = generateItemKey();
    const wrap = await wrapItemKeyForServiceAccount(itemKey, sa.canonical, CTX);
    const opened = await unwrapItemKeyAsServiceAccount(wrap, sa.privateKey, CTX);
    expect(hexEncode(opened)).toBe(hexEncode(itemKey));
    await expect(deriveItemEncryptionKey(opened)).resolves.toBeDefined();
  });

  it("emits a canonical ephemeral key, a 32-byte salt and the current wrap version", async () => {
    const sa = await newServiceAccount();
    const wrap = await wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, CTX);
    expect(await canonicalEcPublicJwk(wrap.ephemeralPublicKey)).toBe(wrap.ephemeralPublicKey);
    expect(wrap.hkdfSalt).toMatch(/^[0-9a-f]{64}$/);
    expect(wrap.wrapVersion).toBe(CURRENT_SA_GRANT_WRAP_VERSION);
  });

  it("produces a different wrap on every call (fresh ephemeral key, salt and IV)", async () => {
    const sa = await newServiceAccount();
    const itemKey = generateItemKey();
    const a = await wrapItemKeyForServiceAccount(itemKey, sa.canonical, CTX);
    const b = await wrapItemKeyForServiceAccount(itemKey, sa.canonical, CTX);
    expect(a.ephemeralPublicKey).not.toBe(b.ephemeralPublicKey);
    expect(a.hkdfSalt).not.toBe(b.hkdfSalt);
    expect(a.itemKeyIv).not.toBe(b.itemKeyIv);
  });

  it.each([
    ["teamId", { teamId: "team-2" }],
    ["entryId", { entryId: "entry-2" }],
    ["serviceAccountId", { serviceAccountId: "sa-2" }],
    ["itemKeyId", { itemKeyId: "item-key-2" }],
  ])("fails to unwrap with a different %s in the context", async (_name, override) => {
    const sa = await newServiceAccount();
    const wrap = await wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, CTX);
    await expect(
      unwrapItemKeyAsServiceAccount(wrap, sa.privateKey, { ...CTX, ...override }),
    ).rejects.toThrow();
  });

  it("fails to unwrap with another service account's private key", async () => {
    const sa = await newServiceAccount();
    const other = await newServiceAccount();
    const wrap = await wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, CTX);
    await expect(unwrapItemKeyAsServiceAccount(wrap, other.privateKey, CTX)).rejects.toThrow();
  });

  it("fails to unwrap when the stored salt, IV or ciphertext is altered", async () => {
    const sa = await newServiceAccount();
    const wrap = await wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, CTX);
    const flip = (hex: string) => (hex[0] === "0" ? "1" : "0") + hex.slice(1);
    for (const field of ["hkdfSalt", "itemKeyIv", "encryptedItemKey", "itemKeyAuthTag"] as const) {
      await expect(
        unwrapItemKeyAsServiceAccount({ ...wrap, [field]: flip(wrap[field]) }, sa.privateKey, CTX),
      ).rejects.toThrow();
    }
  });

  it("refuses an unsupported wrapVersion on both sides", async () => {
    const sa = await newServiceAccount();
    await expect(
      wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, { ...CTX, wrapVersion: 2 }),
    ).rejects.toThrow();
    const wrap = await wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, CTX);
    await expect(
      unwrapItemKeyAsServiceAccount({ ...wrap, wrapVersion: 2 }, sa.privateKey, { ...CTX, wrapVersion: 2 }),
    ).rejects.toThrow();
  });

  it("refuses to wrap to a private JWK or a malformed key", async () => {
    const pair = await generateECDHKeyPair();
    const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
    await expect(wrapItemKeyForServiceAccount(generateItemKey(), privateJwk, CTX)).rejects.toBeInstanceOf(
      PrivateKeySuppliedError,
    );
    await expect(wrapItemKeyForServiceAccount(generateItemKey(), "{}", CTX)).rejects.toBeInstanceOf(
      InvalidPublicKeyError,
    );
  });

  it("refuses an ItemKey that is not 32 bytes", async () => {
    const sa = await newServiceAccount();
    await expect(wrapItemKeyForServiceAccount(new Uint8Array(16), sa.canonical, CTX)).rejects.toThrow();
  });
});

describe("key material hygiene", () => {
  afterEach(() => vi.restoreAllMocks());

  it("zeroes the ECDH shared secret after deriving the wrap key", async () => {
    const sa = await newServiceAccount();
    const seen = spyOnHkdfImports();
    await wrapItemKeyForServiceAccount(generateItemKey(), sa.canonical, CTX);
    expectZeroedAfterUse(seen);
  });

  it("zeroes its own copy of the ItemKey after sealing it and leaves the caller's intact", async () => {
    const sa = await newServiceAccount();
    const itemKey = generateItemKey();
    const original = Array.from(itemKey);
    const sealed: { view: Uint8Array; atCall: number[] }[] = [];
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(((...args: Parameters<SubtleCrypto["encrypt"]>) => {
      const data = args[2] as BufferSource;
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      sealed.push({ view, atCall: Array.from(view) });
      return encrypt(...args);
    }) as SubtleCrypto["encrypt"]);

    await wrapItemKeyForServiceAccount(itemKey, sa.canonical, CTX);

    expect(sealed).toHaveLength(1);
    expect(sealed[0].atCall).toEqual(original);
    expect(Array.from(sealed[0].view).every((b) => b === 0)).toBe(true);
    expect(Array.from(itemKey)).toEqual(original);
  });
});
