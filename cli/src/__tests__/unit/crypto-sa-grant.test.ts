import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
  importSaPrivateKey,
  unwrapItemKeyAsServiceAccount,
  deriveItemEncryptionKey,
  openGrantedEntryBlob,
  InvalidPublicKeyError,
  PrivateKeySuppliedError,
  SaGrantRefusedError,
  type SaGrantEntry,
  type SaGrantResponse,
  type SaGrantWrapContext,
} from "../../lib/crypto-sa-grant.js";
import { buildSaGrantWrapAAD, buildTeamEntryAAD } from "../../lib/crypto-aad.js";
import { hexEncode } from "../../lib/crypto.js";

interface Vectors {
  recipientPrivateJwk: JsonWebKey;
  recipientPublicKey: string;
  recipientFingerprint: string;
  ctx: SaGrantWrapContext;
  itemKey: string;
  wrap: Omit<SaGrantResponse, "serviceAccountId" | "itemKeyId">;
  entry: SaGrantEntry;
  plaintext: string;
  aad: { sg: string; ov: string };
}

const V = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../fixtures/sa-grant-vectors.json", import.meta.url)),
    "utf8",
  ),
) as Vectors;

const grant: SaGrantResponse = {
  ...V.wrap,
  serviceAccountId: V.ctx.serviceAccountId,
  itemKeyId: V.ctx.itemKeyId,
};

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

describe("crypto-sa-grant (CLI twin) against the shared vectors", () => {
  it("builds the frozen SG and OV AAD bytes", () => {
    expect(hexEncode(buildSaGrantWrapAAD(V.ctx))).toBe(V.aad.sg);
    expect(hexEncode(buildTeamEntryAAD(V.entry.teamId, V.entry.id, "blob", V.entry.itemKeyVersion))).toBe(
      V.aad.ov,
    );
  });

  it("canonicalises the recipient key to itself and fingerprints it as the web side did", async () => {
    expect(await canonicalEcPublicJwk(V.recipientPublicKey)).toBe(V.recipientPublicKey);
    expect(await saPublicKeyFingerprint(V.recipientPublicKey)).toBe(V.recipientFingerprint);
  });

  it("unwraps the frozen web wrap to the frozen ItemKey", async () => {
    const key = await importSaPrivateKey(V.recipientPrivateJwk);
    const itemKey = await unwrapItemKeyAsServiceAccount(V.wrap, key, V.ctx);
    expect(hexEncode(itemKey)).toBe(V.itemKey);
  });

  it("derives an entry key that opens the frozen blob", async () => {
    const key = await importSaPrivateKey(V.recipientPrivateJwk);
    const itemKey = await unwrapItemKeyAsServiceAccount(V.wrap, key, V.ctx);
    await expect(deriveItemEncryptionKey(itemKey)).resolves.toBeDefined();
    expect(await openGrantedEntryBlob(V.entry, grant, V.ctx.serviceAccountId, key)).toBe(V.plaintext);
  });

  it.each([
    ["teamId", { teamId: "other" }],
    ["entryId", { entryId: "other" }],
    ["serviceAccountId", { serviceAccountId: "other" }],
    ["itemKeyId", { itemKeyId: "other" }],
  ])("fails to unwrap the frozen wrap with a different %s", async (_n, override) => {
    const key = await importSaPrivateKey(V.recipientPrivateJwk);
    await expect(unwrapItemKeyAsServiceAccount(V.wrap, key, { ...V.ctx, ...override })).rejects.toThrow();
  });
});

describe("openGrantedEntryBlob refusals", () => {
  async function key() {
    return importSaPrivateKey(V.recipientPrivateJwk);
  }
  const code = async (p: Promise<unknown>) => {
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SaGrantRefusedError);
    return (err as SaGrantRefusedError).code;
  };

  it("refuses a grant that names another service account", async () => {
    expect(await code(openGrantedEntryBlob(V.entry, grant, "someone-else", await key()))).toBe(
      "SERVICE_ACCOUNT_MISMATCH",
    );
  });

  it("refuses a grant whose itemKeyId differs from the entry's", async () => {
    expect(
      await code(
        openGrantedEntryBlob({ ...V.entry, itemKeyId: "other" }, grant, V.ctx.serviceAccountId, await key()),
      ),
    ).toBe("ITEM_KEY_MISMATCH");
  });

  it.each([0, 2, undefined])("refuses aadVersion %s", async (aadVersion) => {
    const entry = { ...V.entry, aadVersion } as unknown as SaGrantEntry;
    expect(await code(openGrantedEntryBlob(entry, grant, V.ctx.serviceAccountId, await key()))).toBe(
      "UNSUPPORTED_AAD_VERSION",
    );
  });

  it.each([0, -1, 1.5])("refuses itemKeyVersion %s", async (itemKeyVersion) => {
    expect(
      await code(openGrantedEntryBlob({ ...V.entry, itemKeyVersion }, grant, V.ctx.serviceAccountId, await key())),
    ).toBe("UNSUPPORTED_ITEM_KEY_VERSION");
  });

  it("refuses an unsupported wrapVersion", async () => {
    expect(
      await code(openGrantedEntryBlob(V.entry, { ...grant, wrapVersion: 2 }, V.ctx.serviceAccountId, await key())),
    ).toBe("UNSUPPORTED_WRAP_VERSION");
  });

  it("does not open a blob moved to another entry id", async () => {
    await expect(
      openGrantedEntryBlob({ ...V.entry, id: "other-entry" }, grant, V.ctx.serviceAccountId, await key()),
    ).rejects.toThrow();
  });

  it("does not open a blob sealed at another itemKeyVersion", async () => {
    await expect(
      openGrantedEntryBlob({ ...V.entry, itemKeyVersion: 3 }, grant, V.ctx.serviceAccountId, await key()),
    ).rejects.toThrow();
  });
});

describe("canonicalEcPublicJwk (CLI twin)", () => {
  const base = JSON.parse(V.recipientPublicKey) as Record<string, string>;

  it("refuses d with PrivateKeySuppliedError", async () => {
    await expect(canonicalEcPublicJwk(JSON.stringify(V.recipientPrivateJwk))).rejects.toBeInstanceOf(
      PrivateKeySuppliedError,
    );
  });

  it("refuses extra members, another curve, an off-curve point and oversize input", async () => {
    const zero = "A".repeat(43);
    const bad = [
      JSON.stringify({ ...base, key_ops: [] }),
      JSON.stringify({ ...base, crv: "P-384" }),
      JSON.stringify({ kty: "EC", crv: "P-256", x: zero, y: zero }),
      `{"kty":"EC","pad":"${"a".repeat(1100)}"}`,
      "not json",
    ];
    for (const input of bad) {
      await expect(canonicalEcPublicJwk(input)).rejects.toBeInstanceOf(InvalidPublicKeyError);
    }
  });

  it("never echoes the input in an error message", async () => {
    const marker = "SECRET-MARKER-d3adb33f";
    for (const input of [`{"d":"${marker}"}`, `not json ${marker}`, `{"x":"${marker}"}`]) {
      const err = await canonicalEcPublicJwk(input).catch((e: unknown) => e);
      expect((err as Error).message).not.toContain(marker);
    }
  });
});

describe("unwrapItemKeyAsServiceAccount key material hygiene", () => {
  afterEach(() => vi.restoreAllMocks());

  it("zeroes the ECDH shared secret once the HKDF key is imported", async () => {
    const key = await importSaPrivateKey(V.recipientPrivateJwk);
    const seen = spyOnHkdfImports();
    await unwrapItemKeyAsServiceAccount(V.wrap, key, V.ctx);
    expectZeroedAfterUse(seen);
  });
});

describe("openGrantedEntryBlob key material hygiene", () => {
  afterEach(() => vi.restoreAllMocks());

  /** The raw HKDF import deriveItemEncryptionKey makes (the 32-byte ItemKey; the ECDH import is 32 bytes too, so take the last). */
  function itemKeyImport(seen: { view: Uint8Array; atCall: number[] }[]) {
    expect(seen).toHaveLength(2);
    return seen[1];
  }

  it("zeroes the unwrapped ItemKey after opening the blob, and still returns the plaintext", async () => {
    const key = await importSaPrivateKey(V.recipientPrivateJwk);
    const seen = spyOnHkdfImports();
    const plaintext = await openGrantedEntryBlob(V.entry, grant, V.ctx.serviceAccountId, key);
    expect(plaintext).toBe(V.plaintext);
    const imported = itemKeyImport(seen);
    expect(imported.atCall.some((b) => b !== 0)).toBe(true);
    expect(Array.from(imported.view).every((b) => b === 0)).toBe(true);
  });

  it("zeroes the unwrapped ItemKey when the blob fails to open", async () => {
    const key = await importSaPrivateKey(V.recipientPrivateJwk);
    const seen = spyOnHkdfImports();
    const tampered = { ...V.entry, blobAuthTag: V.entry.blobAuthTag.replace(/^./, (c: string) => (c === "0" ? "1" : "0")) };
    await expect(openGrantedEntryBlob(tampered, grant, V.ctx.serviceAccountId, key)).rejects.toThrow();
    const imported = itemKeyImport(seen);
    expect(imported.atCall.some((b) => b !== 0)).toBe(true);
    expect(Array.from(imported.view).every((b) => b === 0)).toBe(true);
  });
});
