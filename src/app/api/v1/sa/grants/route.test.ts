import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest } from "@/__tests__/helpers/request-builder";

const {
  mockValidateV1Auth,
  mockEnforceAccessRestriction,
  mockLimiterCheck,
  mockWithTenantRls,
  mockFindMany,
  mockEnqueueAuditInTx,
} = vi.hoisted(() => ({
  mockValidateV1Auth: vi.fn(),
  mockEnforceAccessRestriction: vi.fn(),
  mockLimiterCheck: vi.fn(),
  mockWithTenantRls: vi.fn(),
  mockFindMany: vi.fn(),
  mockEnqueueAuditInTx: vi.fn(),
}));

vi.mock("@/lib/auth/session/v1-auth", () => ({ validateV1Auth: mockValidateV1Auth }));
vi.mock("@/lib/auth/policy/access-restriction", () => ({ enforceAccessRestriction: mockEnforceAccessRestriction }));
vi.mock("@/lib/security/rate-limiters", () => ({ saGrantFetchLimiter: { check: mockLimiterCheck } }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/tenant-rls", () => ({ withTenantRls: mockWithTenantRls }));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: vi.fn(),
  tenantAuditBase: (_r: unknown, userId: string, tenantId: string) => ({ scope: "TENANT", userId, tenantId }),
}));
vi.mock("@/lib/audit/audit-outbox", () => ({ enqueueAuditInTx: mockEnqueueAuditInTx }));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (fn: (...args: unknown[]) => unknown) => fn,
}));

import { GET } from "./route";
import { ACTOR_TYPE } from "@/lib/constants/audit/audit";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse, unauthorized } from "@/lib/http/api-response";
import { SA_GRANT_FIXTURE_MATRIX, SA_GRANT_SA_ID, saGrantRow } from "@/__tests__/helpers/sa-grant-fixtures";

const TENANT = "tenant-1";
const saAuth = {
  ok: true,
  data: { userId: null, tenantId: TENANT, rateLimitKey: SA_GRANT_SA_ID, actorType: "service_account", serviceAccountId: SA_GRANT_SA_ID, tokenId: "tok-1" },
};
const get = () => GET(createRequest("GET", "http://localhost/api/v1/sa/grants"));

describe("GET /api/v1/sa/grants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateV1Auth.mockResolvedValue(saAuth);
    mockEnforceAccessRestriction.mockResolvedValue(null);
    mockLimiterCheck.mockResolvedValue({ allowed: true });
    mockWithTenantRls.mockImplementation(async (_p: unknown, _t: unknown, fn: (tx: unknown) => unknown) =>
      fn({ serviceAccountEntryGrant: { findMany: mockFindMany } }),
    );
    mockFindMany.mockResolvedValue([saGrantRow()]);
  });

  const expectNoStore = (res: Response) => expect(res.headers.get("Cache-Control")).toBe("no-store");

  it("requires grants:read and returns 401 with no-store when unauthenticated, reading nothing", async () => {
    mockValidateV1Auth.mockResolvedValue({ ok: false, response: unauthorized() });
    const res = await get();
    expect(mockValidateV1Auth).toHaveBeenCalledWith(expect.anything(), "grants:read");
    expect(res.status).toBe(401);
    expectNoStore(res);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("returns 403 for an SA token without the scope, reading nothing", async () => {
    mockValidateV1Auth.mockResolvedValue({ ok: false, response: errorResponse(API_ERROR.API_KEY_SCOPE_INSUFFICIENT) });
    const res = await get();
    expect(res.status).toBe(403);
    expectNoStore(res);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("returns 403 for an api_ key actor, reading nothing", async () => {
    mockValidateV1Auth.mockResolvedValue({
      ok: true,
      data: { userId: "user-1", tenantId: TENANT, rateLimitKey: "ak-1", actorType: "api_key" },
    });
    const res = await get();
    expect(res.status).toBe(403);
    expectNoStore(res);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("denies by tenant network restriction before the limiter and the lookup", async () => {
    mockEnforceAccessRestriction.mockResolvedValue(errorResponse(API_ERROR.ACCESS_DENIED));
    const res = await get();
    expect(mockEnforceAccessRestriction).toHaveBeenCalledWith(expect.anything(), SYSTEM_ACTOR_ID, TENANT, ACTOR_TYPE.SERVICE_ACCOUNT);
    expect(res.status).toBe(403);
    expectNoStore(res);
    expect(mockLimiterCheck).not.toHaveBeenCalled();
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("limits per service account before the lookup (429), and fails closed with 503", async () => {
    mockLimiterCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
    let res = await get();
    expect(mockLimiterCheck).toHaveBeenCalledWith(`rl:sa_grant:${SA_GRANT_SA_ID}`);
    expect(res.status).toBe(429);
    expectNoStore(res);

    mockLimiterCheck.mockResolvedValue({ allowed: false, redisErrored: true });
    res = await get();
    expect(res.status).toBe(503);
    expectNoStore(res);
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  it("lists the calling account's grants with status and reason, no ciphertext, no audit row", async () => {
    mockFindMany.mockResolvedValue(SA_GRANT_FIXTURE_MATRIX.map((c) => c.row()));
    const res = await get();
    const text = await res.text();
    const body = JSON.parse(text);

    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { serviceAccountId: SA_GRANT_SA_ID, tenantId: TENANT } }),
    );
    expect(body.serviceAccountId).toBe(SA_GRANT_SA_ID);
    expect(body.grants.map((g: { status: string; reason: string | null }) => ({ status: g.status, reason: g.reason }))).toEqual(
      SA_GRANT_FIXTURE_MATRIX.map((c) => c.expected),
    );
    expect(text).not.toContain("encryptedBlob");
    expect(text).not.toContain("encryptedItemKey");
    expect(text).not.toContain("wrapped-ik");
    expect(mockEnqueueAuditInTx).not.toHaveBeenCalled();
  });

  it("answers a failed lookup with 503 and no-store, carrying no detail", async () => {
    mockFindMany.mockRejectedValue(new Error("connection reset"));
    const res = await get();
    expect(res.status).toBe(503);
    expectNoStore(res);
    expect(await res.text()).not.toContain("connection reset");
  });
});
