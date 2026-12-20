import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../../../../__tests__/helpers/mock-auth";
import { createRequest, parseResponse } from "../../../../__tests__/helpers/request-builder";
import { assertRedisFailClosed, snapshotFactory } from "@/__tests__/helpers/fail-closed";
import { __resetThrottleForTests } from "@/lib/security/rate-limit-audit";

const {
  mockAuth,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockLogAudit,
  mockRateLimiterCheck,
  mockCreateRateLimiter,
  mockServiceAccountFindMany,
  mockServiceAccountCount,
  mockServiceAccountCreate,
  mockTeamFindFirst,
  mockExecuteRaw,
  mockDispatchTenantWebhook,
} = vi.hoisted(() => {
  const mockRateLimiterCheck = vi.fn().mockResolvedValue({ allowed: true });
  return {
    mockAuth: vi.fn(),
    mockRequireTenantPermission: vi.fn(),
    mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
    mockLogAudit: vi.fn(),
    mockRateLimiterCheck,
    mockCreateRateLimiter: vi.fn(() => ({ check: mockRateLimiterCheck, clear: vi.fn() })),
    mockServiceAccountFindMany: vi.fn(),
    mockServiceAccountCount: vi.fn(),
    mockServiceAccountCreate: vi.fn(),
    mockTeamFindFirst: vi.fn(),
    mockExecuteRaw: vi.fn().mockResolvedValue(1),
    mockDispatchTenantWebhook: vi.fn(),
  };
});

const { mockUserFindMany, mockWithBypassRls } = vi.hoisted(() => ({
  mockUserFindMany: vi.fn().mockResolvedValue([]),
  mockWithBypassRls: vi.fn(async (p: unknown, fn: (tx: unknown) => unknown) => fn(p)),
}));

const { mockLockFootholdWriter, mockRequireRecentSession } = vi.hoisted(() => ({
  mockLockFootholdWriter: vi.fn(async () => new Map()),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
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
      findMany: mockServiceAccountFindMany,
      count: mockServiceAccountCount,
      create: mockServiceAccountCreate,
    },
    team: { findFirst: mockTeamFindFirst },
    // The cap-check + create now run under an advisory lock inside one
    // withTenantRls tx (TOCTOU fix); the route calls tx.$executeRaw for the
    // lock before count/create. The withTenantRls mock passes prisma as tx.
    $executeRaw: mockExecuteRaw,
    user: { findMany: mockUserFindMany },
  },
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withTenantRls: mockWithTenantRls,
  withBypassRls: mockWithBypassRls,
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAudit,
  extractRequestMeta: () => ({ ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  tenantAuditBase: vi.fn((_, userId, tenantId) => ({ scope: "TENANT", userId, tenantId })),
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: mockCreateRateLimiter,
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/webhook-dispatcher", () => ({
  dispatchTenantWebhook: mockDispatchTenantWebhook,
}));

import { GET, POST } from "@/app/api/tenant/service-accounts/route";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import { MAX_SERVICE_ACCOUNTS_PER_TENANT } from "@/lib/constants/auth/service-account";
import { footholdGateCells } from "@/__tests__/helpers/foothold-gate-cells";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";

// Module-scope snapshot: route.ts's module-level `createRateLimiter(...)`
// call runs at import time above. Must be captured before any
// vi.clearAllMocks() in beforeEach wipes mock.calls/mock.results.
const createLimiterFactorySnapshot = snapshotFactory(mockCreateRateLimiter);
const createLimiter = mockCreateRateLimiter.mock.results[0]!.value as {
  check: typeof mockRateLimiterCheck;
};

const ACTOR = { tenantId: "tenant-1", role: "ADMIN" };

// Asserts the per-tenant advisory lock ($executeRaw with pg_advisory_xact_lock)
// was acquired. Mutation-kill: deleting the lock line from the production
// count-then-create path leaves $executeRaw uncalled with that SQL, so this fails.
function expectAdvisoryLockAcquired(mock: ReturnType<typeof vi.fn>) {
  expect(
    mock.mock.calls.some((c) => String(c[0]).includes("pg_advisory_xact_lock")),
  ).toBe(true);
}

const makeSA = (overrides: Record<string, unknown> = {}) => ({
  id: "sa-1",
  name: "ci-bot",
  description: "CI pipeline bot",
  identityType: "SERVICE_ACCOUNT",
  isActive: true,
  deactivatedVia: null,
  teamId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: { id: DEFAULT_SESSION.user.id, name: "Test User", email: "user@example.com" },
  _count: { tokens: 0 },
  ...overrides,
});

// The list selects the creator's id, not the relation; the route hydrates identity.
const makeListRow = (createdById: string = DEFAULT_SESSION.user.id) => {
  const { createdBy: _createdBy, ...row } = makeSA();
  return { ...row, createdById };
};

describe("GET /api/tenant/service-accounts", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns list of service accounts for tenant", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindMany.mockResolvedValue([makeListRow()]);
    mockUserFindMany.mockResolvedValue([{ id: DEFAULT_SESSION.user.id, name: "Test User", email: "user@example.com", image: null }]);

    const req = createRequest("GET", "http://localhost/api/tenant/service-accounts");
    const res = await GET(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(Array.isArray(json)).toBe(true);
    expect(json).toHaveLength(1);
    expect(json[0].id).toBe("sa-1");
    expect(json[0].name).toBe("ci-bot");
    expect(json[0].createdBy).toEqual({ id: DEFAULT_SESSION.user.id, name: "Test User", email: "user@example.com" });
    expect(json[0]).not.toHaveProperty("createdById");
    expect(mockWithBypassRls).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP,
    );
  });

  it("lists an account whose creator's users row does not come back, with an id-only creator, and reads no user relation in the tenant context", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindMany.mockResolvedValue([makeListRow("user-departed")]);
    mockUserFindMany.mockResolvedValue([]);

    const res = await GET(createRequest("GET", "http://localhost/api/tenant/service-accounts"));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json[0].createdBy).toEqual({ id: "user-departed", name: null, email: null });
    expect(mockServiceAccountFindMany.mock.calls[0][0].select).not.toHaveProperty("createdBy");
  });

  it("returns the bound team's name so the list can show the binding", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    const TEAM_ID = "11111111-1111-4111-8111-111111111111";
    mockServiceAccountFindMany.mockResolvedValue([{ ...makeListRow(), teamId: TEAM_ID, team: { name: "Ops", slug: "ops" } }]);
    mockUserFindMany.mockResolvedValue([]);

    const res = await GET(createRequest("GET", "http://localhost/api/tenant/service-accounts"));
    const { json } = await parseResponse(res);

    expect(mockServiceAccountFindMany.mock.calls[0][0].select.team).toEqual({ select: { name: true, slug: true } });
    expect(json[0]).toMatchObject({ teamId: TEAM_ID, team: { name: "Ops", slug: "ops" } });
  });

  it("returns who deactivated each account, so a team deactivation is labelled", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindMany.mockResolvedValue([{ ...makeListRow(), isActive: false, deactivatedVia: "TEAM" }]);
    mockUserFindMany.mockResolvedValue([]);

    const res = await GET(createRequest("GET", "http://localhost/api/tenant/service-accounts"));
    const { json } = await parseResponse(res);

    expect(mockServiceAccountFindMany.mock.calls[0][0].select).toMatchObject({ deactivatedVia: true });
    expect(json[0].deactivatedVia).toBe("TEAM");
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest("GET", "http://localhost/api/tenant/service-accounts");
    const res = await GET(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 for insufficient permission", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));

    const req = createRequest("GET", "http://localhost/api/tenant/service-accounts");
    const res = await GET(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(403);
  });
});

describe("POST /api/tenant/service-accounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Real emitRateLimitFailClosed now runs on the 503 path (rate-limit-audit
    // stub removed); reset its module-scoped throttle so a prior test's
    // emission does not swallow this test's (5-min window, per-scope key).
    __resetThrottleForTests();
  });

  footholdGateCells({
    gate: mockLockFootholdWriter,
    permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
    actorId: DEFAULT_SESSION.user.id,
    tenantId: "tenant-1",
    okStatus: 201,
    arrange: () => {
      mockAuth.mockResolvedValue(DEFAULT_SESSION);
      mockRequireTenantPermission.mockResolvedValue(ACTOR);
      mockServiceAccountCount.mockResolvedValue(0);
      mockServiceAccountCreate.mockResolvedValue(makeSA({ id: "sa-new" }));
    },
    call: () =>
      POST(createRequest("POST", "http://localhost/api/tenant/service-accounts", {
        body: { name: "ci-bot", description: "CI pipeline bot" },
      })),
    assertNoWrite: () => expect(mockServiceAccountCreate).not.toHaveBeenCalled(),
  });

  it("creates a service account successfully", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountCount.mockResolvedValue(0);
    const created = makeSA({ id: "sa-new", createdById: DEFAULT_SESSION.user.id });
    mockServiceAccountCreate.mockResolvedValue(created);

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot", description: "CI pipeline bot" },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(json.id).toBe("sa-new");
    expect(json.name).toBe("ci-bot");
    // Like the GETs: the deactivation source (none for a new account), no raw creator id.
    expect(json).toHaveProperty("deactivatedVia", null);
    expect(json).not.toHaveProperty("createdById");
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SERVICE_ACCOUNT_CREATE",
        tenantId: "tenant-1",
      }),
    );
    // The count-then-create runs under a per-tenant advisory lock (TOCTOU fix).
    expectAdvisoryLockAcquired(mockExecuteRaw);
  });

  describe("teamId binding", () => {
    const TEAM_ID = "11111111-1111-4111-8111-111111111111";
    const post = () =>
      POST(createRequest("POST", "http://localhost/api/tenant/service-accounts", {
        body: { name: "ci-bot", teamId: TEAM_ID },
      }));

    beforeEach(() => {
      mockAuth.mockResolvedValue(DEFAULT_SESSION);
      mockRequireTenantPermission.mockResolvedValue(ACTOR);
      mockServiceAccountCount.mockResolvedValue(0);
      mockServiceAccountCreate.mockResolvedValue(makeSA({ id: "sa-new", teamId: TEAM_ID }));
    });

    it("returns 404 and creates nothing when the team is not in the actor's tenant (or does not exist)", async () => {
      mockTeamFindFirst.mockResolvedValue(null);
      const res = await post();
      expect(res.status).toBe(404);
      expect(mockTeamFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: TEAM_ID, tenantId: "tenant-1" } }),
      );
      expect(mockServiceAccountCreate).not.toHaveBeenCalled();
      expect(mockLogAudit).not.toHaveBeenCalled();
    });

    it("creates the account and records teamId in the audit metadata for a team of the tenant", async () => {
      mockTeamFindFirst.mockResolvedValue({ id: TEAM_ID });
      const res = await post();
      expect(res.status).toBe(201);
      expect(mockServiceAccountCreate).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ teamId: TEAM_ID }) }),
      );
      expect(mockLogAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "SERVICE_ACCOUNT_CREATE",
          metadata: { name: "ci-bot", teamId: TEAM_ID },
        }),
      );
    });

    it("creates an unbound account without a team lookup", async () => {
      const res = await POST(createRequest("POST", "http://localhost/api/tenant/service-accounts", {
        body: { name: "ci-bot" },
      }));
      expect(res.status).toBe(201);
      expect(mockTeamFindFirst).not.toHaveBeenCalled();
      expect(mockLogAudit).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: { name: "ci-bot", teamId: null } }),
      );
    });
  });

  it("returns 403 and creates nothing when session step-up is required", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockRequireRecentSession.mockResolvedValueOnce(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );

    const res = await POST(createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot" },
    }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockRequireRecentSession).toHaveBeenCalledWith(expect.anything(), DEFAULT_SESSION.user.id);
    expect(mockRateLimiterCheck).not.toHaveBeenCalled();
    expect(mockServiceAccountCreate).not.toHaveBeenCalled();
  });

  it("applies the team cap after the tenant cap for a team-bound create", async () => {
    const TEAM_ID = "11111111-1111-4111-8111-111111111111";
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountCount.mockResolvedValueOnce(0).mockResolvedValueOnce(10);
    mockTeamFindFirst.mockResolvedValue({ id: TEAM_ID });

    const res = await POST(createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot", teamId: TEAM_ID },
    }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_LIMIT_EXCEEDED");
    const keys = mockExecuteRaw.mock.calls
      .filter((c) => String(c[0]).includes("pg_advisory_xact_lock"))
      .map((c) => c[1]);
    expect(keys).toEqual(["tenant-1", `team-sa-cap:${TEAM_ID}`]);
    expect(mockServiceAccountCount.mock.calls[1][0].where).toEqual({ tenantId: "tenant-1", teamId: TEAM_ID, isActive: true });
    expect(mockServiceAccountCreate).not.toHaveBeenCalled();
  });

  it("rejects when limit exceeded (MAX_SERVICE_ACCOUNTS_PER_TENANT)", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountCount.mockResolvedValue(MAX_SERVICE_ACCOUNTS_PER_TENANT);

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot" },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_LIMIT_EXCEEDED");
  });

  it("rejects duplicate name with 409", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountCount.mockResolvedValue(0);
    // Simulate Prisma P2002 unique constraint violation
    const { Prisma } = await import("@prisma/client");
    const p2002 = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "5.0.0",
    });
    mockServiceAccountCreate.mockRejectedValue(p2002);

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot" },
    });
    const res = await POST(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_NAME_CONFLICT");
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot" },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 for insufficient permission", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot" },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(403);
  });

  it("returns 429 when rate limited", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockRateLimiterCheck.mockResolvedValueOnce({ allowed: false, retryAfterMs: 30_000 });

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot" },
    });
    const res = await POST(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(429);
    expect(mockServiceAccountCreate).not.toHaveBeenCalled();
  });

  it("fails closed (503, no mutation) when Redis is unavailable", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    await assertRedisFailClosed({
      invoke: () =>
        POST(
          createRequest("POST", "http://localhost/api/tenant/service-accounts", {
            body: { name: "ci-bot" },
          }),
        ),
      limiter: createLimiter,
      expectation: { envelope: "canonical" },
      assertNoMutation: [mockServiceAccountCreate],
      limiterFactory: createLimiterFactorySnapshot.replay(),
      failure: { allowed: false, redisErrored: true },
    });
  });
});
