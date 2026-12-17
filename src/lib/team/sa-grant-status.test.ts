import { describe, expect, it } from "vitest";
import { classifySaGrant, type SaGrantAccountFacts, type SaGrantEntryFacts, type SaGrantFacts } from "./sa-grant-status";

const ITEM_KEY_ID = "11111111-1111-4111-8111-111111111111";
const FP = "a".repeat(64);

const grant = (over: Partial<SaGrantFacts> = {}): SaGrantFacts => ({
  itemKeyId: ITEM_KEY_ID,
  recipientKeyFingerprint: FP,
  invalidatedAt: null,
  invalidatedReason: null,
  ...over,
});
const entry = (over: Partial<SaGrantEntryFacts> = {}): SaGrantEntryFacts => ({
  itemKeyId: ITEM_KEY_ID,
  deletedAt: null,
  ...over,
});
const sa = (over: Partial<SaGrantAccountFacts> = {}): SaGrantAccountFacts => ({
  isActive: true,
  ecdhPublicKeyFingerprint: FP,
  ...over,
});

describe("classifySaGrant", () => {
  it("is live when nothing differs", () => {
    expect(classifySaGrant(grant(), entry(), sa())).toEqual({ status: "live", reason: null });
  });

  it("matches ItemKey ids and fingerprints case-insensitively", () => {
    expect(
      classifySaGrant(
        grant({ itemKeyId: ITEM_KEY_ID.toUpperCase(), recipientKeyFingerprint: FP.toUpperCase() }),
        entry(),
        sa(),
      ).status,
    ).toBe("live");
  });

  it("reports a persisted ITEM_KEY_CHANGED invalidation", () => {
    expect(
      classifySaGrant(grant({ invalidatedAt: new Date(), invalidatedReason: "ITEM_KEY_CHANGED" }), entry(), sa()),
    ).toEqual({ status: "invalidated", reason: "item_key_changed" });
  });

  it("reports a persisted SA_KEY_CHANGED invalidation", () => {
    expect(
      classifySaGrant(grant({ invalidatedAt: new Date(), invalidatedReason: "SA_KEY_CHANGED" }), entry(), sa()),
    ).toEqual({ status: "invalidated", reason: "sa_key_changed" });
  });

  it("reports item_key_mismatch when the entry has another ItemKey", () => {
    expect(
      classifySaGrant(grant(), entry({ itemKeyId: "22222222-2222-4222-8222-222222222222" }), sa()),
    ).toEqual({ status: "invalidated", reason: "item_key_mismatch" });
  });

  it("reports item_key_mismatch when the entry has no ItemKey (null never matches)", () => {
    expect(classifySaGrant(grant(), entry({ itemKeyId: null }), sa()).reason).toBe("item_key_mismatch");
  });

  it("reports sa_key_missing when the SA has no key", () => {
    expect(classifySaGrant(grant(), entry(), sa({ ecdhPublicKeyFingerprint: null }))).toEqual({
      status: "invalidated",
      reason: "sa_key_missing",
    });
  });

  it("reports sa_key_mismatch when the SA key differs from the grant's", () => {
    expect(classifySaGrant(grant(), entry(), sa({ ecdhPublicKeyFingerprint: "b".repeat(64) }))).toEqual({
      status: "invalidated",
      reason: "sa_key_mismatch",
    });
  });

  it("pauses for an inactive SA", () => {
    expect(classifySaGrant(grant(), entry(), sa({ isActive: false }))).toEqual({
      status: "paused",
      reason: "sa_inactive",
    });
  });

  it("pauses for a trashed entry", () => {
    expect(classifySaGrant(grant(), entry({ deletedAt: new Date() }), sa())).toEqual({
      status: "paused",
      reason: "entry_trashed",
    });
  });

  describe("precedence", () => {
    it("persisted invalidation wins over a mismatch, a pause and a trashed entry", () => {
      const r = classifySaGrant(
        grant({ invalidatedAt: new Date(), invalidatedReason: "SA_KEY_CHANGED" }),
        entry({ itemKeyId: "22222222-2222-4222-8222-222222222222", deletedAt: new Date() }),
        sa({ isActive: false, ecdhPublicKeyFingerprint: null }),
      );
      expect(r).toEqual({ status: "invalidated", reason: "sa_key_changed" });
    });

    it("an ItemKey mismatch wins over an SA key problem", () => {
      const r = classifySaGrant(
        grant(),
        entry({ itemKeyId: "22222222-2222-4222-8222-222222222222" }),
        sa({ ecdhPublicKeyFingerprint: null }),
      );
      expect(r.reason).toBe("item_key_mismatch");
    });

    it("an SA key mismatch wins over sa_inactive and entry_trashed", () => {
      const r = classifySaGrant(
        grant(),
        entry({ deletedAt: new Date() }),
        sa({ isActive: false, ecdhPublicKeyFingerprint: "b".repeat(64) }),
      );
      expect(r).toEqual({ status: "invalidated", reason: "sa_key_mismatch" });
    });

    it("sa_inactive wins over entry_trashed", () => {
      const r = classifySaGrant(grant(), entry({ deletedAt: new Date() }), sa({ isActive: false }));
      expect(r.reason).toBe("sa_inactive");
    });
  });
});
