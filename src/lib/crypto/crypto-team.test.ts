import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  FINGERPRINT_VECTOR_HEX,
  FINGERPRINT_VECTOR_JWK,
} from "@/__tests__/fixtures/team-key-fingerprint-vector";
import {
  generateTeamSymmetricKey,
  deriveTeamEncryptionKey,
  deriveEcdhWrappingKey,
  wrapTeamKeyForMember,
  unwrapTeamKey,
  createTeamKeyEscrow,
  recipientKeyFingerprint,
  sealTeamEntryField,
  openTeamEntryField,
  openTeamEntryFieldAt,
  openLegacyTeamEntryField,
  sealLegacyTeamEntryField,
  type TeamEntryAadContext,
  encryptTeamAttachment,
  decryptTeamAttachment,
  buildTeamKeyWrapAAD,
  CURRENT_TEAM_WRAP_VERSION,
  HKDF_ECDH_WRAP_INFO,
  HKDF_ITEM_ENC_INFO,
  HKDF_ITEM_CEKWRAP_INFO,
  generateItemKey,
  deriveItemEncryptionKey,
  deriveItemCekWrapKey,
  wrapTeamAttachmentCek,
  unwrapTeamAttachmentCek,
  type TeamAttachmentCekWrapContext,
  wrapItemKey,
  unwrapItemKey,
  generateECDHKeyPair,
  exportPublicKey,
  exportPrivateKey,
  importPrivateKey,
  hexEncode,
  hexDecode,
  type TeamKeyWrapContext,
} from "./crypto-team";
import { decryptData, deriveEncryptionKey, encryptData } from "./crypto-client";
import {
  buildTeamEntryAAD,
  buildItemKeyWrapAAD,
  VAULT_TYPE,
} from "./crypto-aad";

const TEST_TEAM_ID = "team-test-001";

const TEST_CTX: TeamKeyWrapContext = {
  teamId: TEST_TEAM_ID,
  toUserId: "member-user-002",
  keyVersion: 1,
  wrapVersion: CURRENT_TEAM_WRAP_VERSION,
};

function makeCtx(overrides?: Partial<TeamKeyWrapContext>): TeamKeyWrapContext {
  return { ...TEST_CTX, ...overrides };
}

const ENTRY_CTX: TeamEntryAadContext = {
  teamId: TEST_TEAM_ID,
  entryId: "entry-test-001",
  vaultType: VAULT_TYPE.BLOB,
  itemKeyVersion: 2,
};

describe("crypto-team", () => {
  describe("generateTeamSymmetricKey", () => {
    it("generates a 32-byte (256-bit) random key", () => {
      const key = generateTeamSymmetricKey();
      expect(key).toBeInstanceOf(Uint8Array);
      expect(key.length).toBe(32);
    });

    it("generates unique keys each time", () => {
      const key1 = generateTeamSymmetricKey();
      const key2 = generateTeamSymmetricKey();
      expect(hexEncode(key1)).not.toBe(hexEncode(key2));
    });
  });

  describe("deriveTeamEncryptionKey", () => {
    it("derives an AES-256-GCM key from team symmetric key", async () => {
      const teamKey = generateTeamSymmetricKey();
      const encKey = await deriveTeamEncryptionKey(teamKey);
      expect(encKey.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
      expect(encKey.usages).toContain("encrypt");
      expect(encKey.usages).toContain("decrypt");
    });

    it("produces deterministic output for same input", async () => {
      const teamKey = generateTeamSymmetricKey();
      const key1 = await deriveTeamEncryptionKey(teamKey);
      const key2 = await deriveTeamEncryptionKey(teamKey);

      // Encrypt with key1, decrypt with key2
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("test-data");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, key1, data);
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, key2, encrypted);
      expect(new TextDecoder().decode(decrypted)).toBe("test-data");
    });

    it("different team keys produce different encryption keys", async () => {
      const teamKey1 = generateTeamSymmetricKey();
      const teamKey2 = generateTeamSymmetricKey();
      const encKey1 = await deriveTeamEncryptionKey(teamKey1);
      const encKey2 = await deriveTeamEncryptionKey(teamKey2);

      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("cross-key-test");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, encKey1, data);
      await expect(
        crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, encKey2, encrypted),
      ).rejects.toThrow();
    });
  });

  describe("deriveEcdhWrappingKey", () => {
    it("derives an AES-256-GCM key from secretKey (domain-separated)", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const wrapKey = await deriveEcdhWrappingKey(secretKey);
      expect(wrapKey.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
      expect(wrapKey.usages).toContain("encrypt");
      expect(wrapKey.usages).toContain("decrypt");
    });

    it("produces different key than deriveEncryptionKey (domain separation)", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const ecdhWrapKey = await deriveEcdhWrappingKey(secretKey);
      const encKey = await deriveEncryptionKey(secretKey);

      // Encrypt with ecdhWrapKey, should fail to decrypt with encKey
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("domain-sep-test");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, ecdhWrapKey, data);
      await expect(
        crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, encKey, encrypted),
      ).rejects.toThrow();
    });
  });

  describe("buildTeamKeyWrapAAD", () => {
    it("produces binary format with scope 'OK'", () => {
      const aad = buildTeamKeyWrapAAD(TEST_CTX);
      expect(aad).toBeInstanceOf(Uint8Array);
      // First 2 bytes = "OK"
      expect(String.fromCharCode(aad[0], aad[1])).toBe("OK");
      // 3rd byte = AAD version (1)
      expect(aad[2]).toBe(1);
      // 4th byte = nFields (4)
      expect(aad[3]).toBe(4);
    });

    it("produces byte-identical output for same inputs", () => {
      const aad1 = buildTeamKeyWrapAAD(TEST_CTX);
      const aad2 = buildTeamKeyWrapAAD(TEST_CTX);
      expect(aad1).toEqual(aad2);
    });

    it("differs when any single field changes", () => {
      const baseAAD = hexEncode(buildTeamKeyWrapAAD(TEST_CTX));
      const variants: TeamKeyWrapContext[] = [
        makeCtx({ teamId: "different-team" }),
        makeCtx({ toUserId: "different-to" }),
        makeCtx({ keyVersion: 99 }),
        makeCtx({ wrapVersion: 99 }),
      ];
      for (const variant of variants) {
        const variantAAD = hexEncode(buildTeamKeyWrapAAD(variant));
        expect(variantAAD).not.toBe(baseAAD);
      }
    });

    it("encodes field lengths as big-endian 16-bit", () => {
      const aad = buildTeamKeyWrapAAD(TEST_CTX);
      const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength);
      // After header (4 bytes), first field length
      const firstFieldLen = view.getUint16(4, false);
      const encoder = new TextEncoder();
      expect(firstFieldLen).toBe(encoder.encode(TEST_CTX.teamId).length);
    });
  });

  describe("wrapTeamKeyForMember + unwrapTeamKey (round-trip)", () => {
    it("admin wraps team key, member unwraps it", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = hexEncode(salt);

      // Admin generates ephemeral key pair
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);

      // Member has their own ECDH key pair
      const memberKeyPair = await generateECDHKeyPair();

      // Admin wraps team key for member
      const encrypted = await wrapTeamKeyForMember(
        teamKey,
        ephemeralKeyPair.privateKey,
        memberKeyPair.publicKey,
        salt,
        TEST_CTX,
      );
      expect(encrypted.ciphertext).toBeTruthy();
      expect(encrypted.iv).toHaveLength(24); // 12 bytes hex
      expect(encrypted.authTag).toHaveLength(32); // 16 bytes hex

      // Member unwraps team key
      const unwrapped = await unwrapTeamKey(
        encrypted,
        ephemeralPubJwk,
        memberKeyPair.privateKey,
        saltHex,
        TEST_CTX,
      );

      expect(unwrapped).toEqual(teamKey);
    });

    it("fails with wrong member private key", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = hexEncode(salt);
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);
      const memberKeyPair = await generateECDHKeyPair();
      const wrongKeyPair = await generateECDHKeyPair();

      const encrypted = await wrapTeamKeyForMember(
        teamKey,
        ephemeralKeyPair.privateKey,
        memberKeyPair.publicKey,
        salt,
        TEST_CTX,
      );

      await expect(
        unwrapTeamKey(encrypted, ephemeralPubJwk, wrongKeyPair.privateKey, saltHex, TEST_CTX),
      ).rejects.toThrow();
    });

    it("fails with wrong AAD (different teamId)", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = hexEncode(salt);
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);
      const memberKeyPair = await generateECDHKeyPair();

      const encrypted = await wrapTeamKeyForMember(
        teamKey,
        ephemeralKeyPair.privateKey,
        memberKeyPair.publicKey,
        salt,
        TEST_CTX,
      );

      await expect(
        unwrapTeamKey(
          encrypted,
          ephemeralPubJwk,
          memberKeyPair.privateKey,
          saltHex,
          makeCtx({ teamId: "wrong-team-id" }),
        ),
      ).rejects.toThrow();
    });

    it("fails with different HKDF salt", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const wrongSalt = crypto.getRandomValues(new Uint8Array(32));
      const wrongSaltHex = hexEncode(wrongSalt);
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);
      const memberKeyPair = await generateECDHKeyPair();

      const encrypted = await wrapTeamKeyForMember(
        teamKey,
        ephemeralKeyPair.privateKey,
        memberKeyPair.publicKey,
        salt,
        TEST_CTX,
      );

      // Different salt produces different wrapping key → decryption fails
      await expect(
        unwrapTeamKey(
          encrypted,
          ephemeralPubJwk,
          memberKeyPair.privateKey,
          wrongSaltHex,
          TEST_CTX,
        ),
      ).rejects.toThrow();
    });
  });

  describe("recipientKeyFingerprint", () => {
    it("is the SHA-256 of the UTF-8 bytes of a string containing a non-ASCII character", async () => {
      expect(FINGERPRINT_VECTOR_JWK).toContain("é");
      const independent = createHash("sha256").update(FINGERPRINT_VECTOR_JWK, "utf8").digest("hex");

      expect(independent).toBe(FINGERPRINT_VECTOR_HEX);
      expect(await recipientKeyFingerprint(FINGERPRINT_VECTOR_JWK)).toBe(FINGERPRINT_VECTOR_HEX);
    });

    it("is 64 lowercase hex characters", async () => {
      expect(await recipientKeyFingerprint("any key")).toMatch(/^[0-9a-f]{64}$/);
    });

    it("differs when the string differs by one character", async () => {
      expect(await recipientKeyFingerprint(`${FINGERPRINT_VECTOR_JWK} `)).not.toBe(FINGERPRINT_VECTOR_HEX);
    });
  });

  describe("createTeamKeyEscrow (one-shot wrap)", () => {
    it("creates escrow result with all required fields", async () => {
      const teamKey = generateTeamSymmetricKey();
      const memberKeyPair = await generateECDHKeyPair();
      const memberPubJwk = await exportPublicKey(memberKeyPair.publicKey);

      const result = await createTeamKeyEscrow(
        teamKey,
        memberPubJwk,
        TEST_TEAM_ID,
        TEST_CTX.toUserId,
        TEST_CTX.keyVersion,
      );

      expect(result.ephemeralPublicKey).toBeTruthy();
      expect(result.encryptedTeamKey).toBeTruthy();
      expect(result.teamKeyIv).toHaveLength(24);
      expect(result.teamKeyAuthTag).toHaveLength(32);
      expect(result.hkdfSalt).toHaveLength(64);
      expect(result.wrapVersion).toBe(CURRENT_TEAM_WRAP_VERSION);
      expect(result.keyVersion).toBe(1);
    });

    it("carries the fingerprint of the exact public key string it wrapped to", async () => {
      const memberKeyPair = await generateECDHKeyPair();
      const memberPubJwk = await exportPublicKey(memberKeyPair.publicKey);

      const result = await createTeamKeyEscrow(
        generateTeamSymmetricKey(),
        memberPubJwk,
        TEST_TEAM_ID,
        TEST_CTX.toUserId,
        TEST_CTX.keyVersion,
      );

      expect(result.recipientKeyFingerprint).toBe(await recipientKeyFingerprint(memberPubJwk));
      expect(result.recipientKeyFingerprint).toBe(
        createHash("sha256").update(memberPubJwk, "utf8").digest("hex"),
      );
    });

    it("member can unwrap team key from escrow result", async () => {
      const teamKey = generateTeamSymmetricKey();
      const memberKeyPair = await generateECDHKeyPair();
      const memberPubJwk = await exportPublicKey(memberKeyPair.publicKey);

      const escrow = await createTeamKeyEscrow(
        teamKey,
        memberPubJwk,
        TEST_TEAM_ID,
        TEST_CTX.toUserId,
        TEST_CTX.keyVersion,
      );

      const unwrapped = await unwrapTeamKey(
        {
          ciphertext: escrow.encryptedTeamKey,
          iv: escrow.teamKeyIv,
          authTag: escrow.teamKeyAuthTag,
        },
        escrow.ephemeralPublicKey,
        memberKeyPair.privateKey,
        escrow.hkdfSalt,
        TEST_CTX,
      );

      expect(unwrapped).toEqual(teamKey);
    });

    it("derives same encryption key from unwrapped team key", async () => {
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);

      const memberKeyPair = await generateECDHKeyPair();
      const memberPubJwk = await exportPublicKey(memberKeyPair.publicKey);

      const escrow = await createTeamKeyEscrow(
        teamKey,
        memberPubJwk,
        TEST_TEAM_ID,
        TEST_CTX.toUserId,
        TEST_CTX.keyVersion,
      );

      const unwrapped = await unwrapTeamKey(
        {
          ciphertext: escrow.encryptedTeamKey,
          iv: escrow.teamKeyIv,
          authTag: escrow.teamKeyAuthTag,
        },
        escrow.ephemeralPublicKey,
        memberKeyPair.privateKey,
        escrow.hkdfSalt,
        TEST_CTX,
      );

      const memberEncKey = await deriveTeamEncryptionKey(unwrapped);

      // Encrypt with admin's key, decrypt with member's key
      const plaintext = "team-entry-secret-data";
      const encrypted = await sealTeamEntryField(plaintext, teamEncKey, ENTRY_CTX);
      const decrypted = await openTeamEntryField(encrypted, memberEncKey, ENTRY_CTX);
      expect(decrypted).toBe(plaintext);
    });
  });

  describe("sealTeamEntryField + openTeamEntryField", () => {
    it("seals and opens text data at the team entry AAD", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const plaintext = '{"title":"My Login","password":"secret123"}';

      const encrypted = await sealTeamEntryField(plaintext, encKey, ENTRY_CTX);
      expect(encrypted.ciphertext).toBeTruthy();
      expect(encrypted.iv).toHaveLength(24);
      expect(encrypted.authTag).toHaveLength(32);
      expect(await openTeamEntryField(encrypted, encKey, ENTRY_CTX)).toBe(plaintext);
    });

    it("seals at exactly buildTeamEntryAAD(ctx) (byte-compatible with stored rows)", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const encrypted = await sealTeamEntryField("bytes", encKey, ENTRY_CTX);
      const aad = buildTeamEntryAAD(ENTRY_CTX.teamId, ENTRY_CTX.entryId, ENTRY_CTX.vaultType, ENTRY_CTX.itemKeyVersion);
      expect(await decryptData(encrypted, encKey, aad)).toBe("bytes");
    });

    it.each([
      ["teamId", { teamId: "team-other" }],
      ["entryId", { entryId: "entry-other" }],
      ["vaultType", { vaultType: VAULT_TYPE.OVERVIEW }],
      ["itemKeyVersion", { itemKeyVersion: ENTRY_CTX.itemKeyVersion + 1 }],
    ] as const)("fails to open when only %s differs", async (_field, change) => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const encrypted = await sealTeamEntryField("bound", encKey, ENTRY_CTX);
      await expect(openTeamEntryField(encrypted, encKey, { ...ENTRY_CTX, ...change })).rejects.toThrow();
    });

    it("control: the unchanged context opens", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const encrypted = await sealTeamEntryField("bound", encKey, ENTRY_CTX);
      await expect(openTeamEntryField(encrypted, encKey, { ...ENTRY_CTX })).resolves.toBe("bound");
    });

    it("fails with wrong key", async () => {
      const encKey1 = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const encKey2 = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const encrypted = await sealTeamEntryField("test", encKey1, ENTRY_CTX);
      await expect(openTeamEntryField(encrypted, encKey2, ENTRY_CTX)).rejects.toThrow();
    });

    it("refuses a no-AAD ciphertext", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const legacy = await encryptData("legacy", encKey);
      await expect(openTeamEntryField(legacy, encKey, ENTRY_CTX)).rejects.toThrow();
    });
  });

  describe("legacy entry points", () => {
    it("openLegacyTeamEntryField opens a no-AAD ciphertext", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      expect(await openLegacyTeamEntryField(await encryptData("legacy", encKey), encKey)).toBe("legacy");
    });

    it("openLegacyTeamEntryField fails on an AAD-bound ciphertext", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const bound = await sealTeamEntryField("bound", encKey, ENTRY_CTX);
      await expect(openLegacyTeamEntryField(bound, encKey)).rejects.toThrow();
    });

    it("sealLegacyTeamEntryField output opens only without AAD", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const sealed = await sealLegacyTeamEntryField("legacy", encKey);
      expect(await decryptData(sealed, encKey)).toBe("legacy");
      await expect(openTeamEntryField(sealed, encKey, ENTRY_CTX)).rejects.toThrow();
    });

    it("openTeamEntryFieldAt(0) opens without AAD and refuses an AAD-bound ciphertext", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      expect(await openTeamEntryFieldAt(await encryptData("legacy", encKey), encKey, ENTRY_CTX, 0)).toBe("legacy");
      const bound = await sealTeamEntryField("bound", encKey, ENTRY_CTX);
      await expect(openTeamEntryFieldAt(bound, encKey, ENTRY_CTX, 0)).rejects.toThrow();
    });

    it("openTeamEntryFieldAt(1) opens strictly and refuses a no-AAD ciphertext", async () => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const bound = await sealTeamEntryField("bound", encKey, ENTRY_CTX);
      expect(await openTeamEntryFieldAt(bound, encKey, ENTRY_CTX, 1)).toBe("bound");
      await expect(openTeamEntryFieldAt(await encryptData("legacy", encKey), encKey, ENTRY_CTX, 1)).rejects.toThrow();
    });

    it.each([
      ["2", 2],
      ["undefined", undefined],
      ["NaN", Number.NaN],
      ['the string "1"', "1"],
      ["1.5", 1.5],
      ["-1", -1],
    ])("openTeamEntryFieldAt(%s) throws before decrypting", async (_label, aadVersion) => {
      const encKey = await deriveTeamEncryptionKey(generateTeamSymmetricKey());
      const bound = await sealTeamEntryField("bound", encKey, ENTRY_CTX);
      await expect(openTeamEntryFieldAt(bound, encKey, ENTRY_CTX, aadVersion)).rejects.toThrow(
        "Unsupported team entry aadVersion",
      );
    });
  });

  describe("encryptTeamAttachment + decryptTeamAttachment", () => {
    it("encrypts and decrypts binary data", async () => {
      const teamKey = generateTeamSymmetricKey();
      const encKey = await deriveTeamEncryptionKey(teamKey);
      const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG header
      const dataBuf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;

      const encrypted = await encryptTeamAttachment(dataBuf, encKey);
      expect(encrypted.ciphertext).toBeInstanceOf(Uint8Array);
      expect(encrypted.iv).toHaveLength(24);
      expect(encrypted.authTag).toHaveLength(32);

      const decrypted = await decryptTeamAttachment(encrypted, encKey);
      expect(new Uint8Array(decrypted)).toEqual(data);
    });
  });

  describe("ECDH private key encryption with ecdhWrappingKey", () => {
    it("encrypts and decrypts ECDH private key via domain-separated wrapping key", async () => {
      const secretKey = crypto.getRandomValues(new Uint8Array(32));
      const ecdhWrapKey = await deriveEcdhWrappingKey(secretKey);

      const keyPair = await generateECDHKeyPair();
      const privBytes = await exportPrivateKey(keyPair.privateKey);

      // Encrypt with ecdhWrappingKey
      const { encryptBinary, decryptBinary } = await import("./crypto-client");
      const privBuf = privBytes.buffer.slice(
        privBytes.byteOffset,
        privBytes.byteOffset + privBytes.byteLength,
      ) as ArrayBuffer;
      const encrypted = await encryptBinary(privBuf, ecdhWrapKey);

      // Decrypt
      const decrypted = await decryptBinary(encrypted, ecdhWrapKey);
      const recoveredBytes = new Uint8Array(decrypted);
      expect(recoveredBytes).toEqual(privBytes);

      // Verify the recovered bytes produce a working ECDH private key
      const recovered = await importPrivateKey(recoveredBytes);
      expect(recovered.algorithm).toMatchObject({ name: "ECDH", namedCurve: "P-256" });
    });
  });

  describe("CURRENT_TEAM_WRAP_VERSION", () => {
    it("is 1", () => {
      expect(CURRENT_TEAM_WRAP_VERSION).toBe(1);
    });
  });

  describe("HKDF_ECDH_WRAP_INFO", () => {
    it("has expected value for domain separation", () => {
      expect(HKDF_ECDH_WRAP_INFO).toBe("passwd-sso-ecdh-v1");
    });
  });

  describe("full team E2E flow", () => {
    it("simulates complete flow: team creation → key distribution → encrypt/decrypt", async () => {
      // 1. Admin creates team → generates team symmetric key
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);

      // 2. Admin encrypts team data
      const entry = '{"title":"Team Secret","password":"team-pass-123"}';
      const encryptedEntry = await sealTeamEntryField(entry, teamEncKey, ENTRY_CTX);

      // 3. Member joins -> admin distributes team key
      const memberKeyPair = await generateECDHKeyPair();
      const memberPubJwk = await exportPublicKey(memberKeyPair.publicKey);

      const escrow = await createTeamKeyEscrow(
        teamKey,
        memberPubJwk,
        TEST_TEAM_ID,
        "member-001",
        1,
      );

      // 4. Member unwraps team key
      const unwrapped = await unwrapTeamKey(
        {
          ciphertext: escrow.encryptedTeamKey,
          iv: escrow.teamKeyIv,
          authTag: escrow.teamKeyAuthTag,
        },
        escrow.ephemeralPublicKey,
        memberKeyPair.privateKey,
        escrow.hkdfSalt,
        {
          teamId: TEST_TEAM_ID,
          toUserId: "member-001",
          keyVersion: 1,
          wrapVersion: escrow.wrapVersion,
        },
      );

      // 5. Member derives encryption key and decrypts data
      const memberEncKey = await deriveTeamEncryptionKey(unwrapped);
      const decrypted = await openTeamEntryField(encryptedEntry, memberEncKey, ENTRY_CTX);
      expect(decrypted).toBe(entry);

      // 6. Member creates new entry
      const newEntry = '{"title":"Member Entry","password":"new-pass"}';
      const newEncrypted = await sealTeamEntryField(newEntry, memberEncKey, ENTRY_CTX);

      // 7. Admin can decrypt member's entry
      const adminDecrypted = await openTeamEntryField(newEncrypted, teamEncKey, ENTRY_CTX);
      expect(adminDecrypted).toBe(newEntry);
    });
  });

  // ─── ItemKey Hierarchy ──────────────────────────────────────────

  describe("generateItemKey", () => {
    it("generates a 32-byte random key", () => {
      const key = generateItemKey();
      expect(key).toBeInstanceOf(Uint8Array);
      expect(key.length).toBe(32);
    });

    it("generates unique keys each time", () => {
      const key1 = generateItemKey();
      const key2 = generateItemKey();
      expect(hexEncode(key1)).not.toBe(hexEncode(key2));
    });
  });

  describe("deriveItemEncryptionKey", () => {
    it("derives an AES-256-GCM key from ItemKey", async () => {
      const itemKey = generateItemKey();
      const encKey = await deriveItemEncryptionKey(itemKey);
      expect(encKey.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
      expect(encKey.usages).toContain("encrypt");
      expect(encKey.usages).toContain("decrypt");
    });

    it("produces deterministic output for same input", async () => {
      const itemKey = generateItemKey();
      const key1 = await deriveItemEncryptionKey(itemKey);
      const key2 = await deriveItemEncryptionKey(itemKey);

      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("item-key-test");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, key1, data);
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, key2, encrypted);
      expect(new TextDecoder().decode(decrypted)).toBe("item-key-test");
    });

    it("different ItemKeys produce different encryption keys", async () => {
      const key1 = await deriveItemEncryptionKey(generateItemKey());
      const key2 = await deriveItemEncryptionKey(generateItemKey());

      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("cross-key");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, key1, data);
      await expect(
        crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, key2, encrypted),
      ).rejects.toThrow();
    });

    it("produces different key than deriveTeamEncryptionKey (domain separation)", async () => {
      const rawKey = generateItemKey();
      const itemEncKey = await deriveItemEncryptionKey(rawKey);
      const teamEncKey = await deriveTeamEncryptionKey(rawKey);

      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("domain-sep");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, itemEncKey, data);
      await expect(
        crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, teamEncKey, encrypted),
      ).rejects.toThrow();
    });
  });

  describe("wrapItemKey + unwrapItemKey (round-trip)", () => {
    it("wraps and unwraps ItemKey with AAD", async () => {
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);
      const itemKey = generateItemKey();
      const aad = new TextEncoder().encode("IK-aad-test");

      const wrapped = await wrapItemKey(itemKey, teamEncKey, aad);
      expect(wrapped.ciphertext).toBeTruthy();
      expect(wrapped.iv).toHaveLength(24);
      expect(wrapped.authTag).toHaveLength(32);

      const unwrapped = await unwrapItemKey(wrapped, teamEncKey, aad);
      expect(unwrapped).toEqual(itemKey);
    });

    it("fails with wrong AAD (transplant prevention)", async () => {
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);
      const itemKey = generateItemKey();
      const aad1 = new TextEncoder().encode("entry-1");
      const aad2 = new TextEncoder().encode("entry-2");

      const wrapped = await wrapItemKey(itemKey, teamEncKey, aad1);
      await expect(unwrapItemKey(wrapped, teamEncKey, aad2)).rejects.toThrow();
    });

    it("fails with wrong TeamKey", async () => {
      const teamKey1 = generateTeamSymmetricKey();
      const teamKey2 = generateTeamSymmetricKey();
      const encKey1 = await deriveTeamEncryptionKey(teamKey1);
      const encKey2 = await deriveTeamEncryptionKey(teamKey2);
      const itemKey = generateItemKey();
      const aad = new TextEncoder().encode("test");

      const wrapped = await wrapItemKey(itemKey, encKey1, aad);
      await expect(unwrapItemKey(wrapped, encKey2, aad)).rejects.toThrow();
    });

    it("unwrapped ItemKey can derive working encryption key", async () => {
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);
      const itemKey = generateItemKey();
      const aad = new TextEncoder().encode("test");

      const wrapped = await wrapItemKey(itemKey, teamEncKey, aad);
      const unwrapped = await unwrapItemKey(wrapped, teamEncKey, aad);

      const origEncKey = await deriveItemEncryptionKey(itemKey);
      const recoveredEncKey = await deriveItemEncryptionKey(unwrapped);

      // Encrypt with original, decrypt with recovered
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ivBuf = iv.buffer.slice(iv.byteOffset, iv.byteOffset + iv.byteLength) as ArrayBuffer;
      const data = new TextEncoder().encode("round-trip-data");
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv: ivBuf }, origEncKey, data);
      const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: ivBuf }, recoveredEncKey, encrypted);
      expect(new TextDecoder().decode(decrypted)).toBe("round-trip-data");
    });
  });

  describe("HKDF_ITEM_ENC_INFO", () => {
    it("has expected value for domain separation", () => {
      expect(HKDF_ITEM_ENC_INFO).toBe("passwd-sso-item-enc-v1");
    });
  });

  describe("re-exports", () => {
    it("re-exports ECDH functions from crypto-emergency", () => {
      expect(typeof generateECDHKeyPair).toBe("function");
      expect(typeof exportPublicKey).toBe("function");
    });

    it("re-exports hex functions from crypto-client", () => {
      const data = new Uint8Array([0xca, 0xfe]);
      expect(hexEncode(data)).toBe("cafe");
      expect(hexDecode("cafe")).toEqual(data);
    });
  });

  // C15: round-trip via the registry builder (OK scope)
  describe("C15 round-trip with registry AAD builder (OK scope)", () => {
    it("wrap→unwrap succeeds with matching registry AAD", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = hexEncode(salt);
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);
      const memberKeyPair = await generateECDHKeyPair();

      const encrypted = await wrapTeamKeyForMember(
        teamKey, ephemeralKeyPair.privateKey, memberKeyPair.publicKey, salt, TEST_CTX,
      );
      const unwrapped = await unwrapTeamKey(
        encrypted, ephemeralPubJwk, memberKeyPair.privateKey, saltHex, TEST_CTX,
      );
      expect(unwrapped).toEqual(teamKey);
    });

    it("anti-vacuous: decrypt with wrong teamId must reject", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = hexEncode(salt);
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);
      const memberKeyPair = await generateECDHKeyPair();

      const encrypted = await wrapTeamKeyForMember(
        teamKey, ephemeralKeyPair.privateKey, memberKeyPair.publicKey, salt, TEST_CTX,
      );
      await expect(
        unwrapTeamKey(encrypted, ephemeralPubJwk, memberKeyPair.privateKey, saltHex, makeCtx({ teamId: "attacker-team" })),
      ).rejects.toThrow();
    });

    it("anti-vacuous: decrypt with wrong toUserId must reject", async () => {
      const teamKey = generateTeamSymmetricKey();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const saltHex = hexEncode(salt);
      const ephemeralKeyPair = await generateECDHKeyPair();
      const ephemeralPubJwk = await exportPublicKey(ephemeralKeyPair.publicKey);
      const memberKeyPair = await generateECDHKeyPair();

      const encrypted = await wrapTeamKeyForMember(
        teamKey, ephemeralKeyPair.privateKey, memberKeyPair.publicKey, salt, TEST_CTX,
      );
      await expect(
        unwrapTeamKey(encrypted, ephemeralPubJwk, memberKeyPair.privateKey, saltHex, makeCtx({ toUserId: "attacker-user" })),
      ).rejects.toThrow();
    });
  });

  // C15: round-trip via the registry builder (OV scope)
  describe("C15 round-trip with registry AAD builder (OV scope)", () => {
    it("encrypt→decrypt succeeds with matching buildTeamEntryAAD (blob)", async () => {
      const teamKey = generateTeamSymmetricKey();
      const encKey = await deriveTeamEncryptionKey(teamKey);
      const teamId = "team-ov-rt";
      const entryId = "entry-ov-rt";
      const aad = buildTeamEntryAAD(teamId, entryId, VAULT_TYPE.BLOB, 1);
      const plaintext = '{"title":"OV round-trip","username":"u"}';

      const encrypted = await encryptData(plaintext, encKey, aad);
      const decrypted = await decryptData(encrypted, encKey, aad);
      expect(decrypted).toBe(plaintext);
    });

    it("anti-vacuous: wrong vaultType AAD must reject (OV blob ≠ OV overview)", async () => {
      const teamKey = generateTeamSymmetricKey();
      const encKey = await deriveTeamEncryptionKey(teamKey);
      const teamId = "team-ov-rt";
      const entryId = "entry-ov-rt";
      const blobAad = buildTeamEntryAAD(teamId, entryId, VAULT_TYPE.BLOB, 1);
      const overviewAad = buildTeamEntryAAD(teamId, entryId, VAULT_TYPE.OVERVIEW, 1);

      const encrypted = await encryptData("secret", encKey, blobAad);
      await expect(decryptData(encrypted, encKey, overviewAad)).rejects.toThrow();
    });
  });

  // C15: round-trip via the registry builder (IK scope)
  describe("C15 round-trip with registry AAD builder (IK scope)", () => {
    it("wrapItemKey→unwrapItemKey succeeds with matching buildItemKeyWrapAAD", async () => {
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);
      const itemKey = generateItemKey();
      const teamId = "team-ik-rt";
      const entryId = "entry-ik-rt";
      const aad = buildItemKeyWrapAAD(teamId, entryId, 2);

      const wrapped = await wrapItemKey(itemKey, teamEncKey, aad);
      const unwrapped = await unwrapItemKey(wrapped, teamEncKey, aad);
      expect(unwrapped).toEqual(itemKey);
    });

    it("anti-vacuous: wrong teamKeyVersion AAD must reject", async () => {
      const teamKey = generateTeamSymmetricKey();
      const teamEncKey = await deriveTeamEncryptionKey(teamKey);
      const itemKey = generateItemKey();
      const teamId = "team-ik-rt";
      const entryId = "entry-ik-rt";
      const aad1 = buildItemKeyWrapAAD(teamId, entryId, 2);
      const aad2 = buildItemKeyWrapAAD(teamId, entryId, 3);

      const wrapped = await wrapItemKey(itemKey, teamEncKey, aad1);
      await expect(unwrapItemKey(wrapped, teamEncKey, aad2)).rejects.toThrow();
    });
  });

  // Team attachment CEK wrap (TW scope, mode-2)
  describe("team attachment CEK wrap (TW scope)", () => {
    const TW_CTX: TeamAttachmentCekWrapContext = {
      teamId: "team-tw-rt",
      entryId: "entry-tw-rt",
      attachmentId: "attachment-tw-rt",
      itemKeyVersion: 2,
      cekWrapAadVersion: 1,
    };
    const newCek = () => crypto.getRandomValues(new Uint8Array(32));

    it("HKDF_ITEM_CEKWRAP_INFO has its own domain value", () => {
      expect(HKDF_ITEM_CEKWRAP_INFO).toBe("passwd-sso-item-cekwrap-v1");
      expect(HKDF_ITEM_CEKWRAP_INFO).not.toBe(HKDF_ITEM_ENC_INFO);
    });

    it("derives a non-extractable AES-256-GCM key for encrypt/decrypt", async () => {
      const key = await deriveItemCekWrapKey(generateItemKey());
      expect(key.algorithm).toMatchObject({ name: "AES-GCM", length: 256 });
      expect(key.extractable).toBe(false);
      expect([...key.usages].sort()).toEqual(["decrypt", "encrypt"]);
    });

    it("wrap→unwrap round-trips the CEK under the same ItemKey and AAD", async () => {
      const itemKey = generateItemKey();
      const cek = newCek();
      const wrapped = await wrapTeamAttachmentCek(cek, await deriveItemCekWrapKey(itemKey), TW_CTX);
      // A separately derived key from the same ItemKey opens it (determinism).
      const unwrapped = await unwrapTeamAttachmentCek(wrapped, await deriveItemCekWrapKey(itemKey), TW_CTX);
      expect(unwrapped).toEqual(cek);
    });

    it.each([
      ["teamId", { teamId: "other-team" }],
      ["entryId", { entryId: "other-entry" }],
      ["attachmentId", { attachmentId: "other-attachment" }],
      ["itemKeyVersion", { itemKeyVersion: 3 }],
      ["cekWrapAadVersion", { cekWrapAadVersion: 2 }],
    ] as const)("anti-vacuous: unwrap under a different %s rejects", async (_field, change) => {
      const itemKey = generateItemKey();
      const key = await deriveItemCekWrapKey(itemKey);
      const wrapped = await wrapTeamAttachmentCek(newCek(), key, TW_CTX);
      await expect(unwrapTeamAttachmentCek(wrapped, key, { ...TW_CTX, ...change })).rejects.toThrow();
    });

    it("anti-vacuous: unwrap under a different ItemKey rejects", async () => {
      const wrapped = await wrapTeamAttachmentCek(newCek(), await deriveItemCekWrapKey(generateItemKey()), TW_CTX);
      await expect(
        unwrapTeamAttachmentCek(wrapped, await deriveItemCekWrapKey(generateItemKey()), TW_CTX),
      ).rejects.toThrow();
    });

    it("domain separation: the content key of the same ItemKey cannot open a CEK wrap", async () => {
      const itemKey = generateItemKey();
      const wrapped = await wrapTeamAttachmentCek(newCek(), await deriveItemCekWrapKey(itemKey), TW_CTX);
      await expect(
        unwrapTeamAttachmentCek(wrapped, await deriveItemEncryptionKey(itemKey), TW_CTX),
      ).rejects.toThrow();
    });

    it("domain separation: a CEK wrapped under the content key does not open with the CEK-wrap key", async () => {
      const itemKey = generateItemKey();
      // Control: the same call shape round-trips when both sides use the content key.
      const contentKey = await deriveItemEncryptionKey(itemKey);
      const cek = newCek();
      const wrapped = await wrapTeamAttachmentCek(cek, contentKey, TW_CTX);
      expect(await unwrapTeamAttachmentCek(wrapped, contentKey, TW_CTX)).toEqual(cek);
      await expect(
        unwrapTeamAttachmentCek(wrapped, await deriveItemCekWrapKey(itemKey), TW_CTX),
      ).rejects.toThrow();
    });
  });

  describe("team key wrap known-answer vector", () => {
    // Frozen output of wrapTeamKeyForMember. Round-trip tests cannot catch a
    // change to the HKDF info, salt use or AAD made identically on both sides;
    // this pins the wire format.
    const KAT = {
      memberPrivateJwk: {
        kty: "EC",
        crv: "P-256",
        x: "BUnfzvL6AFdVRUIrl4L8yVk17NQujVCXYdJntTc5Trs",
        y: "wkn9DqcgAjDEI_Lqa1oNQS-pDeNS34LvuYC098SBRmw",
        d: "liK4KCgUwrbIs0UTEhhShRQ90Jmgauj0HKne5lRSZZY",
      },
      ephemeralPublicKey:
        '{"key_ops":[],"ext":true,"kty":"EC","x":"8xMyzoeEp8vrPlqO38VG3Y0zKmHG8F60vgey7JJwM4g","y":"9qoQgT3uJc6dRnEjlMj160kqZ3B_0oe47_mvJttmsi0","crv":"P-256"}',
      hkdfSalt: "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
      teamKey: "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
      ctx: { teamId: "team-kat", toUserId: "user-kat", keyVersion: 3, wrapVersion: 1 },
      enc: {
        ciphertext: "cf698fad0d0eb94697261b23a20167d4fb2147123e088db1742db864ba798b3c",
        iv: "89bd4df07386cb9d2808d935",
        authTag: "556a20dafef181ef7d87484c6f55c297",
      },
    };

    async function memberKey(): Promise<CryptoKey> {
      return crypto.subtle.importKey(
        "jwk",
        KAT.memberPrivateJwk,
        { name: "ECDH", namedCurve: "P-256" },
        false,
        ["deriveKey", "deriveBits"],
      );
    }

    it("unwrapTeamKey opens the frozen wrap to the known team key", async () => {
      const teamKey = await unwrapTeamKey(
        KAT.enc,
        KAT.ephemeralPublicKey,
        await memberKey(),
        KAT.hkdfSalt,
        KAT.ctx,
      );
      expect(hexEncode(teamKey)).toBe(KAT.teamKey);
    });

    it("the frozen wrap does not open under a different wrap context", async () => {
      await expect(
        unwrapTeamKey(KAT.enc, KAT.ephemeralPublicKey, await memberKey(), KAT.hkdfSalt, {
          ...KAT.ctx,
          keyVersion: 4,
        }),
      ).rejects.toThrow();
    });
  });
});
