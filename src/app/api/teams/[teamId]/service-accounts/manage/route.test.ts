import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { createRequest, parseResponse, createParams } from "@/__tests__/helpers/request-builder";
import { assertRedisFailClosed, snapshotFactory } from "@/__tests__/helpers/fail-closed";
import { __resetThrottleForTests } from "@/lib/security/rate-limit-audit";

const {
  mockResolveScope,
  mockWithTenantRls,
  mockLockTeamWriter,
  mockRequireRecentSession,
  mockLogAuditInTx,
  mockFetchUserDisplayMap,
  mockSaFindMany,
  mockSaCreate,
  mockSaCount,
  mockTenantFindUnique,
  mockExecuteRaw,
  mockRateLimiterCheck,
  mockCreateRateLimiter,
} = vi.hoisted(() => {
  const mockRateLimiterCheck = vi.fn().mockResolvedValue({ allowed: true });
  return {
    mockResolveScope: vi.fn(),
    mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
    mockLockTeamWriter: vi.fn<(tx: unknown, req: unknown, params: Record<string, unknown>) => Promise<void>>(async () => undefined),
    mockRequireRecentSession: vi.fn().mockResolvedValue(null),
    mockLogAuditInTx: vi.fn(),
    mockFetchUserDisplayMap: vi.fn(async () => new Map()),
    mockSaFindMany: vi.fn(),
    mockSaCreate: vi.fn(),
    mockSaCount: vi.fn().mockResolvedValue(0),
    mockTenantFindUnique: vi.fn(),
    mockExecuteRaw: vi.fn().mockResolvedValue(1),
    mockRateLimiterCheck,
    mockCreateRateLimiter: vi.fn(() => ({ check: mockRateLimiterCheck, clear: vi.fn() })),
  };
});

const { mockAuth, mockRequireTeamPermission } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTeamPermission: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/auth/access/team-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/access/team-auth")>()),
  requireTeamPermission: mockRequireTeamPermission,
}));
vi.mock("@/lib/team/team-service-account-scope", () => ({ resolveTeamServiceAccountScope: mockResolveScope }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    serviceAccount: { findMany: mockSaFindMany, create: mockSaCreate, count: mockSaCount },
    tenant: { findUnique: mockTenantFindUnique },
    $executeRaw: mockExecuteRaw,
  },
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tenant-rls")>()),
  withTenantRls: mockWithTenantRls,
}));
vi.mock("@/lib/tenant/foothold-write-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tenant/foothold-write-gate")>()),
  lockTeamServiceAccountWriter: mockLockTeamWriter,
}));
vi.mock("@/lib/audit/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit/audit")>()),
  logAuditInTx: mockLogAuditInTx,
}));
vi.mock("@/lib/audit/audit-user-lookup", () => ({ fetchUserDisplayMap: mockFetchUserDisplayMap }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/security/rate-limit", () => ({ createRateLimiter: mockCreateRateLimiter }));
vi.mock("@/lib/security/rate-limiters", () => ({
  teamSaManageReadLimiter: { check: mockRateLimiterCheck, clear: vi.fn() },
  teamSaManageReadKey: (teamId: string, userId: string) => `rl:team_sa_manage_read:${teamId}:${userId}`,
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));

import { GET, POST } from "@/app/api/teams/[teamId]/service-accounts/manage/route";
import { TeamAuthError } from "@/lib/auth/access/team-auth";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";

// Module scope, before any clearAllMocks: the route's limiters are built at import.
const limiterFactorySnapshot = snapshotFactory(mockCreateRateLimiter);
const createLimiter = mockCreateRateLimiter.mock.results[0]!.value as { check: typeof mockRateLimiterCheck };

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_ID = "22222222-2222-4222-8222-222222222222";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const SCOPE = { kind: "team", tenantId: TENANT_ID, teamId: TEAM_ID } as const;
const URL = `http://localhost/api/teams/${TEAM_ID}/service-accounts/manage`;
const params = () => createParams({ teamId: TEAM_ID });

const post = (body: unknown) => POST(createRequest("POST", URL, { body }), params());

beforeEach(() => {
  vi.clearAllMocks();
  __resetThrottleForTests();
  mockAuth.mockResolvedValue({ user: { id: ACTOR_ID } });
  mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
  mockResolveScope.mockResolvedValue({ actorUserId: ACTOR_ID, scope: SCOPE });
  mockRequireRecentSession.mockResolvedValue(null);
  mockRateLimiterCheck.mockResolvedValue({ allowed: true });
  mockLockTeamWriter.mockResolvedValue(undefined);
  mockSaCount.mockReset().mockResolvedValue(0);
  mockFetchUserDisplayMap.mockResolvedValue(new Map());
  mockSaCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "sa-new",
    description: null,
    identityType: "SERVICE_ACCOUNT",
    isActive: true,
    deactivatedVia: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...data,
  }));
});

describe("GET /api/teams/[teamId]/service-accounts/manage", () => {
  const listRow = (id: string, createdById: string) => ({
    id,
    name: id,
    description: null,
    isActive: true,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    createdById,
    deactivatedVia: null,
    _count: { tokens: 2 },
  });

  it("returns managementEnabled and the team's SAs with footprint and creator name", async () => {
    mockTenantFindUnique.mockResolvedValue({ allowTeamServiceAccountManagement: true });
    mockSaFindMany
      .mockResolvedValueOnce([listRow("sa-a", ACTOR_ID), listRow("sa-b", "gone")])
      .mockResolvedValueOnce([
        { id: "sa-a", _count: { tokens: 0, accessRequests: 0, selfServiceAccessRequests: 0 } },
        { id: "sa-b", _count: { tokens: 1, accessRequests: 0, selfServiceAccessRequests: 0 } },
      ]);
    mockFetchUserDisplayMap.mockResolvedValue(new Map([[ACTOR_ID, { id: ACTOR_ID, name: "Alice", email: "a@x", image: null }]]));

    const { status, json } = await parseResponse(await GET(createRequest("GET", URL), params()));

    expect(status).toBe(200);
    expect(json.managementEnabled).toBe(true);
    expect(mockSaFindMany.mock.calls[0][0].where).toEqual({ tenantId: TENANT_ID, teamId: TEAM_ID });
    expect(mockSaFindMany.mock.calls[1][0].where).toEqual({ tenantId: TENANT_ID, teamId: TEAM_ID });
    expect(json.serviceAccounts).toEqual([
      expect.objectContaining({ id: "sa-a", tokenCount: 2, hasTenantFootprint: false, createdBy: { name: "Alice" } }),
      expect.objectContaining({ id: "sa-b", tokenCount: 2, hasTenantFootprint: true, createdBy: null }),
    ]);
    expect(json.serviceAccounts[0]).not.toHaveProperty("createdById");
    expect(mockRateLimiterCheck).toHaveBeenCalledWith(`rl:team_sa_manage_read:${TEAM_ID}:${ACTOR_ID}`);
  });

  it("answers managementEnabled false while the policy is off and still lists (FR6)", async () => {
    mockTenantFindUnique.mockResolvedValue({ allowTeamServiceAccountManagement: false });
    mockSaFindMany.mockResolvedValue([]);
    const { status, json } = await parseResponse(await GET(createRequest("GET", URL), params()));
    expect(status).toBe(200);
    expect(json).toEqual({ managementEnabled: false, serviceAccounts: [] });
  });

  it("answers 429 when rate limited", async () => {
    mockRateLimiterCheck.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await GET(createRequest("GET", URL), params())).status).toBe(429);
    expect(mockSaFindMany).not.toHaveBeenCalled();
  });

  it("answers what the scope resolver answers", async () => {
    mockResolveScope.mockResolvedValue(NextResponse.json({ error: "FORBIDDEN" }, { status: 403 }));
    expect((await GET(createRequest("GET", URL), params())).status).toBe(403);
    expect(mockSaFindMany).not.toHaveBeenCalled();
  });
});

describe("POST /api/teams/[teamId]/service-accounts/manage", () => {
  it("creates an SA bound to the team under the policy-gated lock, both caps, audited in-tx", async () => {
    const { status, json } = await parseResponse(await post({ name: "ops-backup" }));

    expect(status).toBe(201);
    expect(json).toMatchObject({ id: "sa-new", name: "ops-backup", teamId: TEAM_ID });
    expect(mockLockTeamWriter.mock.calls[0][2]).toEqual({
      tenantId: TENANT_ID, teamId: TEAM_ID, actorId: ACTOR_ID, requirePolicy: true, requireTeamKey: false,
    });
    expect(mockSaCreate.mock.calls[0][0].data).toEqual({
      tenantId: TENANT_ID, teamId: TEAM_ID, name: "ops-backup", description: null, createdById: ACTOR_ID,
    });
    const keys = mockExecuteRaw.mock.calls.filter((c) => String(c[0]).includes("pg_advisory_xact_lock")).map((c) => c[1]);
    expect(keys).toEqual([TENANT_ID, `team-sa-cap:${TEAM_ID}`]);
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({ action: "SERVICE_ACCOUNT_CREATE", scope: "TEAM", teamId: TEAM_ID, targetId: "sa-new" }),
    );
  });

  it.each([
    ["a supplied teamId", { name: "x", teamId: TEAM_ID }],
    ["an unknown field", { name: "x", isActive: false }],
    ["a missing name", {}],
  ])("refuses %s with 400 and creates nothing (I2)", async (_l, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockSaCreate).not.toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
  });

  it("refuses without step-up before the limiter", async () => {
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    const { status, json } = await parseResponse(await post({ name: "x" }));
    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockRateLimiterCheck).not.toHaveBeenCalled();
    expect(mockSaCreate).not.toHaveBeenCalled();
  });

  it("answers SA_TEAM_MANAGEMENT_DISABLED when the policy is off", async () => {
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED));
    const { status, json } = await parseResponse(await post({ name: "x" }));
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
    expect(mockSaCreate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it.each([
    ["the tenant cap", [50, 0]],
    ["the team cap", [0, 10]],
  ])("refuses at %s with SA_LIMIT_EXCEEDED", async (_l, counts) => {
    mockSaCount.mockResolvedValueOnce(counts[0]).mockResolvedValueOnce(counts[1]);
    const { status, json } = await parseResponse(await post({ name: "x" }));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_LIMIT_EXCEEDED");
    expect(mockSaCreate).not.toHaveBeenCalled();
  });

  it("answers SA_NAME_CONFLICT on a tenant-wide name clash", async () => {
    const { Prisma } = await import("@prisma/client");
    mockSaCreate.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "7" }));
    const { status, json } = await parseResponse(await post({ name: "taken" }));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_NAME_CONFLICT");
  });

  it("keys the create limiter per team and actor", async () => {
    await post({ name: "x" });
    expect(mockRateLimiterCheck).toHaveBeenCalledWith(`rl:team_sa_create:${TEAM_ID}:${ACTOR_ID}`);
  });

  it("fails closed (503, no mutation) when Redis is unavailable", async () => {
    await assertRedisFailClosed({
      invoke: () => post({ name: "x" }),
      limiter: createLimiter,
      expectation: { envelope: "canonical" },
      assertNoMutation: [mockSaCreate],
      limiterFactory: limiterFactorySnapshot.replay(),
      failure: { allowed: false, redisErrored: true },
    });
  });
});

describe("authentication and team permission (C2)", () => {
  it("answers 401 without a session, before the team check", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await GET(createRequest("GET", URL), params())).status).toBe(401);
    expect(mockRequireTeamPermission).not.toHaveBeenCalled();
    expect(mockResolveScope).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-member", 404, "NOT_FOUND"],
    ["a member without TEAM_UPDATE", 403, "FORBIDDEN"],
  ] as const)("answers %s what requireTeamPermission answers (%i)", async (_l, status, code) => {
    mockRequireTeamPermission.mockRejectedValue(new TeamAuthError(code, status));
    expect((await GET(createRequest("GET", URL), params())).status).toBe(status);
    expect(mockRequireTeamPermission).toHaveBeenCalledWith(ACTOR_ID, TEAM_ID, "team:update", expect.anything());
    expect(mockResolveScope).not.toHaveBeenCalled();
  });

  it("answers 403 when the actor has no active row in the team's tenant (D3)", async () => {
    mockResolveScope.mockResolvedValue(NextResponse.json({ error: "FORBIDDEN" }, { status: 403 }));
    expect((await GET(createRequest("GET", URL), params())).status).toBe(403);
    expect(mockResolveScope).toHaveBeenCalledWith(ACTOR_ID, TEAM_ID);
  });
});
