import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockValidateV1Auth,
  mockEnforceAccessRestriction,
  mockLimiterCheck,
  mockWithTenantRls,
  mockFindUnique,
  mockEnqueueAuditInTx,
} = vi.hoisted(() => ({
  mockValidateV1Auth: vi.fn(),
  mockEnforceAccessRestriction: vi.fn(),
  mockLimiterCheck: vi.fn(),
  mockWithTenantRls: vi.fn(),
  mockFindUnique: vi.fn(),
  mockEnqueueAuditInTx: vi.fn(),
}));

vi.mock("@/lib/auth/session/v1-auth", () => ({ validateV1Auth: mockValidateV1Auth }));
vi.mock("@/lib/auth/policy/access-restriction", () => ({ enforceAccessRestriction: mockEnforceAccessRestriction }));
vi.mock("@/lib/security/rate-limiters", () => ({ saGrantFetchLimiter: { check: mockLimiterCheck } }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/tenant-rls", () => ({ withTenantRls: mockWithTenantRls }));
vi.mock("@/lib/audit/audit", () => ({
  buildOutboxPayload: (p: unknown) => p,
  extractRequestMeta: () => ({ ip: "10.0.0.1", userAgent: "test", acceptLanguage: null }),
  logAuditAsync: vi.fn(),
  tenantAuditBase: (_r: unknown, userId: string, tenantId: string) => ({ scope: "TENANT", userId, tenantId }),
}));
vi.mock("@/lib/audit/audit-outbox", () => ({ enqueueAuditInTx: mockEnqueueAuditInTx }));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (fn: (...args: unknown[]) => unknown) => fn,
}));
vi.mock("@/lib/logger", () => {
  const noop = vi.fn();
  const child = { info: noop, warn: noop, error: noop };
  return { default: child, getLogger: () => child, requestContext: { run: (_s: unknown, fn: () => unknown) => fn(), getStore: () => undefined } };
});

import { GET } from "./route";
import { ACTOR_TYPE } from "@/lib/constants/audit/audit";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse, unauthorized } from "@/lib/http/api-response";
import { SA_GRANT_FIXTURE_MATRIX, saGrantRow } from "@/__tests__/helpers/sa-grant-fixtures";

const TENANT = "tenant-1";
const SA = "aaaaaaaa-0000-4000-8000-000000000001";
const ENTRY = "eeeeeeee-0000-4000-8000-000000000001";
const URL_ = `http://localhost/api/v1/sa/grants/${ENTRY}`;

const saAuth = { ok: true, data: { userId: null, tenantId: TENANT, rateLimitKey: SA, actorType: "service_account", serviceAccountId: SA, tokenId: "tok-1" } };
const get = (entryId = ENTRY) => GET(createRequest("GET", URL_), createParams({ entryId }));

describe("GET /api/v1/sa/grants/[entryId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateV1Auth.mockResolvedValue(saAuth);
    mockEnforceAccessRestriction.mockResolvedValue(null);
    mockLimiterCheck.mockResolvedValue({ allowed: true });
    mockEnqueueAuditInTx.mockResolvedValue(undefined);
    const tx = { serviceAccountEntryGrant: { findUnique: mockFindUnique } };
    mockWithTenantRls.mockImplementation(async (_p: unknown, _t: unknown, fn: (tx: unknown) => unknown) => fn(tx));
    mockFindUnique.mockResolvedValue(saGrantRow());
  });

  const expectNoStore = (res: Response) => expect(res.headers.get("Cache-Control")).toBe("no-store");
  const expectNothingTouched = () => {
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockEnqueueAuditInTx).not.toHaveBeenCalled();
  };

  describe("auth matrix", () => {
    it("requires the grants:read scope from validateV1Auth", async () => {
      await get();
      expect(mockValidateV1Auth).toHaveBeenCalledWith(expect.anything(), "grants:read");
    });

    it("returns 401 with no/invalid bearer, no-store, nothing touched", async () => {
      mockValidateV1Auth.mockResolvedValue({ ok: false, response: unauthorized() });
      const res = await get();
      expect(res.status).toBe(401);
      expectNoStore(res);
      expectNothingTouched();
      expect(mockLimiterCheck).not.toHaveBeenCalled();
    });

    it("returns 403 for an SA token without the scope, no-store, nothing touched", async () => {
      mockValidateV1Auth.mockResolvedValue({ ok: false, response: errorResponse(API_ERROR.API_KEY_SCOPE_INSUFFICIENT) });
      const res = await get();
      expect(res.status).toBe(403);
      expectNoStore(res);
      expectNothingTouched();
    });

    it("returns 403 for an api_ key actor even when validateV1Auth lets it through, nothing touched", async () => {
      mockValidateV1Auth.mockResolvedValue({
        ok: true,
        data: { userId: "user-1", tenantId: TENANT, rateLimitKey: "ak-1", actorType: "api_key" },
      });
      const res = await get();
      expect(res.status).toBe(403);
      expectNoStore(res);
      expect(mockEnforceAccessRestriction).not.toHaveBeenCalled();
      expectNothingTouched();
    });

    it("allows the SA token with the scope (200)", async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expectNoStore(res);
    });
  });

  describe("order: auth, access restriction, limiter, lookup", () => {
    it("enforces the tenant network restriction as a service-account actor", async () => {
      await get();
      expect(mockEnforceAccessRestriction).toHaveBeenCalledWith(
        expect.anything(),
        SYSTEM_ACTOR_ID,
        TENANT,
        ACTOR_TYPE.SERVICE_ACCOUNT,
      );
    });

    it("a restriction denial stops before the limiter and the lookup, no-store", async () => {
      mockEnforceAccessRestriction.mockResolvedValue(errorResponse(API_ERROR.ACCESS_DENIED));
      const res = await get();
      expect(res.status).toBe(403);
      expectNoStore(res);
      expect(mockLimiterCheck).not.toHaveBeenCalled();
      expectNothingTouched();
    });

    it("keys the limiter by the service account, not the token, and refuses before the lookup", async () => {
      mockLimiterCheck.mockResolvedValue({ allowed: false, retryAfterMs: 5000 });
      const res = await get();
      expect(mockLimiterCheck).toHaveBeenCalledWith(`rl:sa_grant:${SA}`);
      expect(res.status).toBe(429);
      expectNoStore(res);
      expectNothingTouched();
    });

    it("answers 503 when the limiter fails closed, before the lookup", async () => {
      mockLimiterCheck.mockResolvedValue({ allowed: false, redisErrored: true });
      const res = await get();
      expect(res.status).toBe(503);
      expectNoStore(res);
      expectNothingTouched();
    });

    it("answers 404 for a non-uuid entry id without a lookup", async () => {
      const res = await get("nope");
      expect(res.status).toBe(404);
      expectNoStore(res);
      expectNothingTouched();
    });
  });

  describe("live grant", () => {
    it("serves the ciphertext and the wrapped ItemKey, scoped to the token's service account, and audits ACCESS in the same tx", async () => {
      const res = await get();
      const body = await res.json();

      expect(res.status).toBe(200);
      expectNoStore(res);
      expect(mockFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { serviceAccountId_entryId: { serviceAccountId: SA, entryId: ENTRY } },
        }),
      );
      expect(body.entry).toMatchObject({ id: ENTRY, encryptedBlob: "blob-ct", aadVersion: 1, itemKeyVersion: 1 });
      expect(body.grant).toMatchObject({ serviceAccountId: SA, encryptedItemKey: "wrapped-ik", wrapVersion: 1 });
      expect(Object.keys(body.entry)).not.toContain("deletedAt");

      expect(mockEnqueueAuditInTx).toHaveBeenCalledTimes(1);
      const [txArg, tenantArg, payload] = mockEnqueueAuditInTx.mock.calls[0];
      expect(txArg).toEqual({ serviceAccountEntryGrant: { findUnique: mockFindUnique } });
      expect(tenantArg).toBe(TENANT);
      expect(payload).toMatchObject({
        action: "SA_ENTRY_GRANT_ACCESS",
        actorType: ACTOR_TYPE.SERVICE_ACCOUNT,
        serviceAccountId: SA,
        teamId: "tttttttt-0000-4000-8000-000000000001",
        targetId: ENTRY,
        metadata: { entryId: ENTRY },
      });
    });

    it("returns 503 with no body secrets when the ACCESS audit enqueue fails", async () => {
      mockEnqueueAuditInTx.mockRejectedValue(new Error("outbox down"));
      const res = await get();
      const text = await res.text();
      expect(res.status).toBe(503);
      expectNoStore(res);
      expect(text).not.toContain("blob-ct");
      expect(text).not.toContain("wrapped-ik");
      expect(text).not.toContain("encryptedBlob");
      expect(text).not.toContain("encryptedItemKey");
    });
  });

  describe("grant that is not live", () => {
    it.each(SA_GRANT_FIXTURE_MATRIX.filter((c) => c.expected.status !== "live"))(
      "409 SA_GRANT_NOT_LIVE with status/reason and no ciphertext: $name",
      async ({ row, expected }) => {
        mockFindUnique.mockResolvedValue(row());
        const res = await get();
        const text = await res.text();

        expect(res.status).toBe(409);
        expectNoStore(res);
        expect(JSON.parse(text)).toEqual({
          error: "SA_GRANT_NOT_LIVE",
          details: { status: expected.status, reason: expected.reason },
        });
        expect(text).not.toContain("blob-ct");
        expect(text).not.toContain("wrapped-ik");
        expect(text).not.toContain("encryptedBlob");
        expect(text).not.toContain("encryptedItemKey");
        expect(mockEnqueueAuditInTx).toHaveBeenCalledTimes(1);
        expect(mockEnqueueAuditInTx.mock.calls[0][2]).toMatchObject({
          action: "SA_ENTRY_GRANT_ACCESS_REFUSED",
          serviceAccountId: SA,
          metadata: { entryId: ENTRY },
        });
      },
    );

    it("returns 503 with no status detail and no ciphertext when the REFUSED audit enqueue fails", async () => {
      mockFindUnique.mockResolvedValue(saGrantRow({ grant: { invalidatedAt: new Date(), invalidatedReason: "ITEM_KEY_CHANGED" } }));
      mockEnqueueAuditInTx.mockRejectedValue(new Error("outbox down"));
      const res = await get();
      const text = await res.text();
      expect(res.status).toBe(503);
      expectNoStore(res);
      expect(text).not.toContain("item_key_changed");
      expect(text).not.toContain("invalidated");
      expect(text).not.toContain("wrapped-ik");
    });
  });

  describe("no grant", () => {
    it("returns 404 and writes no audit row (another SA's, another tenant's or absent grant)", async () => {
      mockFindUnique.mockResolvedValue(null);
      const res = await get();
      expect(res.status).toBe(404);
      expectNoStore(res);
      expect(mockEnqueueAuditInTx).not.toHaveBeenCalled();
    });
  });
});
