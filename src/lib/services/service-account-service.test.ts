import { describe, it, expect, vi } from "vitest";
import {
  SA_UPDATE_KIND,
  ServiceAccountRefusal,
  classifySaUpdate,
  clampTokenExpiry,
  deactivationSourceOf,
  hasTenantFootprint,
  mintSaToken,
  teamCapLockKey,
  tenantDeleteServiceAccount,
  tenantRevokeServiceAccountToken,
} from "@/lib/services/service-account-service";
import { MS_PER_DAY } from "@/lib/constants/time";

const active = { isActive: true, name: "ops", description: "d" };
const inactive = { ...active, isActive: false };

describe("classifySaUpdate", () => {
  it("classifies inactive→active as a reactivation", () => {
    expect(classifySaUpdate(inactive, { isActive: true })).toBe(SA_UPDATE_KIND.REACTIVATE);
  });

  it("classifies a reactivation that also renames as a reactivation", () => {
    expect(classifySaUpdate(inactive, { isActive: true, name: "other" })).toBe(SA_UPDATE_KIND.REACTIVATE);
  });

  it("classifies active→inactive with unchanged fields as a deactivation", () => {
    expect(classifySaUpdate(active, { isActive: false })).toBe(SA_UPDATE_KIND.DEACTIVATE);
    expect(classifySaUpdate(active, { isActive: false, name: "ops", description: "d" })).toBe(SA_UPDATE_KIND.DEACTIVATE);
  });

  it.each([
    ["a rename", { isActive: false, name: "other" }],
    ["a description change", { isActive: false, description: null }],
  ])("classifies a deactivation carrying %s as an edit", (_l, input) => {
    expect(classifySaUpdate(active, input)).toBe(SA_UPDATE_KIND.EDIT);
  });

  it("classifies a rename of an active SA as an edit (no cap applies)", () => {
    expect(classifySaUpdate(active, { name: "other" })).toBe(SA_UPDATE_KIND.EDIT);
  });

  it("classifies isActive: false on an already-inactive SA as an edit", () => {
    expect(classifySaUpdate(inactive, { isActive: false })).toBe(SA_UPDATE_KIND.EDIT);
  });

  it("classifies isActive: true on an active SA as an edit", () => {
    expect(classifySaUpdate(active, { isActive: true })).toBe(SA_UPDATE_KIND.EDIT);
  });
});

describe("deactivationSourceOf", () => {
  it.each([
    ["tenant", "TENANT"],
    ["team", "TEAM"],
  ] as const)("stamps the %s surface on active→inactive", (surface, source) => {
    expect(deactivationSourceOf(surface, { isActive: true, deactivatedVia: null }, { isActive: false })).toBe(source);
  });

  it.each([null, "TEAM"] as const)("moves an inactive SA at %s to TENANT on a tenant isActive: false", (from) => {
    expect(deactivationSourceOf("tenant", { isActive: false, deactivatedVia: from }, { isActive: false })).toBe("TENANT");
  });

  it.each(["TENANT", "CONTAINMENT"] as const)("leaves an inactive SA at %s alone on a tenant isActive: false", (from) => {
    expect(deactivationSourceOf("tenant", { isActive: false, deactivatedVia: from }, { isActive: false })).toBeUndefined();
  });

  it.each([null, "TEAM", "TENANT", "CONTAINMENT"] as const)(
    "never writes on a team isActive: false of an inactive SA at %s (no laundering)",
    (from) => {
      expect(deactivationSourceOf("team", { isActive: false, deactivatedVia: from }, { isActive: false })).toBeUndefined();
    },
  );

  it("writes nothing without isActive: false", () => {
    expect(deactivationSourceOf("tenant", { isActive: true, deactivatedVia: null }, { name: "x" })).toBeUndefined();
    expect(deactivationSourceOf("team", { isActive: false, deactivatedVia: "TEAM" }, { isActive: true })).toBeUndefined();
  });
});

describe("hasTenantFootprint", () => {
  it("is false with no TENANT token and no access request", () => {
    expect(hasTenantFootprint({ tokens: 0, accessRequests: 0, selfServiceAccessRequests: 0 })).toBe(false);
  });

  it.each([
    [{ tokens: 1, accessRequests: 0, selfServiceAccessRequests: 0 }],
    [{ tokens: 0, accessRequests: 1, selfServiceAccessRequests: 0 }],
    [{ tokens: 0, accessRequests: 0, selfServiceAccessRequests: 1 }],
  ])("is true with any counted row (%o)", (counts) => {
    expect(hasTenantFootprint(counts)).toBe(true);
  });
});

describe("clampTokenExpiry", () => {
  const now = Date.UTC(2026, 11, 20);

  it("passes the requested expiry through without a tenant maximum", () => {
    const requested = new Date(now + 100 * MS_PER_DAY);
    expect(clampTokenExpiry(requested, null, now)).toBe(requested);
  });

  it("clamps an expiry past the tenant maximum", () => {
    expect(clampTokenExpiry(new Date(now + 100 * MS_PER_DAY), 30, now)).toEqual(new Date(now + 30 * MS_PER_DAY));
  });

  it("keeps an expiry within the tenant maximum", () => {
    const requested = new Date(now + 10 * MS_PER_DAY);
    expect(clampTokenExpiry(requested, 30, now)).toBe(requested);
  });
});

describe("mintSaToken", () => {
  it("mints an sa_ token whose prefix is its first 7 characters and whose digest is not the plaintext", () => {
    const minted = mintSaToken();
    expect(minted.plaintext).toMatch(/^sa_[0-9a-f]{64}$/);
    expect(minted.prefix).toBe(minted.plaintext.slice(0, 7));
    expect(minted.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(minted.digest).not.toContain(minted.plaintext);
  });
});

describe("teamCapLockKey", () => {
  it("keys the team cap apart from the tenant key", () => {
    expect(teamCapLockKey("t-1")).toBe("team-sa-cap:t-1");
  });
});

describe("tenantRevokeServiceAccountToken", () => {
  const SCOPE = { kind: "tenant", tenantId: "t1" } as const;
  const txWith = (count: number) => {
    const updateMany = vi.fn().mockResolvedValue({ count });
    return { tx: { serviceAccountToken: { updateMany } } as never, updateMany };
  };

  it("revokes only an unrevoked token of the addressed SA, with reason MANUAL", async () => {
    const { tx, updateMany } = txWith(1);
    await tenantRevokeServiceAccountToken(tx, SCOPE, "sa1", "tok1");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "tok1", serviceAccountId: "sa1", serviceAccount: { id: "sa1", tenantId: "t1" }, revokedAt: null },
      data: { revokedAt: expect.any(Date), revokedReason: "MANUAL" },
    });
  });

  it("refuses SA_TOKEN_ALREADY_REVOKED when the CAS matched no row", async () => {
    const { tx } = txWith(0);
    const err = await tenantRevokeServiceAccountToken(tx, SCOPE, "sa1", "tok1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceAccountRefusal);
    expect((err as ServiceAccountRefusal).code).toBe("SA_TOKEN_ALREADY_REVOKED");
  });
});

describe("tenantDeleteServiceAccount", () => {
  const SCOPE = { kind: "tenant", tenantId: "t1" } as const;
  const txWith = (count: number) => {
    const deleteMany = vi.fn().mockResolvedValue({ count });
    return { tx: { serviceAccount: { deleteMany } } as never, deleteMany };
  };

  it("deletes only the addressed SA of the actor's tenant", async () => {
    const { tx, deleteMany } = txWith(1);
    await tenantDeleteServiceAccount(tx, SCOPE, "sa1");
    expect(deleteMany).toHaveBeenCalledWith({ where: { id: "sa1", tenantId: "t1" } });
  });

  it("refuses NOT_FOUND when the scoped delete removed no row", async () => {
    const { tx } = txWith(0);
    const err = await tenantDeleteServiceAccount(tx, SCOPE, "sa1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceAccountRefusal);
    expect((err as ServiceAccountRefusal).code).toBe("NOT_FOUND");
  });
});
