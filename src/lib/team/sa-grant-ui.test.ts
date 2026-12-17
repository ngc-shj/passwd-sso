import { describe, it, expect } from "vitest";
import { makeSaPublicKey } from "@/__tests__/helpers/sa-public-key-fixtures";
import {
  canonicalizePastedJwk,
  fingerprintPasteMatches,
  refreshNeedsFingerprintPaste,
  selectBulkRefreshGrants,
  type SaGrantRow,
  type TeamServiceAccount,
} from "./sa-grant-ui";

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

function grant(over: Partial<SaGrantRow>): SaGrantRow {
  return {
    id: "g1",
    entryId: "e1",
    serviceAccountId: "sa1",
    serviceAccountName: "soma",
    status: "invalidated",
    reason: "item_key_changed",
    recipientKeyFingerprint: FP_A,
    createdAt: "2026-12-01T00:00:00Z",
    refreshedAt: null,
    ...over,
  };
}

function account(over: Partial<TeamServiceAccount>): TeamServiceAccount {
  return {
    id: "sa1",
    name: "soma",
    isActive: true,
    ecdhPublicKey: "{}",
    ecdhPublicKeyFingerprint: FP_A,
    ecdhPublicKeyRegisteredAt: "2026-12-01T00:00:00Z",
    ...over,
  };
}

describe("fingerprintPasteMatches", () => {
  it("accepts the full fingerprint in any case with surrounding whitespace", () => {
    expect(fingerprintPasteMatches(`  ${FP_A.toUpperCase()}\n`, FP_A)).toBe(true);
  });

  it("refuses a suffix, a prefix and a different value", () => {
    expect(fingerprintPasteMatches(FP_A.slice(-16), FP_A)).toBe(false);
    expect(fingerprintPasteMatches(FP_A.slice(0, 63), FP_A)).toBe(false);
    expect(fingerprintPasteMatches(FP_B, FP_A)).toBe(false);
  });

  it("refuses everything while no fingerprint has been computed", () => {
    expect(fingerprintPasteMatches(FP_A, null)).toBe(false);
  });
});

describe("refreshNeedsFingerprintPaste", () => {
  it("is false only when the SA key is the one the grant names", () => {
    expect(refreshNeedsFingerprintPaste(FP_A, FP_A)).toBe(false);
    expect(refreshNeedsFingerprintPaste(FP_A.toUpperCase(), FP_A)).toBe(false);
    expect(refreshNeedsFingerprintPaste(FP_B, FP_A)).toBe(true);
    expect(refreshNeedsFingerprintPaste(null, FP_A)).toBe(true);
  });
});

describe("selectBulkRefreshGrants", () => {
  it("selects an item_key_changed row on the key the grant was wrapped to", () => {
    const rows = selectBulkRefreshGrants([grant({})], [account({})]);
    expect(rows.map((r) => r.id)).toEqual(["g1"]);
  });

  it("excludes an sa_key_changed row even when the fingerprints now agree", () => {
    const rows = selectBulkRefreshGrants(
      [grant({ reason: "sa_key_changed" })],
      [account({ ecdhPublicKeyFingerprint: FP_A })],
    );
    expect(rows).toEqual([]);
  });

  it("excludes an item_key_changed row whose recipient fingerprint differs from the SA's", () => {
    const rows = selectBulkRefreshGrants(
      [grant({ recipientKeyFingerprint: FP_A })],
      [account({ ecdhPublicKeyFingerprint: FP_B })],
    );
    expect(rows).toEqual([]);
  });

  it("excludes live and paused rows and rows whose SA is unknown", () => {
    const rows = selectBulkRefreshGrants(
      [
        grant({ id: "live", status: "live", reason: null }),
        grant({ id: "paused", status: "paused", reason: "sa_inactive" }),
        grant({ id: "orphan", serviceAccountId: "missing" }),
      ],
      [account({})],
    );
    expect(rows).toEqual([]);
  });

  it("selects only the qualifying rows of a mixed list", () => {
    const rows = selectBulkRefreshGrants(
      [
        grant({ id: "ok" }),
        grant({ id: "skey", reason: "sa_key_changed" }),
        grant({ id: "other", serviceAccountId: "sa2" }),
      ],
      [account({}), account({ id: "sa2", ecdhPublicKeyFingerprint: FP_B })],
    );
    expect(rows.map((r) => r.id)).toEqual(["ok"]);
  });
});

describe("canonicalizePastedJwk", () => {
  it("drops key_ops and ext from a WebCrypto export and fingerprints the canonical form", async () => {
    const { jwk, fingerprint } = await makeSaPublicKey();
    const exported = JSON.stringify({ ...JSON.parse(jwk), key_ops: [], ext: true });
    const result = await canonicalizePastedJwk(`  ${exported}  `);
    expect(result).toEqual({ canonical: jwk, fingerprint });
  });

  it("refuses a private key", async () => {
    const { jwk } = await makeSaPublicKey();
    await expect(
      canonicalizePastedJwk(JSON.stringify({ ...JSON.parse(jwk), d: "x" })),
    ).rejects.toMatchObject({ name: "PrivateKeySuppliedError" });
  });

  it("refuses text that is not a JWK", async () => {
    await expect(canonicalizePastedJwk("not json")).rejects.toMatchObject({
      name: "InvalidPublicKeyError",
    });
  });
});
