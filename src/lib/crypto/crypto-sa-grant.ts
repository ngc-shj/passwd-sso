/**
 * Service-account entry grants: an entry's ItemKey wrapped to a service
 * account's ECDH-P256 public key.
 *
 *   ECDH(ephemeral, SA public) → HKDF("passwd-sso-sa-grant-v1", random salt) → AES-256-GCM
 *   wrap key; the ItemKey is sealed under the "SG" AAD (team, entry, SA, itemKeyId, wrapVersion).
 *
 * The CLI twin is cli/src/lib/crypto-sa-grant.ts; the shared vectors in
 * cli/src/__tests__/fixtures/sa-grant-vectors.json hold the two together.
 */

import { encryptBinary, decryptBinary, hexEncode, hexDecode } from "./crypto-client";
import { generateECDHKeyPair, importPublicKey } from "./crypto-emergency";
import { deriveEcdhAesKey } from "./crypto-team";
import { buildSaGrantWrapAAD, type SaGrantWrapContext } from "./crypto-aad";
import { textEncode } from "./crypto-utils";

export type { SaGrantWrapContext };

/** HKDF info for the service-account grant wrap (ECDH → AES key) */
const HKDF_SA_GRANT_INFO = "passwd-sso-sa-grant-v1";

export const CURRENT_SA_GRANT_WRAP_VERSION = 1;

const HKDF_SALT_LENGTH = 32;
const ITEM_KEY_LENGTH = 32;
const MAX_PUBLIC_JWK_BYTES = 1024;
const COORDINATE_LENGTH = 32;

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

/** What the server stores for one grant, beside the itemKeyId and fingerprint. */
export interface SaGrantWrap {
  /** Canonical public JWK of the ephemeral key. */
  ephemeralPublicKey: string;
  /** Hex, 32 bytes. */
  hkdfSalt: string;
  encryptedItemKey: string;
  itemKeyIv: string;
  itemKeyAuthTag: string;
  wrapVersion: number;
}

const PUBLIC_JWK_MEMBERS = ["crv", "kty", "x", "y"];

function base64urlDecode(value: string): Uint8Array {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function base64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** True for a base64url string that is the canonical (unpadded) encoding of 32 bytes. */
function isCanonicalCoordinate(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const bytes = base64urlDecode(value);
  return bytes.length === COORDINATE_LENGTH && base64urlEncode(bytes) === value;
}

/**
 * Validate a P-256 ECDH public JWK and return its canonical form:
 * `{"crv":"P-256","kty":"EC","x":…,"y":…}`, fixed member order, no other
 * members. The point is checked with importKey.
 *
 * A JWK that carries `d` throws PrivateKeySuppliedError; anything else wrong
 * throws InvalidPublicKeyError. Neither message contains the input (a
 * JSON.parse SyntaxError would, so it is not propagated).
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
    await importPublicKey(canonical);
  } catch {
    throw new InvalidPublicKeyError();
  }
  return canonical;
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of a canonical public JWK. */
export async function saPublicKeyFingerprint(canonicalJwk: string): Promise<string> {
  return hexEncode(await crypto.subtle.digest("SHA-256", textEncode(canonicalJwk)));
}

function assertWrapVersion(wrapVersion: number): void {
  if (wrapVersion !== CURRENT_SA_GRANT_WRAP_VERSION) {
    throw new Error("Unsupported SA grant wrapVersion");
  }
}

/**
 * Wrap an ItemKey to a service account's public key. The ephemeral key pair
 * and the HKDF salt are fresh per call.
 */
export async function wrapItemKeyForServiceAccount(
  itemKey: Uint8Array,
  saPublicKeyJwk: string,
  ctx: SaGrantWrapContext
): Promise<SaGrantWrap> {
  assertWrapVersion(ctx.wrapVersion);
  if (itemKey.length !== ITEM_KEY_LENGTH) throw new Error("ItemKey must be 32 bytes");

  const saPublicKey = await importPublicKey(await canonicalEcPublicJwk(saPublicKeyJwk));
  const ephemeral = await generateECDHKeyPair();
  const ephemeralJwk = await crypto.subtle.exportKey("jwk", ephemeral.publicKey);
  const ephemeralPublicKey = await canonicalEcPublicJwk(
    JSON.stringify({ crv: ephemeralJwk.crv, kty: ephemeralJwk.kty, x: ephemeralJwk.x, y: ephemeralJwk.y })
  );

  const salt = crypto.getRandomValues(new Uint8Array(HKDF_SALT_LENGTH));
  const wrapKey = await deriveEcdhAesKey(
    ephemeral.privateKey,
    saPublicKey,
    salt,
    HKDF_SA_GRANT_INFO
  );
  // A copy with its own ArrayBuffer (itemKey may be a view); zeroed here, as
  // the caller zeroes only the original.
  const itemKeyCopy = new Uint8Array(itemKey);
  let sealed;
  try {
    sealed = await encryptBinary(itemKeyCopy.buffer, wrapKey, buildSaGrantWrapAAD(ctx));
  } finally {
    itemKeyCopy.fill(0);
  }

  return {
    ephemeralPublicKey,
    hkdfSalt: hexEncode(salt),
    encryptedItemKey: hexEncode(sealed.ciphertext),
    itemKeyIv: sealed.iv,
    itemKeyAuthTag: sealed.authTag,
    wrapVersion: ctx.wrapVersion,
  };
}

/**
 * Open a grant wrap as the service account. Throws when the wrap was made for
 * another entry, service account, ItemKey, team or version. The caller zeroes
 * the returned ItemKey after use.
 */
export async function unwrapItemKeyAsServiceAccount(
  wrap: SaGrantWrap,
  saPrivateKey: CryptoKey,
  ctx: SaGrantWrapContext
): Promise<Uint8Array> {
  assertWrapVersion(ctx.wrapVersion);
  if (wrap.wrapVersion !== ctx.wrapVersion) throw new Error("Unsupported SA grant wrapVersion");

  const ephemeralPublicKey = await importPublicKey(
    await canonicalEcPublicJwk(wrap.ephemeralPublicKey)
  );
  const wrapKey = await deriveEcdhAesKey(
    saPrivateKey,
    ephemeralPublicKey,
    hexDecode(wrap.hkdfSalt),
    HKDF_SA_GRANT_INFO
  );
  const itemKey = new Uint8Array(
    await decryptBinary(
      {
        ciphertext: hexDecode(wrap.encryptedItemKey),
        iv: wrap.itemKeyIv,
        authTag: wrap.itemKeyAuthTag,
      },
      wrapKey,
      buildSaGrantWrapAAD(ctx)
    )
  );
  if (itemKey.length !== ITEM_KEY_LENGTH) {
    itemKey.fill(0);
    throw new Error("Unwrapped ItemKey has the wrong length");
  }
  return itemKey;
}
