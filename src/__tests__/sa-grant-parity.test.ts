import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  buildSaGrantWrapAAD as appBuildSaGrantWrapAAD,
  buildTeamEntryAAD as appBuildTeamEntryAAD,
} from "@/lib/crypto/crypto-aad";
import {
  canonicalEcPublicJwk as appCanonical,
  saPublicKeyFingerprint as appFingerprint,
  unwrapItemKeyAsServiceAccount as appUnwrap,
  wrapItemKeyForServiceAccount as appWrap,
  type SaGrantWrap,
  type SaGrantWrapContext,
} from "@/lib/crypto/crypto-sa-grant";
import { deriveItemEncryptionKey, openTeamEntryField } from "@/lib/crypto/crypto-team";
import { hexEncode } from "@/lib/crypto/crypto-client";
import {
  buildSaGrantWrapAAD as cliBuildSaGrantWrapAAD,
  buildTeamEntryAAD as cliBuildTeamEntryAAD,
} from "../../cli/src/lib/crypto-aad";
import {
  canonicalEcPublicJwk as cliCanonical,
  saPublicKeyFingerprint as cliFingerprint,
  importSaPrivateKey,
  unwrapItemKeyAsServiceAccount as cliUnwrap,
  openGrantedEntryBlob,
} from "../../cli/src/lib/crypto-sa-grant";
import { GRANT_NOT_LIVE_REASONS } from "../../cli/src/lib/v1-entry-failure";
import { SA_GRANT_REASON } from "@/lib/team/sa-grant-status";

// Recurrence guard for the web ↔ CLI desync class on the service-account grant
// wrap: the CLI cannot import src/, so the two implementations are held to one
// frozen vector file, produced by scripts/generate-sa-grant-vectors.mjs from the
// web implementation. Both directions are exercised, and the fixture is
// re-derived with the web implementation so the file cannot drift from it.

interface Vectors {
  recipientPrivateJwk: JsonWebKey;
  recipientPublicKey: string;
  recipientFingerprint: string;
  ctx: SaGrantWrapContext;
  itemKey: string;
  wrap: SaGrantWrap;
  entry: {
    id: string;
    teamId: string;
    encryptedBlob: string;
    blobIv: string;
    blobAuthTag: string;
    aadVersion: number;
    itemKeyVersion: number;
    itemKeyId: string;
  };
  plaintext: string;
  aad: { sg: string; ov: string };
  reasons: string[];
}

const V = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../cli/src/__tests__/fixtures/sa-grant-vectors.json", import.meta.url)),
    "utf8",
  ),
) as Vectors;

async function privateKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    V.recipientPrivateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
}

describe("SA grant parity (web ↔ CLI)", () => {
  it("SG AAD: web === CLI === frozen vector", () => {
    expect(hexEncode(appBuildSaGrantWrapAAD(V.ctx))).toBe(V.aad.sg);
    expect(hexEncode(cliBuildSaGrantWrapAAD(V.ctx))).toBe(V.aad.sg);
  });

  it("OV AAD at the entry's itemKeyVersion: web === CLI === frozen vector", () => {
    const { teamId, id, itemKeyVersion } = V.entry;
    expect(hexEncode(appBuildTeamEntryAAD(teamId, id, "blob", itemKeyVersion))).toBe(V.aad.ov);
    expect(hexEncode(cliBuildTeamEntryAAD(teamId, id, "blob", itemKeyVersion))).toBe(V.aad.ov);
  });

  it("canonical key and fingerprint: web === CLI === frozen vector", async () => {
    expect(await appCanonical(V.recipientPublicKey)).toBe(V.recipientPublicKey);
    expect(await cliCanonical(V.recipientPublicKey)).toBe(V.recipientPublicKey);
    expect(await appFingerprint(V.recipientPublicKey)).toBe(V.recipientFingerprint);
    expect(await cliFingerprint(V.recipientPublicKey)).toBe(V.recipientFingerprint);
  });

  it("the frozen wrap unwraps to the frozen ItemKey in both implementations", async () => {
    expect(hexEncode(await appUnwrap(V.wrap, await privateKey(), V.ctx))).toBe(V.itemKey);
    expect(hexEncode(await cliUnwrap(V.wrap, await importSaPrivateKey(V.recipientPrivateJwk), V.ctx))).toBe(
      V.itemKey,
    );
  });

  it("re-derives the fixture: the web implementation opens the frozen blob with the frozen ItemKey", async () => {
    const itemKey = await appUnwrap(V.wrap, await privateKey(), V.ctx);
    const text = await openTeamEntryField(
      { ciphertext: V.entry.encryptedBlob, iv: V.entry.blobIv, authTag: V.entry.blobAuthTag },
      await deriveItemEncryptionKey(itemKey),
      { teamId: V.entry.teamId, entryId: V.entry.id, vaultType: "blob", itemKeyVersion: V.entry.itemKeyVersion },
    );
    expect(text).toBe(V.plaintext);
  });

  it("the CLI opens the frozen blob end to end", async () => {
    const grant = { ...V.wrap, serviceAccountId: V.ctx.serviceAccountId, itemKeyId: V.ctx.itemKeyId };
    expect(
      await openGrantedEntryBlob(
        V.entry,
        grant,
        V.ctx.serviceAccountId,
        await importSaPrivateKey(V.recipientPrivateJwk),
      ),
    ).toBe(V.plaintext);
  });

  it("a fresh web wrap opens in the CLI", async () => {
    const itemKey = crypto.getRandomValues(new Uint8Array(32));
    const wrap = await appWrap(itemKey, V.recipientPublicKey, V.ctx);
    const opened = await cliUnwrap(wrap, await importSaPrivateKey(V.recipientPrivateJwk), V.ctx);
    expect(hexEncode(opened)).toBe(hexEncode(itemKey));
  });

  it("a wrap for another entry does not open in the CLI", async () => {
    const wrap = await appWrap(crypto.getRandomValues(new Uint8Array(32)), V.recipientPublicKey, {
      ...V.ctx,
      entryId: "other-entry",
    });
    await expect(
      cliUnwrap(wrap, await importSaPrivateKey(V.recipientPrivateJwk), V.ctx),
    ).rejects.toThrow();
  });
});

describe("SA grant reason vocabulary (web ↔ CLI)", () => {
  it("the CLI's not-live reasons are exactly the adjudicator's", () => {
    expect([...GRANT_NOT_LIVE_REASONS].sort()).toEqual(Object.values(SA_GRANT_REASON).sort());
  });

  // The CLI job pins its copy to the fixture (cli/src/__tests__/unit/sa-mode.test.ts);
  // this pins the fixture to the adjudicator, so each side fails in its own job.
  it("the vector fixture's reasons are exactly the adjudicator's", () => {
    expect(V.reasons).toEqual(Object.values(SA_GRANT_REASON).sort());
  });
});
