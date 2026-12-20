import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../../../../../../__tests__/helpers/mock-auth";
import {
  createRequest,
  parseResponse,
  createParams,
} from "../../../../../../__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockLogAudit,
  mockServiceAccountFindUnique,
  mockServiceAccountTokenFindMany,
  mockServiceAccountTokenCount,
  mockServiceAccountTokenCreate,
  mockTenantMemberFindMany,
  mockDepartureFindMany,
  mockTeamMemberFindMany,
  mockSaExecuteRaw,
  mockHashToken,
  mockRequireRecentSession,
  mockLockFootholdWriter,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTenantPermission: vi.fn(),
  // withTenantRls IS the transaction boundary in production: it opens the
  // tx and passes it to fn. The mock passes the prisma mock as the tx so the
  // route's tx.serviceAccountToken.{findMany,count,create} resolve to the
  // configured mocks (no separate $transaction indirection).
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLogAudit: vi.fn(),
  mockServiceAccountFindUnique: vi.fn(),
  mockServiceAccountTokenFindMany: vi.fn(),
  mockServiceAccountTokenCount: vi.fn(),
  mockServiceAccountTokenCreate: vi.fn(),
  mockTenantMemberFindMany: vi.fn(),
  mockDepartureFindMany: vi.fn(),
  mockTeamMemberFindMany: vi.fn(),
  mockSaExecuteRaw: vi.fn().mockResolvedValue(0),
  mockHashToken: vi.fn().mockReturnValue("hashed-token"),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
  mockLockFootholdWriter: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/tenant/foothold-write-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tenant/foothold-write-gate")>()),
  lockFootholdWriter: mockLockFootholdWriter,
}));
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
      findMany: mockServiceAccountTokenFindMany,
      count: mockServiceAccountTokenCount,
      create: mockServiceAccountTokenCreate,
    },
    tenantMember: { findMany: mockTenantMemberFindMany },
    tenantMemberDeparture: { findMany: mockDepartureFindMany },
    teamMember: { findMany: mockTeamMemberFindMany },
    // Advisory lock used to serialize concurrent SA token issuance.
    $executeRaw: mockSaExecuteRaw,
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
vi.mock("@/lib/crypto/crypto-server", () => ({
  hashToken: mockHashToken,
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));

import { GET, POST } from "@/app/api/tenant/service-accounts/[id]/tokens/route";
import { MAX_SA_TOKENS_PER_ACCOUNT } from "@/lib/constants/auth/service-account";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { footholdGateCells } from "@/__tests__/helpers/foothold-gate-cells";

const ACTOR = { tenantId: "tenant-1", role: "ADMIN" };
const SA_ID = "5a000000-0000-4000-8000-000000000001";
const TOKEN_ID = "70000000-0000-4000-8000-000000000001";

const makeToken = (overrides: Record<string, unknown> = {}) => ({
  id: TOKEN_ID,
  name: "deploy-token",
  scope: "vault:status",
  prefix: "sa_abcd",
  expiresAt: new Date(Date.now() + 90 * 24 * 3600 * 1000),
  createdAt: new Date("2026-02-01T00:00:00Z"),
  revokedAt: null,
  lastUsedAt: null,
  revokedReason: null,
  issuedVia: "TENANT",
  createdById: null,
  creatorUnrecorded: true,
  serviceAccount: { teamId: null },
  ...overrides,
});

const makeTransactionSuccess = () => {
  mockServiceAccountTokenCount.mockResolvedValue(0);
  mockServiceAccountTokenCreate.mockResolvedValue({
    id: TOKEN_ID,
    serviceAccountId: SA_ID,
    tenantId: "tenant-1",
    tokenHash: "hashed-token",
    prefix: "sa_abcd",
    name: "deploy-token",
    scope: "vault:status",
    expiresAt: new Date(Date.now() + 90 * 24 * 3600 * 1000),
    createdAt: new Date(),
  });
};

describe("GET /api/tenant/service-accounts/[id]/tokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRecentSession.mockReset();
    mockRequireRecentSession.mockResolvedValue(null);
    mockTenantMemberFindMany.mockResolvedValue([]);
    mockDepartureFindMany.mockResolvedValue([]);
    mockTeamMemberFindMany.mockResolvedValue([]);
  });

  it("returns issuedVia and revokedReason, and none of the adjudicator's inputs", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindMany.mockResolvedValue([
      makeToken({ issuedVia: "TEAM", revokedAt: new Date("2026-03-01T00:00:00Z"), revokedReason: "CREATOR_AUTHORITY_LOST" }),
    ]);

    const res = await GET(createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`), createParams({ id: SA_ID }));
    const { json } = await parseResponse(res);
    expect(json[0]).toMatchObject({ issuedVia: "TEAM", revokedReason: "CREATOR_AUTHORITY_LOST" });
    expect(json[0]).not.toHaveProperty("creatorUnrecorded");
    expect(json[0]).not.toHaveProperty("serviceAccount");
    expect(mockServiceAccountTokenFindMany.mock.calls[0][0].select).toMatchObject({ issuedVia: true, revokedReason: true });
  });

  it("decides creatorAuthorized through the SA-token adjudicator: a NULL creator after recording began is false, a TEAM token follows its team role", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindMany.mockResolvedValue([
      makeToken({ id: "unrecorded", createdById: null, creatorUnrecorded: false }),
      makeToken({ id: "team-ok", createdById: "u-team", issuedVia: "TEAM", serviceAccount: { teamId: "team-1" } }),
      makeToken({ id: "team-tenant-admin", createdById: "u-admin", issuedVia: "TEAM", serviceAccount: { teamId: "team-1" } }),
    ]);
    mockTenantMemberFindMany.mockResolvedValue([
      { userId: "u-team", role: "MEMBER", deactivatedAt: null },
      { userId: "u-admin", role: "ADMIN", deactivatedAt: null },
    ]);
    mockTeamMemberFindMany.mockResolvedValue([
      { teamId: "team-1", userId: "u-team", role: "ADMIN", admittedAt: null, createdAt: new Date("2026-01-01T00:00:00Z") },
    ]);

    const res = await GET(createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`), createParams({ id: SA_ID }));
    const { json } = await parseResponse(res);
    expect(Object.fromEntries(json.map((t: { id: string; creatorAuthorized: boolean | null }) => [t.id, t.creatorAuthorized]))).toEqual({
      unrecorded: false, "team-ok": true, "team-tenant-admin": false,
    });
  });

  it("reports creatorAuthorized per token (true / false / null for a legacy token) and never createdById", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindMany.mockResolvedValue([
      makeToken({ id: "ok", createdById: "u-admin" }),
      makeToken({ id: "demoted", createdById: "u-demoted" }),
      makeToken({ id: "gone", createdById: "u-gone" }),
      makeToken({ id: "legacy", createdById: null }),
    ]);
    mockTenantMemberFindMany.mockResolvedValue([
      { userId: "u-admin", role: "ADMIN", deactivatedAt: null },
      { userId: "u-demoted", role: "MEMBER", deactivatedAt: null },
    ]);

    const res = await GET(createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`), createParams({ id: SA_ID }));
    const { json } = await parseResponse(res);

    expect(Object.fromEntries(json.map((t: { id: string; creatorAuthorized: boolean | null }) => [t.id, t.creatorAuthorized]))).toEqual({
      ok: true, demoted: false, gone: false, legacy: null,
    });
    for (const t of json) expect(t).not.toHaveProperty("createdById");
    expect(mockTenantMemberFindMany.mock.calls[0][0].where.tenantId).toBe(ACTOR.tenantId);
  });

  it("reports false for a creator recorded as departed after the token was created", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindMany.mockResolvedValue([makeToken({ createdById: "u-admin" })]);
    mockTenantMemberFindMany.mockResolvedValue([{ userId: "u-admin", role: "ADMIN", deactivatedAt: null }]);
    mockDepartureFindMany.mockResolvedValue([{ userId: "u-admin", departedAt: new Date("2026-03-01T00:00:00Z") }]);

    const res = await GET(createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`), createParams({ id: SA_ID }));
    const { json } = await parseResponse(res);
    expect(json[0].creatorAuthorized).toBe(false);
  });

  it("returns list of tokens for a service account", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindMany.mockResolvedValue([makeToken()]);

    const req = createRequest(
      "GET",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
    );
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(Array.isArray(json)).toBe(true);
    expect(json).toHaveLength(1);
    expect(json[0].id).toBe(TOKEN_ID);
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("does not require session step-up for listing tokens", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockRequireRecentSession.mockResolvedValueOnce(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1" });
    mockServiceAccountTokenFindMany.mockResolvedValue([makeToken()]);

    const req = createRequest(
      "GET",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
    );
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(200);
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("returns 404 when service account not found", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(null);

    const req = createRequest(
      "GET",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
    );
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest(
      "GET",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
    );
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });
});

describe("POST /api/tenant/service-accounts/[id]/tokens", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRecentSession.mockReset();
    mockRequireRecentSession.mockResolvedValue(null);
    mockSaExecuteRaw.mockResolvedValue(0);
    mockLockFootholdWriter.mockResolvedValue(new Map());
  });

  const postMint = () =>
    POST(
      createRequest("POST", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`, {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
        },
      }),
      createParams({ id: SA_ID }),
    );

  const arrangeMint = () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1", isActive: true });
    makeTransactionSuccess();
  };

  footholdGateCells({
    gate: mockLockFootholdWriter,
    permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
    actorId: DEFAULT_SESSION.user.id,
    tenantId: "tenant-1",
    okStatus: 201,
    arrange: arrangeMint,
    call: postMint,
    assertNoWrite: () => expect(mockServiceAccountTokenCreate).not.toHaveBeenCalled(),
  });

  describe("issuable scopes", () => {
    const mintWith = (scope: string[]) => {
      arrangeMint();
      return POST(
        createRequest("POST", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`, {
          body: {
            name: "deploy-token",
            scope,
            expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
          },
        }),
        createParams({ id: SA_ID }),
      );
    };

    it.each([
      "passwords:read",
      "passwords:write",
      "passwords:list",
      "tags:read",
      "folders:read",
      "folders:write",
      "team:passwords:read",
      "team:passwords:write",
    ])("refuses %s with 400 and writes nothing", async (scope) => {
      const res = await mintWith([scope]);
      expect(res.status).toBe(400);
      expect(mockServiceAccountTokenCreate).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it.each(["vault:status", "access-request:create", "grants:read"])(
      "issues %s with 201",
      async (scope) => {
        const res = await mintWith([scope]);
        expect(res.status).toBe(201);
        expect(mockServiceAccountTokenCreate).toHaveBeenCalledTimes(1);
      },
    );
  });

  it("takes the foothold write gate before the advisory lock", async () => {
    arrangeMint();
    await postMint();
    expect(mockLockFootholdWriter.mock.invocationCallOrder[0]).toBeLessThan(
      mockSaExecuteRaw.mock.invocationCallOrder[0],
    );
  });

  it("creates a token and returns plaintext once", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });
    makeTransactionSuccess();

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt,
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(typeof json.token).toBe("string");
    expect(json.token).toMatch(/^sa_/);
    expect(json.id).toBe(TOKEN_ID);
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SERVICE_ACCOUNT_TOKEN_CREATE",
        tenantId: "tenant-1",
      }),
    );
  });

  it("records the minting admin as the token's creator", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "tenant-1", isActive: true });
    makeTransactionSuccess();

    const req = createRequest("POST", `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`, {
      body: {
        name: "deploy-token",
        scope: ["vault:status"],
        expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      },
    });
    expect((await POST(req, createParams({ id: SA_ID }))).status).toBe(201);
    expect(mockServiceAccountTokenCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ createdById: DEFAULT_SESSION.user.id, issuedVia: "TENANT" }),
      }),
    );
  });

  it("acquires the per-SA advisory lock before the limit count (serializes issuance)", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });
    makeTransactionSuccess();

    const order: string[] = [];
    mockSaExecuteRaw.mockImplementation(() => {
      order.push("lock");
      return Promise.resolve(0);
    });
    mockServiceAccountTokenCount.mockImplementation(() => {
      order.push("count");
      return Promise.resolve(0);
    });

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      { body: { name: "deploy-token", scope: ["vault:status"], expiresAt } },
    );
    await POST(req, createParams({ id: SA_ID }));

    // The advisory lock MUST be taken before the count→create window, otherwise
    // two concurrent issuers can both read a sub-limit count and over-issue.
    expect(mockSaExecuteRaw).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["lock", "count"]);
  });

  it("returns 409 when service account is inactive", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: false,
    });

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt,
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(409);
  });

  it("returns 403 when session step-up is required", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockRequireRecentSession.mockResolvedValueOnce(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt,
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockServiceAccountTokenCount).not.toHaveBeenCalled();
    expect(mockServiceAccountTokenCreate).not.toHaveBeenCalled();
  });

  it("returns 409 when token limit is reached", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });

    mockServiceAccountTokenCount.mockResolvedValue(MAX_SA_TOKENS_PER_ACCOUNT);

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt,
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_LIMIT_EXCEEDED");
  });

  it("counts only non-revoked AND non-expired tokens toward the limit", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
    });

    mockServiceAccountTokenCount.mockResolvedValue(0);
    mockServiceAccountTokenCreate.mockResolvedValue({
      id: "tok-new",
      name: "deploy-token",
      scope: ["vault:status"],
      expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
      createdAt: new Date(),
    });

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      { body: { name: "deploy-token", scope: ["vault:status"], expiresAt } },
    );
    await POST(req, createParams({ id: SA_ID }));

    // Expired-but-not-revoked tokens are unusable and must not consume a slot.
    const where = mockServiceAccountTokenCount.mock.calls[0][0].where;
    expect(where.revokedAt).toBeNull();
    expect(where.expiresAt).toEqual({ gt: expect.any(Date) });
  });

  it("clamps expiresAt to saTokenMaxExpiryDays when requested expiry exceeds the limit", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
      tenant: { saTokenMaxExpiryDays: 30 },
    });

    let capturedExpiresAt: Date | undefined;
    mockServiceAccountTokenCount.mockResolvedValue(0);
    mockServiceAccountTokenCreate.mockImplementation(({ data }: { data: { expiresAt: Date } }) => {
      capturedExpiresAt = data.expiresAt;
      return Promise.resolve({
        id: TOKEN_ID,
        serviceAccountId: SA_ID,
        tenantId: "tenant-1",
        tokenHash: "hashed-token",
        prefix: "sa_abcd",
        name: "deploy-token",
        scope: "vault:status",
        expiresAt: data.expiresAt,
        createdAt: new Date(),
      });
    });

    const expiresAt = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt,
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(201);
    expect(capturedExpiresAt).toBeDefined();
    const expectedMax = Date.now() + 30 * 24 * 3600 * 1000;
    expect(capturedExpiresAt!.getTime()).toBeGreaterThan(expectedMax - 5000);
    expect(capturedExpiresAt!.getTime()).toBeLessThanOrEqual(expectedMax + 5000);
  });

  it("passes expiresAt through unchanged when within saTokenMaxExpiryDays", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "tenant-1",
      isActive: true,
      tenant: { saTokenMaxExpiryDays: 90 },
    });

    let capturedExpiresAt: Date | undefined;
    mockServiceAccountTokenCount.mockResolvedValue(0);
    mockServiceAccountTokenCreate.mockImplementation(({ data }: { data: { expiresAt: Date } }) => {
      capturedExpiresAt = data.expiresAt;
      return Promise.resolve({
        id: TOKEN_ID,
        serviceAccountId: SA_ID,
        tenantId: "tenant-1",
        tokenHash: "hashed-token",
        prefix: "sa_abcd",
        name: "deploy-token",
        scope: "vault:status",
        expiresAt: data.expiresAt,
        createdAt: new Date(),
      });
    });

    const requestedExpiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000);
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt: requestedExpiresAt.toISOString(),
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(201);
    expect(capturedExpiresAt).toBeDefined();
    expect(Math.abs(capturedExpiresAt!.getTime() - requestedExpiresAt.getTime())).toBeLessThan(1000);
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      {
        body: {
          name: "deploy-token",
          scope: ["vault:status"],
          expiresAt,
        },
      },
    );
    const res = await POST(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });
});

describe("tenant service account tokens: a non-uuid id", () => {
  const BAD_ID = "not-a-uuid";
  const url = `http://localhost/api/tenant/service-accounts/${BAD_ID}/tokens`;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
  });

  it.each([
    ["GET", () => GET(createRequest("GET", url), createParams({ id: BAD_ID }))],
    [
      "POST",
      () => POST(
        createRequest("POST", url, { body: { name: "t", scope: ["vault:status"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() } }),
        createParams({ id: BAD_ID }),
      ),
    ],
  ])("%s answers 404 with no read, step-up or write", async (_method, call) => {
    expect((await call()).status).toBe(404);
    expect(mockServiceAccountFindUnique).not.toHaveBeenCalled();
    expect(mockServiceAccountTokenFindMany).not.toHaveBeenCalled();
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockLockFootholdWriter).not.toHaveBeenCalled();
    expect(mockServiceAccountTokenCreate).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});
