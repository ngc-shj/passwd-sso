import { bech32 } from "@scure/base";
import { x25519 } from "@noble/curves/ed25519.js";

// Both age identity forms are bech32 (BIP-173) over a 32-byte secret, upper-cased.
// The classic form is an X25519 scalar. The post-quantum form (age-keygen's default;
// checked against age v1.4.0) is the seed of an ML-KEM-768 + X25519 hybrid; its recipient is not
// derived here, so it carries no public key.
const AGE_SECRET_KEY_VARIANTS = [
  { prefix: "AGE-SECRET-KEY-1", hrp: "age-secret-key-", derivesPublicKey: true },
  { prefix: "AGE-SECRET-KEY-PQ-1", hrp: "age-secret-key-pq-", derivesPublicKey: false },
] as const;
// The prefix both identity forms share.
const AGE_SECRET_KEY_MARKER = "AGE-SECRET-KEY-";
const AGE_PUBLIC_KEY_HRP = "age";
const SECRET_BYTES = 32;
// 32 bytes = 52 five-bit words; bech32 appends a 6-word checksum.
const SECRET_DATA_CHARS = 52 + 6;

export interface ParsedAgeSecretKey {
  /** The `age1…` recipient for a classic key; null for a post-quantum key. */
  publicKey: string | null;
}

/** Routing predicate: single-line text with an age identity prefix (case-sensitive). */
export function isAgeSecretKeyText(text: string): boolean {
  const trimmed = text.trim();
  return (
    AGE_SECRET_KEY_VARIANTS.some((v) => trimmed.startsWith(v.prefix)) &&
    !/[\r\n]/.test(trimmed)
  );
}

/**
 * Mis-paste check, not a parser: true when the text holds an age identity anywhere,
 * in any case. Matches the same marker as the CLI agent's guard.
 */
export function containsAgeSecretKeyText(text: string): boolean {
  return text.toUpperCase().includes(AGE_SECRET_KEY_MARKER);
}

export async function parseAgeSecretKey(text: string): Promise<ParsedAgeSecretKey | null> {
  try {
    const trimmed = text.trim();
    const variant = AGE_SECRET_KEY_VARIANTS.find((v) => trimmed.startsWith(v.prefix));
    if (!variant) return null;
    const expectedLength = variant.prefix.length + SECRET_DATA_CHARS;
    if (trimmed.length !== expectedLength || /\s/.test(trimmed)) return null;

    const decoded = bech32.decodeUnsafe(trimmed as `${string}1${string}`, expectedLength);
    if (!decoded || decoded.prefix !== variant.hrp) return null;
    // fromWords throws on non-zero padding; the catch below turns that into null.
    const secret = bech32.fromWords(decoded.words);
    if (secret.length !== SECRET_BYTES) return null;

    if (!variant.derivesPublicKey) return { publicKey: null };
    return {
      publicKey: bech32.encode(AGE_PUBLIC_KEY_HRP, bech32.toWords(x25519.getPublicKey(secret))),
    };
  } catch {
    return null;
  }
}
