import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockHashToken, mockWithBypassRls, mockWarn } = vi.hoisted(() => ({
  mockPrisma: {
    serviceAccountToken: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    tenantMember: { findMany: vi.fn() },
    tenantMemberDeparture: { findMany: vi.fn() },
    teamMember: { findMany: vi.fn() },
  },
  mockHashToken: vi.fn(),
  mockWithBypassRls: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/logger")>()),
  getLogger: () => ({ warn: mockWarn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("@/lib/crypto/crypto-server", () => ({ hashToken: mockHashToken }));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withBypassRls: mockWithBypassRls,
}));

import {
  validateServiceAccountToken,
  parseSaTokenScopes,
  hasSaTokenScope,
  type SaTokenValidateRow,
} from "./service-account-token";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";

function makeRequest(bearerToken?: string): NextRequest {
  const headers: Record<string, string> = {};
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  return new NextRequest("http://localhost:3000/api/test", { headers });
}

describe("parseSaTokenScopes", () => {
  it("parses valid scopes from CSV", () => {
    expect(parseSaTokenScopes("passwords:read,tags:read")).toEqual([
      "passwords:read",
      "tags:read",
    ]);
  });

  it("drops unknown scopes", () => {
    expect(parseSaTokenScopes("passwords:read,unknown:scope,tags:read")).toEqual([
      "passwords:read",
      "tags:read",
    ]);
  });

  it("returns empty array for empty string", () => {
    expect(parseSaTokenScopes("")).toEqual([]);
  });

  it("trims whitespace", () => {
    expect(parseSaTokenScopes(" passwords:read , tags:read ")).toEqual([
      "passwords:read",
      "tags:read",
    ]);
  });

  it("dedups repeated scopes, storing each value once", () => {
    // Approval-time adjudicator (C5/CF16): rows written before the ingress
    // dedup landed can carry a pathological CSV of one scope repeated many
    // times, which would exceed service_account_tokens.scope's VarChar(1024)
    // once re-joined. This is what makes such a row approvable again.
    expect(
      parseSaTokenScopes(Array(200).fill("passwords:read").join(",")),
    ).toEqual(["passwords:read"]);
  });
});

describe("hasSaTokenScope", () => {
  it("returns true when scope is present", () => {
    expect(hasSaTokenScope(["passwords:read", "tags:read"], "tags:read")).toBe(true);
  });

  it("returns false when scope is absent", () => {
    expect(hasSaTokenScope(["passwords:read"], "tags:read")).toBe(false);
  });
});

describe("validateServiceAccountToken", () => {
  const TENANT_ID = "tenant-1";
  const SA_ID = "sa-1";
  const TOKEN_ID = "token-1";
  const CREATOR = "11111111-1111-4111-8111-111111111111";
  const CREATED_AT = new Date("2026-06-01T00:00:00Z");

  /** A usable tenant-issued token whose creator is an active ADMIN. */
  const tokenRow = (over: Partial<SaTokenValidateRow> = {}): SaTokenValidateRow => ({
    id: TOKEN_ID,
    serviceAccountId: SA_ID,
    tenantId: TENANT_ID,
    scope: "passwords:read",
    expiresAt: new Date(Date.now() + 86400000),
    revokedAt: null,
    lastUsedAt: null,
    createdById: CREATOR,
    createdAt: CREATED_AT,
    issuedVia: "TENANT",
    creatorUnrecorded: false,
    serviceAccount: { isActive: true, tenantId: TENANT_ID, teamId: null },
    ...over,
  }) satisfies SaTokenValidateRow;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHashToken.mockReturnValue("hashed_token");
    mockWithBypassRls.mockImplementation((p: unknown, fn: (tx: unknown) => unknown) => fn(p));
    mockPrisma.serviceAccountToken.update.mockResolvedValue({});
    mockPrisma.tenantMember.findMany.mockResolvedValue([{ userId: CREATOR, role: "ADMIN", deactivatedAt: null }]);
    mockPrisma.tenantMemberDeparture.findMany.mockResolvedValue([]);
    mockPrisma.teamMember.findMany.mockResolvedValue([]);
  });

  it("returns INVALID_TOKEN_TYPE when no Authorization header", async () => {
    const result = await validateServiceAccountToken(makeRequest());
    expect(result).toEqual({ ok: false, error: "INVALID_TOKEN_TYPE" });
  });

  it("returns INVALID_TOKEN_TYPE when token lacks sa_ prefix", async () => {
    const result = await validateServiceAccountToken(makeRequest("api_test123"));
    expect(result).toEqual({ ok: false, error: "INVALID_TOKEN_TYPE" });
  });

  it("returns SA_TOKEN_INVALID when token not found in DB", async () => {
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(null);

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result).toEqual({ ok: false, error: "SA_TOKEN_INVALID" });
  });

  it("returns SA_TOKEN_REVOKED when token is revoked", async () => {
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({
      scope: "passwords:read",
      expiresAt: new Date(Date.now() + 86400000),
      revokedAt: new Date(),
      lastUsedAt: null,
      serviceAccount: { isActive: true, tenantId: TENANT_ID, teamId: null },
    }));

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result).toEqual({ ok: false, error: "SA_TOKEN_REVOKED" });
  });

  it("returns SA_TOKEN_EXPIRED when token is expired", async () => {
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({
      scope: "passwords:read",
      expiresAt: new Date(Date.now() - 1000),
      revokedAt: null,
      lastUsedAt: null,
      serviceAccount: { isActive: true, tenantId: TENANT_ID, teamId: null },
    }));

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result).toEqual({ ok: false, error: "SA_TOKEN_EXPIRED" });
  });

  it("returns SA_INACTIVE when parent service account is inactive", async () => {
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({
      scope: "passwords:read",
      expiresAt: new Date(Date.now() + 86400000),
      revokedAt: null,
      lastUsedAt: null,
      serviceAccount: { isActive: false, tenantId: TENANT_ID, teamId: null },
    }));

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result).toEqual({ ok: false, error: "SA_INACTIVE" });
  });

  it("returns SA_TOKEN_INVALID when the SA's own tenantId differs from the token's tenantId", async () => {
    // Defensive tenant-boundary check: a corrupted/migration-broken row where the
    // token claims one tenant but its parent SA belongs to another must fail closed.
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({
      scope: "passwords:read",
      expiresAt: new Date(Date.now() + 86400000),
      revokedAt: null,
      lastUsedAt: null,
      serviceAccount: { isActive: true, tenantId: "tenant-OTHER", teamId: null },
    }));

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result).toEqual({ ok: false, error: "SA_TOKEN_INVALID" });
  });

  it("returns valid result for a token carrying scopes that are no longer issuable", async () => {
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({
      scope: "passwords:read,tags:read",
      expiresAt: new Date(Date.now() + 86400000),
      revokedAt: null,
      lastUsedAt: null,
      serviceAccount: { isActive: true, tenantId: TENANT_ID, teamId: null },
    }));
    mockPrisma.serviceAccountToken.update.mockResolvedValue({});

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result).toEqual({
      ok: true,
      data: {
        tokenId: TOKEN_ID,
        serviceAccountId: SA_ID,
        tenantId: TENANT_ID,
        scopes: ["passwords:read", "tags:read"],
      },
    });
  });

  it("throttles lastUsedAt update when recently used", async () => {
    mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({
      scope: "passwords:read",
      expiresAt: new Date(Date.now() + 86400000),
      revokedAt: null,
      lastUsedAt: new Date(), // just now
      serviceAccount: { isActive: true, tenantId: TENANT_ID, teamId: null },
    }));

    const result = await validateServiceAccountToken(makeRequest("sa_test123"));
    expect(result.ok).toBe(true);
    expect(mockPrisma.serviceAccountToken.update).not.toHaveBeenCalled();
  });

  describe("creator authority (C4)", () => {
    it("reads the creator under the validator's bypass grant, which names the tables read", async () => {
      mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow());
      await validateServiceAccountToken(makeRequest("sa_test123"));
      expect(mockWithBypassRls.mock.calls[0][2]).toBe(BYPASS_GRANT.SERVICE_ACCOUNT_TOKEN_VALIDATE);
      expect(mockPrisma.tenantMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { tenantId: TENANT_ID, userId: { in: [CREATOR] } } }),
      );
    });

    it("refuses a token whose creator lost SERVICE_ACCOUNT_MANAGE as revoked, without lastUsedAt or audit", async () => {
      mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow());
      mockPrisma.tenantMember.findMany.mockResolvedValue([{ userId: CREATOR, role: "MEMBER", deactivatedAt: null }]);

      const result = await validateServiceAccountToken(makeRequest("sa_test123"));

      expect(result).toEqual({ ok: false, error: "SA_TOKEN_REVOKED" });
      expect(mockPrisma.serviceAccountToken.update).not.toHaveBeenCalled();
      expect(mockWarn).toHaveBeenCalledWith({ tokenId: TOKEN_ID, reason: "tenant_authority" }, "sa_token.creator_unauthorized");
    });

    it("logs only the token id and reason (no prefix, hash or creator)", async () => {
      mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({ createdById: null }));
      await validateServiceAccountToken(makeRequest("sa_test123"));
      expect(mockWarn).toHaveBeenCalledTimes(1);
      expect(Object.keys(mockWarn.mock.calls[0][0]).sort()).toEqual(["reason", "tokenId"]);
      expect(mockWarn.mock.calls[0][0].reason).toBe("creator_unknown");
    });

    it("accepts a legacy NULL-creator token", async () => {
      mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({ createdById: null, creatorUnrecorded: true }));
      const result = await validateServiceAccountToken(makeRequest("sa_test123"));
      expect(result.ok).toBe(true);
      expect(mockPrisma.serviceAccountToken.update).toHaveBeenCalled();
    });

    it("accepts a TEAM token whose creator administers the SA's team", async () => {
      mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(
        tokenRow({ issuedVia: "TEAM", serviceAccount: { isActive: true, tenantId: TENANT_ID, teamId: "team-1" } }),
      );
      mockPrisma.tenantMember.findMany.mockResolvedValue([{ userId: CREATOR, role: "MEMBER", deactivatedAt: null }]);
      mockPrisma.teamMember.findMany.mockResolvedValue([
        { teamId: "team-1", userId: CREATOR, role: "ADMIN", admittedAt: null, createdAt: new Date("2026-01-01T00:00:00Z") },
      ]);
      expect((await validateServiceAccountToken(makeRequest("sa_test123"))).ok).toBe(true);
    });

    it("does not read the creator for a token already refused by its own state", async () => {
      mockPrisma.serviceAccountToken.findUnique.mockResolvedValue(tokenRow({ revokedAt: new Date() }));
      await validateServiceAccountToken(makeRequest("sa_test123"));
      expect(mockPrisma.tenantMember.findMany).not.toHaveBeenCalled();
      expect(mockWarn).not.toHaveBeenCalled();
    });
  });
});
