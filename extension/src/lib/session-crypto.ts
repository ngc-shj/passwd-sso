/**
 * Ephemeral wrapping key for encrypting vaultSecretKey before persisting it to
 * chrome.storage.session. The token is stored in plain text (see
 * session-storage.ts, C11) and is not wrapped here.
 *
 * The CryptoKey is held in-memory only (non-extractable). When the service
 * worker is terminated, the key is lost and the wrapped vaultSecretKey becomes
 * unreadable: the connection survives, but the vault re-locks and the user
 * must enter the passphrase again (no re-authentication).
 */

import { hexEncode, GCM_TAG_LENGTH } from "./crypto";

const IV_LENGTH = 12;

export interface EncryptedField {
  ciphertext: string; // hex
  iv: string;         // hex
  authTag: string;    // hex
}

let ephemeralKeyPromise: Promise<CryptoKey> | null = null;

/** Generate or return the ephemeral wrapping key. */
async function getOrCreateKey(): Promise<CryptoKey> {
  if (!ephemeralKeyPromise) {
    ephemeralKeyPromise = crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }
  return ephemeralKeyPromise;
}

/** Validating hexDecode — throws on malformed input (defense-in-depth for storage tampering). */
function hexDecode(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new RangeError("invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Encrypt a plaintext string using the ephemeral key.
 * Returns null if encryption fails.
 */
export async function encryptField(plaintext: string): Promise<EncryptedField | null> {
  try {
    const key = await getOrCreateKey();
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const encoded = new TextEncoder().encode(plaintext);
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
      key,
      encoded,
    );
    const encBytes = new Uint8Array(encrypted);
    const ciphertext = encBytes.slice(0, encBytes.length - GCM_TAG_LENGTH);
    const authTag = encBytes.slice(encBytes.length - GCM_TAG_LENGTH);
    return {
      ciphertext: hexEncode(ciphertext),
      iv: hexEncode(iv),
      authTag: hexEncode(authTag),
    };
  } catch {
    return null;
  }
}

/**
 * Decrypt an encrypted field using the ephemeral key.
 * Returns null if the key was lost (SW restart) or decryption fails.
 */
export async function decryptField(blob: EncryptedField): Promise<string | null> {
  try {
    if (!ephemeralKeyPromise) return null;
    const key = await ephemeralKeyPromise;
    const ciphertext = hexDecode(blob.ciphertext);
    const iv = hexDecode(blob.iv);
    const authTag = hexDecode(blob.authTag);
    const combined = new Uint8Array(ciphertext.length + authTag.length);
    combined.set(ciphertext);
    combined.set(authTag, ciphertext.length);
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
      key,
      combined,
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    return null;
  }
}

/** Check if the ephemeral key is available (for testing). */
export function hasEphemeralKey(): boolean {
  return ephemeralKeyPromise !== null;
}

/** Clear the ephemeral key (for testing). */
export function clearEphemeralKey(): void {
  ephemeralKeyPromise = null;
}
