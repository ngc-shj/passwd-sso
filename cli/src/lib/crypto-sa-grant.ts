/**
 * Service-account entry grants, CLI side. Twin of
 * src/lib/crypto/crypto-sa-grant.ts (the CLI cannot import src/); the shared
 * vectors in cli/src/__tests__/fixtures/sa-grant-vectors.json hold the two together.
 *
 *   ECDH(SA private, ephemeral public) → HKDF("passwd-sso-sa-grant-v1", salt) → AES-256-GCM
 *   unwraps the ItemKey; ItemKey → HKDF("passwd-sso-item-enc-v1", empty salt) → entry key.
 */

import { buildSaGrantWrapAAD, buildTeamEntryAAD, VAULT_TYPE, type SaGrantWrapContext } from "./crypto-aad.js";
import { decryptData, hexDecode, hexEncode } from "./crypto.js";

export type { SaGrantWrapContext };

const HKDF_SA_GRANT_INFO = "passwd-sso-sa-grant-v1";
const HKDF_ITEM_ENC_INFO = "passwd-sso-item-enc-v1";

const CURRENT_SA_GRANT_WRAP_VERSION = 1;
const AES_KEY_LENGTH = 256;
const ITEM_KEY_LENGTH = 32;
const MAX_PUBLIC_JWK_BYTES = 1024;
const COORDINATE_LENGTH = 32;
const PUBLIC_JWK_MEMBERS = ["crv", "kty", "x", "y"];

const ECDH_P256 = { name: "ECDH", namedCurve: "P-256" } as const;

/** The public key is not a usable P-256 ECDH public JWK. Never echoes the input. */
export class InvalidPublicKeyError extends Error {
  constructor() {
    super("Invalid ECDH public key");
    this.name = "InvalidPublicKeyError";
  }
}

/** The input carries private key material (`d`). Refused, not stripped. */
export class PrivateKeySuppliedError extends Error {
  constructor() {
    super("A private key was supplied where a public key is required");
    this.name = "PrivateKeySuppliedError";
  }
}

/** A grant or entry the CLI refuses to open; `code` names the reason. */
export type SaGrantRefusal =
  | "SERVICE_ACCOUNT_MISMATCH"
  | "ITEM_KEY_MISMATCH"
  | "UNSUPPORTED_AAD_VERSION"
  | "UNSUPPORTED_ITEM_KEY_VERSION"
  | "UNSUPPORTED_WRAP_VERSION";

export class SaGrantRefusedError extends Error {
  readonly code: SaGrantRefusal;
  constructor(code: SaGrantRefusal) {
    super(`SA grant refused: ${code}`);
    this.name = "SaGrantRefusedError";
    this.code = code;
  }
}

/** The `grant` member of GET /api/v1/sa/grants/[entryId]. */
export interface SaGrantWrap {
  ephemeralPublicKey: string;
  hkdfSalt: string;
  encryptedItemKey: string;
  itemKeyIv: string;
  itemKeyAuthTag: string;
  wrapVersion: number;
}

export interface SaGrantResponse extends SaGrantWrap {
  serviceAccountId: string;
  itemKeyId: string;
}

/** The `entry` member of GET /api/v1/sa/grants/[entryId]. */
export interface SaGrantEntry {
  id: string;
  teamId: string;
  encryptedBlob: string;
  blobIv: string;
  blobAuthTag: string;
  aadVersion: number;
  itemKeyVersion: number;
  itemKeyId: string;
}

// Same copy-out as crypto.ts's private toArrayBuffer: WebCrypto's BufferSource
// type rejects a Uint8Array over ArrayBufferLike.
function toArrayBuffer(arr: Uint8Array): ArrayBuffer {
  return (arr.buffer as ArrayBuffer).slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
}

function base64urlDecode(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return new Uint8Array(Buffer.from(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="), "base64"));
}

function isCanonicalCoordinate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = base64urlDecode(value);
  return bytes.length === COORDINATE_LENGTH && Buffer.from(bytes).toString("base64url") === value;
}

function strictHexDecode(hex: string): Uint8Array {
  if (typeof hex !== "string" || !/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    throw new Error("Invalid hex field");
  }
  return hexDecode(hex);
}

/**
 * Validate a P-256 ECDH public JWK and return `{"crv":"P-256","kty":"EC","x":…,"y":…}`.
 * Same accept/refuse rules as the web implementation; neither error message
 * contains the input.
 */
export async function canonicalEcPublicJwk(input: string): Promise<string> {
  if (typeof input !== "string" || new TextEncoder().encode(input).length > MAX_PUBLIC_JWK_BYTES) {
    throw new InvalidPublicKeyError();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new InvalidPublicKeyError();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvalidPublicKeyError();
  }
  const jwk = parsed as Record<string, unknown>;

  if (Object.hasOwn(jwk, "d")) throw new PrivateKeySuppliedError();

  const members = Object.keys(jwk).sort();
  if (
    members.length !== PUBLIC_JWK_MEMBERS.length ||
    members.some((m, i) => m !== PUBLIC_JWK_MEMBERS[i]) ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    !isCanonicalCoordinate(jwk.x) ||
    !isCanonicalCoordinate(jwk.y)
  ) {
    throw new InvalidPublicKeyError();
  }

  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  try {
    await crypto.subtle.importKey("jwk", JSON.parse(canonical), ECDH_P256, false, []);
  } catch {
    throw new InvalidPublicKeyError();
  }
  return canonical;
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of a canonical public JWK. */
export async function saPublicKeyFingerprint(canonicalJwk: string): Promise<string> {
  return hexEncode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJwk)));
}

/** Import the service account's private ECDH key from its JWK (with `d`). */
export async function importSaPrivateKey(privateJwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", privateJwk, ECDH_P256, false, ["deriveBits"]);
}

/**
 * Unwrap the ItemKey of a grant. The caller zeroes the returned bytes.
 * Throws when the wrap was made for another entry, SA, ItemKey, team or version.
 */
export async function unwrapItemKeyAsServiceAccount(
  wrap: SaGrantWrap,
  saPrivateKey: CryptoKey,
  ctx: SaGrantWrapContext,
): Promise<Uint8Array> {
  if (ctx.wrapVersion !== CURRENT_SA_GRANT_WRAP_VERSION || wrap.wrapVersion !== ctx.wrapVersion) {
    throw new SaGrantRefusedError("UNSUPPORTED_WRAP_VERSION");
  }

  const ephemeralPublicKey = await crypto.subtle.importKey(
    "jwk",
    JSON.parse(await canonicalEcPublicJwk(wrap.ephemeralPublicKey)),
    ECDH_P256,
    false,
    [],
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: ephemeralPublicKey },
    saPrivateKey,
    256,
  );
  let hkdfKey: CryptoKey;
  try {
    hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  } finally {
    // importKey keeps its own copy; the raw ECDH secret is not needed again.
    new Uint8Array(sharedBits).fill(0);
  }
  const wrapKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(strictHexDecode(wrap.hkdfSalt)),
      info: new TextEncoder().encode(HKDF_SA_GRANT_INFO),
    },
    hkdfKey,
    { name: "AES-GCM", length: AES_KEY_LENGTH },
    false,
    ["decrypt"],
  );

  const ciphertext = strictHexDecode(wrap.encryptedItemKey);
  const authTag = strictHexDecode(wrap.itemKeyAuthTag);
  const combined = new Uint8Array(ciphertext.length + authTag.length);
  combined.set(ciphertext);
  combined.set(authTag, ciphertext.length);

  const itemKey = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(strictHexDecode(wrap.itemKeyIv)),
        additionalData: toArrayBuffer(buildSaGrantWrapAAD(ctx)),
      },
      wrapKey,
      toArrayBuffer(combined),
    ),
  );
  if (itemKey.length !== ITEM_KEY_LENGTH) {
    itemKey.fill(0);
    throw new Error("Unwrapped ItemKey has the wrong length");
  }
  return itemKey;
}

/** Mirror of deriveItemEncryptionKey in src/lib/crypto/crypto-team.ts. */
export async function deriveItemEncryptionKey(itemKey: Uint8Array): Promise<CryptoKey> {
  // The view itself, not a toArrayBuffer copy: the caller zeroes itemKey, and
  // a copy would outlive that.
  const hkdfKey = await crypto.subtle.importKey("raw", itemKey as Uint8Array<ArrayBuffer>, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: new TextEncoder().encode(HKDF_ITEM_ENC_INFO),
    },
    hkdfKey,
    { name: "AES-GCM", length: AES_KEY_LENGTH },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Open a granted team entry's blob as the service account.
 *
 * Refuses a grant for another service account or ItemKey, an entry whose
 * aadVersion is not 1 (no "trust the server's label" path) and one whose
 * itemKeyVersion is below 1. The unwrapped ItemKey is zeroed before return,
 * on success and on failure.
 */
export async function openGrantedEntryBlob(
  entry: SaGrantEntry,
  grant: SaGrantResponse,
  serviceAccountId: string,
  saPrivateKey: CryptoKey,
): Promise<string> {
  if (grant.serviceAccountId !== serviceAccountId) {
    throw new SaGrantRefusedError("SERVICE_ACCOUNT_MISMATCH");
  }
  if (grant.itemKeyId.toLowerCase() !== entry.itemKeyId.toLowerCase()) {
    throw new SaGrantRefusedError("ITEM_KEY_MISMATCH");
  }
  if (entry.aadVersion !== 1) throw new SaGrantRefusedError("UNSUPPORTED_AAD_VERSION");
  if (!Number.isInteger(entry.itemKeyVersion) || entry.itemKeyVersion < 1) {
    throw new SaGrantRefusedError("UNSUPPORTED_ITEM_KEY_VERSION");
  }

  const itemKey = await unwrapItemKeyAsServiceAccount(grant, saPrivateKey, {
    teamId: entry.teamId,
    entryId: entry.id,
    serviceAccountId,
    itemKeyId: grant.itemKeyId,
    wrapVersion: grant.wrapVersion,
  });
  try {
    const entryKey = await deriveItemEncryptionKey(itemKey);
    return await decryptData(
      { ciphertext: entry.encryptedBlob, iv: entry.blobIv, authTag: entry.blobAuthTag },
      entryKey,
      buildTeamEntryAAD(entry.teamId, entry.id, VAULT_TYPE.BLOB, entry.itemKeyVersion),
    );
  } finally {
    itemKey.fill(0);
  }
}
