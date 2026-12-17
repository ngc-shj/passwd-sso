/**
 * One set of grant / entry / service-account fixtures with the verdict
 * `classifySaGrant` must return for each. The C4 list routes and the C6 fetch
 * route run the same rows, so the single adjudicator is held behaviourally.
 */

export const SA_GRANT_TEAM_ID = "tttttttt-0000-4000-8000-000000000001";
export const SA_GRANT_ENTRY_ID = "eeeeeeee-0000-4000-8000-000000000001";
export const SA_GRANT_SA_ID = "aaaaaaaa-0000-4000-8000-000000000001";
export const SA_GRANT_ITEM_KEY_ID = "11111111-0000-4000-8000-000000000001";
export const SA_GRANT_FINGERPRINT = "a".repeat(64);

interface RowParts {
  grant?: Record<string, unknown>;
  entry?: Record<string, unknown>;
  sa?: Record<string, unknown>;
}

/** A grant row as the routes select it (grant columns, entry and service account relations). */
export function saGrantRow(parts: RowParts = {}) {
  return {
    id: "gggggggg-0000-4000-8000-000000000001",
    serviceAccountId: SA_GRANT_SA_ID,
    entryId: SA_GRANT_ENTRY_ID,
    teamId: SA_GRANT_TEAM_ID,
    itemKeyId: SA_GRANT_ITEM_KEY_ID,
    recipientKeyFingerprint: SA_GRANT_FINGERPRINT,
    ephemeralPublicKey: "eph-jwk",
    hkdfSalt: "salt",
    encryptedItemKey: "wrapped-ik",
    itemKeyIv: "iv",
    itemKeyAuthTag: "tag",
    wrapVersion: 1,
    invalidatedAt: null,
    invalidatedReason: null,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    refreshedAt: null,
    ...parts.grant,
    entry: {
      id: SA_GRANT_ENTRY_ID,
      teamId: SA_GRANT_TEAM_ID,
      encryptedBlob: "blob-ct",
      blobIv: "biv",
      blobAuthTag: "btag",
      aadVersion: 1,
      itemKeyVersion: 1,
      itemKeyId: SA_GRANT_ITEM_KEY_ID,
      deletedAt: null,
      ...parts.entry,
    },
    serviceAccount: {
      name: "z1mn-soma",
      isActive: true,
      ecdhPublicKeyFingerprint: SA_GRANT_FINGERPRINT,
      ...parts.sa,
    },
  };
}

const OTHER_ITEM_KEY = "22222222-0000-4000-8000-000000000002";

export interface SaGrantMatrixCase {
  name: string;
  row: () => ReturnType<typeof saGrantRow>;
  expected: { status: "live" | "invalidated" | "paused"; reason: string | null };
}

export const SA_GRANT_FIXTURE_MATRIX: SaGrantMatrixCase[] = [
  { name: "live", row: () => saGrantRow(), expected: { status: "live", reason: null } },
  {
    name: "persisted ITEM_KEY_CHANGED",
    row: () => saGrantRow({ grant: { invalidatedAt: new Date(), invalidatedReason: "ITEM_KEY_CHANGED" } }),
    expected: { status: "invalidated", reason: "item_key_changed" },
  },
  {
    name: "persisted SA_KEY_CHANGED",
    row: () => saGrantRow({ grant: { invalidatedAt: new Date(), invalidatedReason: "SA_KEY_CHANGED" } }),
    expected: { status: "invalidated", reason: "sa_key_changed" },
  },
  {
    name: "entry ItemKey differs without a persisted invalidation",
    row: () => saGrantRow({ entry: { itemKeyId: OTHER_ITEM_KEY } }),
    expected: { status: "invalidated", reason: "item_key_mismatch" },
  },
  {
    name: "SA key missing",
    row: () => saGrantRow({ sa: { ecdhPublicKeyFingerprint: null } }),
    expected: { status: "invalidated", reason: "sa_key_missing" },
  },
  {
    name: "SA fingerprint differs without a persisted invalidation",
    row: () => saGrantRow({ sa: { ecdhPublicKeyFingerprint: "b".repeat(64) } }),
    expected: { status: "invalidated", reason: "sa_key_mismatch" },
  },
  {
    name: "inactive SA",
    row: () => saGrantRow({ sa: { isActive: false } }),
    expected: { status: "paused", reason: "sa_inactive" },
  },
  {
    name: "trashed entry",
    row: () => saGrantRow({ entry: { deletedAt: new Date() } }),
    expected: { status: "paused", reason: "entry_trashed" },
  },
  {
    name: "precedence: persisted invalidation over mismatch, inactive and trashed",
    row: () =>
      saGrantRow({
        grant: { invalidatedAt: new Date(), invalidatedReason: "SA_KEY_CHANGED" },
        entry: { itemKeyId: OTHER_ITEM_KEY, deletedAt: new Date() },
        sa: { isActive: false, ecdhPublicKeyFingerprint: null },
      }),
    expected: { status: "invalidated", reason: "sa_key_changed" },
  },
  {
    name: "precedence: SA key mismatch over inactive and trashed",
    row: () =>
      saGrantRow({
        entry: { deletedAt: new Date() },
        sa: { isActive: false, ecdhPublicKeyFingerprint: "b".repeat(64) },
      }),
    expected: { status: "invalidated", reason: "sa_key_mismatch" },
  },
];
