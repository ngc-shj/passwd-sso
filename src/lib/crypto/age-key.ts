import { bech32 } from "@scure/base";
import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";

// Both age identity forms are bech32 (BIP-173) over a 32-byte secret, upper-cased.
// The classic form is an X25519 scalar; its recipient is the X25519 public key. The
// post-quantum form (age-keygen's default) is the seed of the ML-KEM-768 + X25519 hybrid
// KEM; its recipient is that KEM's public key (matches `age-keygen -y`, age v1.4.0).
const AGE_SECRET_KEY_VARIANTS = [
  {
    prefix: "AGE-SECRET-KEY-1",
    hrp: "age-secret-key-",
    recipientHrp: "age",
    recipientBytes: (secret: Uint8Array) => x25519.getPublicKey(secret),
  },
  {
    prefix: "AGE-SECRET-KEY-PQ-1",
    hrp: "age-secret-key-pq-",
    recipientHrp: "age1pq",
    // getPublicKey, not keygen: keygen returns a copy of the seed as secretKey and leaves it unwiped.
    recipientBytes: (secret: Uint8Array) => ml_kem768_x25519.getPublicKey(secret),
  },
] as const;
// The prefix both identity forms share.
const AGE_SECRET_KEY_MARKER = "AGE-SECRET-KEY-";
const SECRET_BYTES = 32;
// bech32's default 90-character limit fits the classic recipient only; the post-quantum
// one encodes a 1216-byte key.
const RECIPIENT_MAX_CHARS = 2000;
// 32 bytes = 52 five-bit words; bech32 appends a 6-word checksum.
const SECRET_DATA_CHARS = 52 + 6;

export interface ParsedAgeSecretKey {
  /** The recipient: `age1…` for a classic key, `age1pq1…` for a post-quantum key. */
  publicKey: string;
}

// age reads an identity file by skipping blank lines and lines starting with "#", so the
// file age-keygen writes pastes as one key. Lines are trimmed first, so an indented paste
// also works. Returns that line, or null unless exactly one line remains.
function identityLine(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  return lines.length === 1 ? lines[0] : null;
}

/** Routing predicate: one age identity line (case-sensitive prefix), ignoring "#" comment and blank lines. */
export function isAgeSecretKeyText(text: string): boolean {
  const line = identityLine(text);
  return line !== null && AGE_SECRET_KEY_VARIANTS.some((v) => line.startsWith(v.prefix));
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
    const trimmed = identityLine(text);
    if (trimmed === null) return null;
    const variant = AGE_SECRET_KEY_VARIANTS.find((v) => trimmed.startsWith(v.prefix));
    if (!variant) return null;
    const expectedLength = variant.prefix.length + SECRET_DATA_CHARS;
    if (trimmed.length !== expectedLength || /\s/.test(trimmed)) return null;

    const decoded = bech32.decodeUnsafe(trimmed as `${string}1${string}`, expectedLength);
    if (!decoded || decoded.prefix !== variant.hrp) return null;
    // fromWords throws on non-zero padding; the catch below turns that into null.
    const secret = bech32.fromWords(decoded.words);
    decoded.words.fill(0);
    if (secret.length !== SECRET_BYTES) return null;

    const recipient = variant.recipientBytes(secret);
    secret.fill(0);
    return {
      publicKey: bech32.encode(variant.recipientHrp, bech32.toWords(recipient), RECIPIENT_MAX_CHARS),
    };
  } catch {
    return null;
  }
}
