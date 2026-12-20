import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../../../../../../../__tests__/helpers/mock-auth";
import {
  createRequest,
  parseResponse,
  createParams,
} from "../../../../../../../__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockLogAudit,
  mockServiceAccountFindUnique,
  mockServiceAccountTokenFindUnique,
  mockServiceAccountTokenUpdateMany,
  mockRequireRecentSession,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTenantPermission: vi.fn(),
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLogAudit: vi.fn(),
  mockServiceAccountFindUnique: vi.fn(),
  mockServiceAccountTokenFindUnique: vi.fn(),
  mockServiceAccountTokenUpdateMany: vi.fn(),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/auth/access/tenant-auth", () => {
  class TenantAuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "TenantAuthError";
      this.status = status;
    }
  }
  return {
    requireTenantPermission: mockRequireTenantPermission,
    TenantAuthError,
  };
});
vi.mock("@/lib/prisma", () => ({
  prisma: {
    serviceAccount: {
      findFirst: mockServiceAccountFindUnique,
    },
    serviceAccountToken: {
      findFirst: mockServiceAccountTokenFindUnique,
      updateMany: mockServiceAccountTokenUpdateMany,
    },
  },
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withTenantRls: mockWithTenantRls,
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAudit,
  extractRequestMeta: () => ({ ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  tenantAuditBase: vi.fn((_, userId, tenantId) => ({ scope: "TENANT", userId, tenantId })),
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));

import { DELETE } from "@/app/api/tenant/service-accounts/[id]/tokens/[tokenId]/route";

const ACTOR = { tenantId: "tenant-1", role: "ADMIN" };
const SA_ID = "5a000000-0000-4000-8000-000000000001";
const TOKEN_ID = "70000000-0000-4000-8000-000000000001";

const makeToken = (overrides: Record<string, unknown> = {}) => ({
  id: TOKEN_ID,
  serviceAccountId: SA_ID,
  tenantId: "tenant-1",
  revokedAt: null,
  ...overrides,
});

describe("DELETE /api/tenant/service-accounts/[id]/tokens/[tokenId]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("revokes a token successfully", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindUnique.mockResolvedValue(makeToken());
    mockServiceAccountTokenUpdateMany.mockResolvedValue({ count: 1 });

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    // The token is addressed on the SA in this tenant only (saTokenWhere), the
    // revocation is a CAS on an unrevoked token, and it records its reason.
    expect(mockServiceAccountTokenFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TOKEN_ID, serviceAccountId: SA_ID, serviceAccount: { id: SA_ID, tenantId: "tenant-1" } },
      }),
    );
    expect(mockServiceAccountTokenUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TOKEN_ID, serviceAccountId: SA_ID, serviceAccount: { id: SA_ID, tenantId: "tenant-1" }, revokedAt: null },
        data: expect.objectContaining({ revokedReason: "MANUAL" }),
      }),
    );
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SERVICE_ACCOUNT_TOKEN_REVOKE",
        tenantId: "tenant-1",
        targetId: TOKEN_ID,
      }),
    );
  });

  it("returns 404 when token not found", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindUnique.mockResolvedValue(null);

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 404 when service account not found", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(null);
    mockServiceAccountTokenFindUnique.mockResolvedValue(makeToken());

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 409 when token is already revoked", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindUnique.mockResolvedValue(
      makeToken({ revokedAt: new Date("2025-01-01") }),
    );

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_ALREADY_REVOKED");
    expect(mockServiceAccountTokenUpdateMany).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("refuses 409 without an audit row when another revoker ended the token after the pre-read", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindUnique.mockResolvedValue(makeToken());
    mockServiceAccountTokenUpdateMany.mockResolvedValue({ count: 0 });

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_ALREADY_REVOKED");
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 when session step-up is required", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindUnique.mockResolvedValue(makeToken());
    mockRequireRecentSession.mockResolvedValueOnce(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID, tokenId: TOKEN_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockServiceAccountTokenUpdateMany).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/tenant/service-accounts/[id]/tokens/[tokenId]: a non-uuid id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
  });

  it.each([
    ["id", { id: "not-a-uuid", tokenId: TOKEN_ID }],
    ["tokenId", { id: SA_ID, tokenId: "not-a-uuid" }],
  ])("a non-uuid %s answers 404 with no read, step-up or write", async (_param, ids) => {
    const res = await DELETE(
      createRequest("DELETE", `http://localhost/api/tenant/service-accounts/${ids.id}/tokens/${ids.tokenId}`),
      createParams(ids),
    );
    expect(res.status).toBe(404);
    expect(mockServiceAccountFindUnique).not.toHaveBeenCalled();
    expect(mockServiceAccountTokenFindUnique).not.toHaveBeenCalled();
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockServiceAccountTokenUpdateMany).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});
