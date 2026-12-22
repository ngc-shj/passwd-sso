import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../../../../__tests__/helpers/mock-auth";
import { createRequest, parseResponse } from "../../../../__tests__/helpers/request-builder";
import { assertRedisFailClosed, snapshotFactory } from "@/__tests__/helpers/fail-closed";

const {
  mockAuth,
  mockAuthOrToken,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockWithBypassRls,
  mockLogAudit,
  mockRateLimiterCheck,
  mockCreateRateLimiter,
  mockAccessRequestFindMany,
  mockAccessRequestCreate,
  mockServiceAccountFindUnique,
  mockDispatchTenantWebhook,
  mockEnforceAccessRestriction,
} = vi.hoisted(() => {
  const mockRateLimiterCheck = vi.fn().mockResolvedValue({ allowed: true });
  return {
  mockAuth: vi.fn(),
  mockAuthOrToken: vi.fn(),
  mockRequireTenantPermission: vi.fn(),
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockWithBypassRls: vi.fn(async (prisma: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLogAudit: vi.fn(),
  mockRateLimiterCheck,
  // Recording factory — assertRedisFailClosed's factory-attribution step
  // reads mockCreateRateLimiter.mock.{calls,results}.
  mockCreateRateLimiter: vi.fn((_opts: unknown) => ({ check: mockRateLimiterCheck, clear: vi.fn() })),
  mockAccessRequestFindMany: vi.fn(),
  mockAccessRequestCreate: vi.fn(),
  mockServiceAccountFindUnique: vi.fn(),
  mockDispatchTenantWebhook: vi.fn(),
  mockEnforceAccessRestriction: vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(null),
  };
});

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
    accessRequest: {
      findMany: mockAccessRequestFindMany,
      create: mockAccessRequestCreate,
    },
    serviceAccount: {
      findUnique: mockServiceAccountFindUnique,
    },
  },
}));
vi.mock("@/lib/auth/session/auth-or-token", () => ({
  authOrToken: mockAuthOrToken,
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withTenantRls: mockWithTenantRls,
  withBypassRls: mockWithBypassRls,
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAudit,
  resolveActorType: () => "HUMAN",
  personalAuditBase: (_req: unknown, userId: string) => ({ scope: "PERSONAL", userId, ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  teamAuditBase: (_req: unknown, userId: string, teamId: string) => ({ scope: "TEAM", userId, teamId, ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  tenantAuditBase: (_req: unknown, userId: string, tenantId: string) => ({ scope: "TENANT", userId, tenantId, ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: mockCreateRateLimiter,
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));
vi.mock("@/lib/webhook-dispatcher", () => ({
  dispatchTenantWebhook: mockDispatchTenantWebhook,
}));
vi.mock("@/lib/auth/policy/access-restriction", () => ({
  enforceAccessRestriction: mockEnforceAccessRestriction,
}));

import { GET, POST } from "@/app/api/tenant/access-requests/route";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import { MS_PER_HOUR } from "@/lib/constants/time";
import { SA_TOKEN_ISSUABLE_SCOPES } from "@/lib/constants/auth/service-account";

// Module-scope snapshot (route.ts:23 `const accessRequestCreateLimiter =
// createRateLimiter(...)` runs at import time, above). See fail-closed.ts
// module doc.
const accessRequestCreateLimiterFactorySnapshot = snapshotFactory(mockCreateRateLimiter);
const accessRequestCreateLimiter = mockCreateRateLimiter.mock.results[0]!.value as {
  check: typeof mockRateLimiterCheck;
};

const ACTOR = { tenantId: "tenant-1", role: "ADMIN" };
const SA_ID = "00000000-0000-4000-a000-000000000001";

const makeAccessRequest = (overrides: Record<string, unknown> = {}) => ({
  id: "req-1",
  serviceAccountId: SA_ID,
  requestedScope: "vault:status",
  justification: "Incident response",
  status: "PENDING",
  approvedById: null,
  approvedAt: null,
  grantedTokenId: null,
  grantedTokenTtlSec: null,
  expiresAt: new Date(Date.now() + MS_PER_HOUR),
  createdAt: new Date(),
  serviceAccount: { id: SA_ID, name: "ci-bot", description: null, isActive: true },
  approvedBy: null,
  ...overrides,
});

describe("GET /api/tenant/access-requests", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists access requests for tenant", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockAccessRequestFindMany.mockResolvedValue([makeAccessRequest()]);

    const req = createRequest("GET", "http://localhost/api/tenant/access-requests");
    const res = await GET(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(Array.isArray(json)).toBe(true);
    expect(json).toHaveLength(1);
    expect(json[0].id).toBe("req-1");
  });

  it("filters by validated status enum", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockAccessRequestFindMany.mockResolvedValue([makeAccessRequest({ status: "APPROVED" })]);

    const req = createRequest("GET", "http://localhost/api/tenant/access-requests", {
      searchParams: { status: "APPROVED" },
    });
    const res = await GET(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(mockAccessRequestFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "APPROVED" }),
      }),
    );
    expect(json[0].status).toBe("APPROVED");
  });

  it("ignores invalid status (does not crash)", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockAccessRequestFindMany.mockResolvedValue([makeAccessRequest()]);

    const req = createRequest("GET", "http://localhost/api/tenant/access-requests", {
      searchParams: { status: "INVALID_STATUS" },
    });
    const res = await GET(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(200);
    // Invalid status should be silently ignored — where clause should not include status
    expect(mockAccessRequestFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ status: "INVALID_STATUS" }),
      }),
    );
  });

  it("passes a well-formed serviceAccountId through to the query", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockAccessRequestFindMany.mockResolvedValue([]);

    const res = await GET(
      createRequest("GET", "http://localhost/api/tenant/access-requests", {
        searchParams: { serviceAccountId: SA_ID },
      }),
    );
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json).toEqual([]);
    expect(mockAccessRequestFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ serviceAccountId: SA_ID }),
      }),
    );
  });

  it("returns an empty list without querying when serviceAccountId is not a uuid", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);

    const res = await GET(
      createRequest("GET", "http://localhost/api/tenant/access-requests", {
        searchParams: { serviceAccountId: "not-a-uuid" },
      }),
    );
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json).toEqual([]);
    expect(mockAccessRequestFindMany).not.toHaveBeenCalled();
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest("GET", "http://localhost/api/tenant/access-requests");
    const res = await GET(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });
});

describe("POST /api/tenant/access-requests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // assertRedisFailClosed's arrange step uses mockResolvedValue (persistent,
    // not Once) — restore the default allow so it doesn't leak into later tests.
    mockRateLimiterCheck.mockResolvedValue({ allowed: true });
  });

  it("creates access request with validated scope array", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });
    const created = {
      id: "req-new",
      serviceAccountId: SA_ID,
      requestedScope: "vault:status",
      justification: "Incident response",
      status: "PENDING",
      expiresAt: new Date(Date.now() + MS_PER_HOUR),
      createdAt: new Date(),
    };
    mockAccessRequestCreate.mockResolvedValue(created);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
        justification: "Incident response",
      },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(json.id).toBe("req-new");
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ACCESS_REQUEST_CREATE",
        tenantId: "tenant-1",
      }),
    );
  });

  it("rejects invalid scope values not in SA_TOKEN_ISSUABLE_SCOPES", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:unlock"],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(400);
  });

  describe("issuable scopes", () => {
    const UNBACKED = [
      "passwords:read",
      "passwords:write",
      "passwords:list",
      "tags:read",
      "folders:read",
      "folders:write",
      "team:passwords:read",
      "team:passwords:write",
    ];

    const arrangeAdmin = () => {
      mockAuth.mockResolvedValue(DEFAULT_SESSION);
      mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
      mockRequireTenantPermission.mockResolvedValue(ACTOR);
      mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1", isActive: true });
      mockAccessRequestCreate.mockResolvedValue({
        id: "req-new",
        serviceAccountId: SA_ID,
        requestedScope: "grants:read",
        status: "PENDING",
        expiresAt: new Date(Date.now() + MS_PER_HOUR),
        createdAt: new Date(),
      });
    };

    it.each(UNBACKED)("admin path: refuses %s with 400 and creates nothing", async (scope) => {
      arrangeAdmin();
      const res = await POST(
        createRequest("POST", "http://localhost/api/tenant/access-requests", {
          body: { serviceAccountId: SA_ID, requestedScope: [scope] },
        }),
      );
      expect(res.status).toBe(400);
      expect(mockAccessRequestCreate).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it.each(UNBACKED)("SA path: refuses %s with 400 and creates nothing", async (scope) => {
      mockAuthOrToken.mockResolvedValue({
        type: "service_account",
        serviceAccountId: SA_ID,
        tenantId: "tenant-1",
        tokenId: "tok-unbacked",
        scopes: ["access-request:create"],
      });
      const res = await POST(
        createRequest("POST", "http://localhost/api/tenant/access-requests", {
          headers: { Authorization: "Bearer sa_sometoken" },
          body: { requestedScope: [scope] },
        }),
      );
      expect(res.status).toBe(400);
      expect(mockAccessRequestCreate).not.toHaveBeenCalled();
    });

    it.each(["vault:status", "access-request:create", "grants:read"])(
      "admin path: accepts %s with 201",
      async (scope) => {
        arrangeAdmin();
        const res = await POST(
          createRequest("POST", "http://localhost/api/tenant/access-requests", {
            body: { serviceAccountId: SA_ID, requestedScope: [scope] },
          }),
        );
        expect(res.status).toBe(201);
        expect(mockAccessRequestCreate).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ requestedScope: scope }),
          }),
        );
      },
    );
  });

  it("admin path: dedups requestedScope — N distinct plus one duplicate stored once", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });
    mockAccessRequestCreate.mockResolvedValue({
      id: "req-dedup",
      serviceAccountId: SA_ID,
      requestedScope: SA_TOKEN_ISSUABLE_SCOPES.join(","),
      status: "PENDING",
      expiresAt: new Date(Date.now() + MS_PER_HOUR),
      createdAt: new Date(),
    });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: [...SA_TOKEN_ISSUABLE_SCOPES, SA_TOKEN_ISSUABLE_SCOPES[0]],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(201);
    expect(mockAccessRequestCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ requestedScope: SA_TOKEN_ISSUABLE_SCOPES.join(",") }),
      }),
    );
  });

  it("admin path: accepts the full SA_TOKEN_ISSUABLE_SCOPES set", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });
    mockAccessRequestCreate.mockResolvedValue({
      id: "req-full",
      serviceAccountId: SA_ID,
      requestedScope: SA_TOKEN_ISSUABLE_SCOPES.join(","),
      status: "PENDING",
      expiresAt: new Date(Date.now() + MS_PER_HOUR),
      createdAt: new Date(),
    });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: [...SA_TOKEN_ISSUABLE_SCOPES],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(201);
  });

  it("returns 404 for non-existent service account", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(null);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(404);
    expect(json.error).toBe("SA_NOT_FOUND");
  });

  it("returns 409 SA_INACTIVE for inactive service account", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: false,
    });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_INACTIVE");
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);
    mockAuthOrToken.mockResolvedValue(null);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  // Admin path is session-only (C3): any Bearer prefix other than "sa_" falls
  // through to `auth()` and gets 401 when no session cookie is present. The
  // specific bearer type (api_/ext_/mcp_) is irrelevant — the gate is "is this
  // a session?" not "what token type?". `mockAuthOrToken` is NOT exercised on
  // these paths; the SA-bearer detection runs only when the Authorization
  // header starts with "Bearer sa_".
  it.each([
    { label: "api_key", prefix: "api_somekey" },
    { label: "extension_token", prefix: "ext_sometoken" },
    { label: "mcp_token", prefix: "mcp_sometoken" },
  ])("returns 401 for non-SA bearer ($label) on admin path", async ({ prefix }) => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: `Bearer ${prefix}` },
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 for insufficient permission", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(403);
  });

  it("creates access request via SA token with access-request:create scope", async () => {
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-1",
      scopes: ["access-request:create"],
    });
    mockServiceAccountFindUnique.mockResolvedValue({
      isActive: true,
      createdById: DEFAULT_SESSION.user.id,
      tenantId: "tenant-1",
    });
    const created = {
      id: "req-sa-1",
      serviceAccountId: SA_ID,
      requestedScope: "vault:status",
      justification: "Automated request",
      status: "PENDING",
      expiresAt: new Date(Date.now() + MS_PER_HOUR),
      createdAt: new Date(),
    };
    mockAccessRequestCreate.mockResolvedValue(created);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: {
        serviceAccountId: SA_ID,
        requestedScope: ["vault:status"],
        justification: "Automated request",
      },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(json.id).toBe("req-sa-1");
  });

  it("SA self-service: dedups requestedScope — N distinct plus one duplicate stored once", async () => {
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-dedup",
      scopes: ["access-request:create"],
    });
    mockServiceAccountFindUnique.mockResolvedValue({
      isActive: true,
      createdById: DEFAULT_SESSION.user.id,
      tenantId: "tenant-1",
    });
    mockAccessRequestCreate.mockResolvedValue({
      id: "req-sa-dedup",
      serviceAccountId: SA_ID,
      requestedScope: SA_TOKEN_ISSUABLE_SCOPES.join(","),
      status: "PENDING",
      expiresAt: new Date(Date.now() + MS_PER_HOUR),
      createdAt: new Date(),
    });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: { requestedScope: [...SA_TOKEN_ISSUABLE_SCOPES, SA_TOKEN_ISSUABLE_SCOPES[0]] },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(201);
    expect(mockAccessRequestCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ requestedScope: SA_TOKEN_ISSUABLE_SCOPES.join(",") }),
      }),
    );
  });

  it("SA self-service: rejects invalid scope values not in SA_TOKEN_ISSUABLE_SCOPES", async () => {
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-badscope",
      scopes: ["access-request:create"],
    });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: { requestedScope: ["vault:unlock"] },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(400);
    expect(mockAccessRequestCreate).not.toHaveBeenCalled();
  });

  it("returns SA_NOT_FOUND when the SA's tenantId differs from the token's tenantId", async () => {
    // Defensive tenant-boundary check, symmetric with the admin path: a corrupted
    // row where the SA belongs to another tenant must fail closed.
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-1",
      scopes: ["access-request:create"],
    });
    mockServiceAccountFindUnique.mockResolvedValue({
      isActive: true,
      createdById: DEFAULT_SESSION.user.id,
      tenantId: "tenant-OTHER",
    });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: { requestedScope: ["vault:status"] },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(404);
    expect(json.error).toBe("SA_NOT_FOUND");
    expect(mockAccessRequestCreate).not.toHaveBeenCalled();
  });

  it("returns 403 when SA token request is from outside tenant IP range", async () => {
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-denied",
      scopes: ["access-request:create"],
    });
    mockServiceAccountFindUnique.mockResolvedValue({
      isActive: true,
      createdById: DEFAULT_SESSION.user.id,
      tenantId: "tenant-1",
    });
    const denied = new Response(
      JSON.stringify({ error: "ACCESS_DENIED" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
    mockEnforceAccessRestriction.mockResolvedValueOnce(denied);

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: { requestedScope: ["vault:status"] },
    });
    const res = await POST(req);

    expect(res.status).toBe(403);
    // Must not create the request when IP is denied
    expect(mockAccessRequestCreate).not.toHaveBeenCalled();
  });

  it("returns 403 when SA token lacks access-request:create scope", async () => {
    mockAuthOrToken.mockResolvedValue({ type: "scope_insufficient" });

    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: {
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(403);
  });

  it("fails closed (503, no mutation) when Redis is unavailable — SA-bearer branch", async () => {
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-1",
      scopes: ["access-request:create"],
    });
    mockServiceAccountFindUnique.mockResolvedValue({
      isActive: true,
      createdById: DEFAULT_SESSION.user.id,
      tenantId: "tenant-1",
    });

    await assertRedisFailClosed({
      invoke: () =>
        POST(
          createRequest("POST", "http://localhost/api/tenant/access-requests", {
            headers: { Authorization: "Bearer sa_sometoken" },
            body: { requestedScope: ["vault:status"] },
          }),
        ),
      limiter: accessRequestCreateLimiter,
      expectation: { envelope: "canonical" },
      assertNoMutation: [mockAccessRequestCreate],
      limiterFactory: accessRequestCreateLimiterFactorySnapshot.replay(),
      failure: { allowed: false, redisErrored: true },
    });
  });

  it("fails closed (503, no mutation) when Redis is unavailable — session (admin) branch", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockAuthOrToken.mockResolvedValue({ type: "session", userId: DEFAULT_SESSION.user.id });
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });

    await assertRedisFailClosed({
      invoke: () =>
        POST(
          createRequest("POST", "http://localhost/api/tenant/access-requests", {
            body: {
              serviceAccountId: SA_ID,
              requestedScope: ["vault:status"],
            },
          }),
        ),
      limiter: accessRequestCreateLimiter,
      expectation: { envelope: "canonical" },
      assertNoMutation: [mockAccessRequestCreate],
      limiterFactory: accessRequestCreateLimiterFactorySnapshot.replay(),
      failure: { allowed: false, redisErrored: true },
    });
  });

  it("SA self-service infers serviceAccountId from token (no serviceAccountId in body)", async () => {
    mockAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "tenant-1",
      tokenId: "tok-3",
      scopes: ["access-request:create"],
    });
    mockServiceAccountFindUnique.mockResolvedValue({
      isActive: true,
      createdById: DEFAULT_SESSION.user.id,
      tenantId: "tenant-1",
    });
    const created = {
      id: "req-sa-infer",
      serviceAccountId: SA_ID,
      requestedScope: "vault:status",
      justification: null,
      status: "PENDING",
      expiresAt: new Date(Date.now() + MS_PER_HOUR),
      createdAt: new Date(),
    };
    mockAccessRequestCreate.mockResolvedValue(created);

    // Body does NOT include serviceAccountId — SA path infers it from token
    const req = createRequest("POST", "http://localhost/api/tenant/access-requests", {
      headers: { Authorization: "Bearer sa_sometoken" },
      body: {
        requestedScope: ["vault:status"],
      },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(json.serviceAccountId).toBe(SA_ID);
    expect(mockAccessRequestCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ serviceAccountId: SA_ID }),
      }),
    );
  });
});
