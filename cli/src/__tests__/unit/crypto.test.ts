import { describe, it, expect } from "vitest";
import {
  hexEncode,
  hexDecode,
  deriveWrappingKey,
  deriveEncryptionKey,
  deriveAuthKeyBytes,
  computeAuthHash,
  unwrapSecretKey,
  encryptData,
  decryptData,
  verifyKey,
  computePassphraseVerifier,
  parseDecryptedJson,
} from "../../lib/crypto.js";

describe("crypto", () => {
  describe("hexEncode / hexDecode", () => {
    it("round-trips correctly", () => {
      const original = new Uint8Array([0, 1, 15, 16, 255]);
      const hex = hexEncode(original);
      expect(hex).toBe("00010f10ff");
      const decoded = hexDecode(hex);
      expect(decoded).toEqual(original);
    });

    it("handles empty input", () => {
      expect(hexEncode(new Uint8Array([]))).toBe("");
      expect(hexDecode("")).toEqual(new Uint8Array([]));
    });

    it("throws on odd-length hex string", () => {
      expect(() => hexDecode("abc")).toThrow("Invalid hex string: odd length");
    });
  });

  describe("key derivation and encryption", () => {
    const passphrase = "test-passphrase-123";
    const accountSalt = crypto.getRandomValues(new Uint8Array(32));

    it("deriveWrappingKey returns a CryptoKey", async () => {
      const key = await deriveWrappingKey(passphrase, accountSalt);
      expect(key).toBeDefined();
      expect(key.type).toBe("secret");
    });

    it("encrypt and decrypt round-trip", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      const plaintext = "Hello, World!";
      const encrypted = await encryptData(plaintext, encKey);
      const decrypted = await decryptData(encrypted, encKey);

      expect(decrypted).toBe(plaintext);
    });

    it("encrypt and decrypt with AAD", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      const aad = new TextEncoder().encode("entry:123");
      const plaintext = '{"title":"Test"}';
      const encrypted = await encryptData(plaintext, encKey, aad);
      const decrypted = await decryptData(encrypted, encKey, aad);

      expect(decrypted).toBe(plaintext);
    });

    it("decrypt with wrong AAD fails", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      const aad = new TextEncoder().encode("entry:123");
      const wrongAad = new TextEncoder().encode("entry:456");
      const encrypted = await encryptData("secret", encKey, aad);

      await expect(decryptData(encrypted, encKey, wrongAad)).rejects.toThrow();
    });

    it("decrypt without AAD fails when encrypted with AAD", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      const aad = new TextEncoder().encode("entry:123");
      const encrypted = await encryptData("secret", encKey, aad);

      await expect(decryptData(encrypted, encKey)).rejects.toThrow();
    });

    it("decrypt with AAD fails when encrypted without AAD", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      const encrypted = await encryptData("secret", encKey);
      const aad = new TextEncoder().encode("entry:123");

      await expect(decryptData(encrypted, encKey, aad)).rejects.toThrow();
    });

    it("wrap and unwrap secret key", async () => {
      const wrappingKey = await deriveWrappingKey(passphrase, accountSalt);
      const secretKey = crypto.getRandomValues(new Uint8Array(32));

      // Manually wrap (encrypt) the secret key
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        wrappingKey,
        secretKey,
      );
      const encryptedBytes = new Uint8Array(encrypted);
      const ciphertext = encryptedBytes.slice(0, encryptedBytes.length - 16);
      const authTag = encryptedBytes.slice(encryptedBytes.length - 16);

      const unwrapped = await unwrapSecretKey(
        {
          ciphertext: hexEncode(ciphertext),
          iv: hexEncode(iv),
          authTag: hexEncode(authTag),
        },
        wrappingKey,
      );

      expect(unwrapped).toEqual(secretKey);
    });
  });

  describe("verifyKey", () => {
    it("returns true for correct key", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      // Create verification artifact
      const plaintext = "passwd-sso-vault-verification-v1";
      const artifact = await encryptData(plaintext, encKey);
      const result = await verifyKey(encKey, artifact);
      expect(result).toBe(true);
    });

    it("returns false for tampered authTag", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const encKey = await deriveEncryptionKey(secretKey);

      const artifact = await encryptData("passwd-sso-vault-verification-v1", encKey);
      const tampered = {
        ...artifact,
        authTag: ((parseInt(artifact.authTag.slice(0, 2), 16) ^ 0xff).toString(16).padStart(2, "0")) + artifact.authTag.slice(2),
      };
      const result = await verifyKey(encKey, tampered);
      expect(result).toBe(false);
    });

    it("returns false for wrong key", async () => {
      const secretKey1 = crypto.getRandomValues(new Uint8Array(32));
      const secretKey2 = crypto.getRandomValues(new Uint8Array(32));
      const encKey1 = await deriveEncryptionKey(secretKey1);
      const encKey2 = await deriveEncryptionKey(secretKey2);

      const artifact = await encryptData("passwd-sso-vault-verification-v1", encKey1);
      const result = await verifyKey(encKey2, artifact);
      expect(result).toBe(false);
    });
  });

  describe("deriveAuthKeyBytes / computeAuthHash", () => {
    // Golden vectors shared with the app implementation
    // (src/lib/crypto/crypto-client.test.ts). Both implementations must
    // produce byte-identical output for the same secret key — server-stored
    // auth hashes depend on it. A diff here means the CLI drifted from the app.
    it("matches the golden auth-key bytes for a fixed secret key", async () => {
      const secretKey = new Uint8Array(32).fill(0xaa);

      const authKeyBytes = await deriveAuthKeyBytes(secretKey);

      expect(hexEncode(authKeyBytes)).toBe(
        "7d06a70d843366f75f7db101639b7caa4509b3cd0ad8a272c6873a9dcfb8b889",
      );
    });

    it("matches the golden auth hash for a fixed secret key", async () => {
      const secretKey = new Uint8Array(32).fill(0xaa);
      const authKeyBytes = await deriveAuthKeyBytes(secretKey);

      const hash = await computeAuthHash(authKeyBytes);

      expect(hash).toBe(
        "45afd70f6aeb06a70078f5253391eea780b5503a9883a98c141c4a742f45aa21",
      );
    });
  });

  describe("computePassphraseVerifier", () => {
    it("produces consistent results for same input", async () => {
      const salt = new Uint8Array(32).fill(42);
      const v1 = await computePassphraseVerifier("test", salt);
      const v2 = await computePassphraseVerifier("test", salt);
      expect(v1).toBe(v2);
      expect(v1.length).toBe(64); // 256-bit hash as hex
    });

    it("produces different results for different passphrases", async () => {
      const salt = new Uint8Array(32).fill(42);
      const v1 = await computePassphraseVerifier("pass1", salt);
      const v2 = await computePassphraseVerifier("pass2", salt);
      expect(v1).not.toBe(v2);
    });
  });
});

describe("parseDecryptedJson", () => {
  it("returns the parsed object", () => {
    expect(parseDecryptedJson('{"password":"x"}', "Entry e1")).toEqual({ password: "x" });
  });

  it("fails with a fixed message that carries none of the plaintext", () => {
    const plaintext = '{"username":"bob","password":S3cr3t-Passw0rd-VeryLong}';
    expect(() => parseDecryptedJson(plaintext, "Entry e1")).toThrow("Entry e1 is not valid JSON.");
    try {
      parseDecryptedJson(plaintext, "Entry e1");
    } catch (err) {
      expect(String((err as Error).message)).not.toContain("S3cr3t");
      expect((err as Error).cause).toBeUndefined();
    }
  });
});
