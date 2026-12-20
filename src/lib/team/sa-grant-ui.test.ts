import { describe, it, expect } from "vitest";
import { makeSaPublicKey } from "@/__tests__/helpers/sa-public-key-fixtures";
import {
  canonicalizePastedJwk,
  displayFingerprint,
  fingerprintPasteMatches,
  SA_GRANT_INELIGIBLE,
  saGrantIneligibleReason,
  selectBulkRefreshGroups,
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

describe("displayFingerprint", () => {
  it("shows the first and last 8 hex of a full fingerprint, lowercased", () => {
    expect(displayFingerprint(` ${FP_A.toUpperCase()} `)).toBe(`${"a".repeat(8)}…${"a".repeat(8)}`);
  });

  it("is never accepted as a paste of the fingerprint it shows", () => {
    expect(fingerprintPasteMatches(displayFingerprint(FP_A), FP_A)).toBe(false);
  });
});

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

/** Selected grant ids, flattened across the groups. */
function selectBulkRefreshIds(
  grants: SaGrantRow[],
  accounts: TeamServiceAccount[],
): string[] {
  return selectBulkRefreshGroups(grants, accounts).flatMap((g) => g.grants.map((r) => r.id));
}

describe("saGrantIneligibleReason", () => {
  const none = new Set<string>();

  it("returns null for an active account with a key and no grant on the entry", () => {
    expect(saGrantIneligibleReason(account({}), none)).toBeNull();
  });

  it("reports an account already granted this entry, ahead of its other reasons", () => {
    expect(
      saGrantIneligibleReason(account({ isActive: false, ecdhPublicKey: null }), new Set(["sa1"])),
    ).toBe(SA_GRANT_INELIGIBLE.ALREADY_GRANTED);
  });

  it("reports an inactive account", () => {
    expect(saGrantIneligibleReason(account({ isActive: false }), none)).toBe(SA_GRANT_INELIGIBLE.INACTIVE);
  });

  it("reports an inactive account without a key as inactive", () => {
    expect(saGrantIneligibleReason(account({ isActive: false, ecdhPublicKey: null }), none)).toBe(
      SA_GRANT_INELIGIBLE.INACTIVE,
    );
  });

  it("reports an account without a registered public key", () => {
    expect(saGrantIneligibleReason(account({ ecdhPublicKey: null }), none)).toBe(
      SA_GRANT_INELIGIBLE.NO_PUBLIC_KEY,
    );
  });
});

describe("selectBulkRefreshGroups", () => {
  it("selects an item_key_changed row on the key the grant was wrapped to", () => {
    expect(selectBulkRefreshIds([grant({})], [account({})])).toEqual(["g1"]);
  });

  it("excludes an sa_key_changed row even when the fingerprints now agree", () => {
    const rows = selectBulkRefreshIds(
      [grant({ reason: "sa_key_changed" })],
      [account({ ecdhPublicKeyFingerprint: FP_A })],
    );
    expect(rows).toEqual([]);
  });

  it("excludes an item_key_changed row whose recipient fingerprint differs from the SA's", () => {
    const rows = selectBulkRefreshIds(
      [grant({ recipientKeyFingerprint: FP_A })],
      [account({ ecdhPublicKeyFingerprint: FP_B })],
    );
    expect(rows).toEqual([]);
  });

  it("excludes live and paused rows and rows whose SA is unknown", () => {
    const rows = selectBulkRefreshIds(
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
    const rows = selectBulkRefreshIds(
      [
        grant({ id: "ok" }),
        grant({ id: "skey", reason: "sa_key_changed" }),
        grant({ id: "other", serviceAccountId: "sa2" }),
      ],
      [account({}), account({ id: "sa2", ecdhPublicKeyFingerprint: FP_B })],
    );
    expect(rows).toEqual(["ok"]);
  });

  it("excludes rows whose SA has no registered key", () => {
    expect(
      selectBulkRefreshIds([grant({})], [account({ ecdhPublicKey: null, ecdhPublicKeyFingerprint: null })]),
    ).toEqual([]);
  });

  it("groups an SA's rows together so one paste covers them", () => {
    const groups = selectBulkRefreshGroups(
      [grant({ id: "a1" }), grant({ id: "b1", serviceAccountId: "sa2" }), grant({ id: "a2" })],
      [account({}), account({ id: "sa2" })],
    );
    expect(groups.map((g) => [g.serviceAccount.id, g.grants.map((r) => r.id)])).toEqual([
      ["sa1", ["a1", "a2"]],
      ["sa2", ["b1"]],
    ]);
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
