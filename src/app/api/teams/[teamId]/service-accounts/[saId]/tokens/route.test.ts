import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { createRequest, parseResponse, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockResolveScope,
  mockWithTenantRls,
  mockLockTeamWriter,
  mockRequireRecentSession,
  mockLogAuditInTx,
  mockSaFindFirst,
  mockTokenFindMany,
  mockTokenCount,
  mockTokenCreate,
  mockTenantMemberFindMany,
  mockDepartureFindMany,
  mockTeamMemberFindMany,
  mockQueryRaw,
  mockExecuteRaw,
  mockRateLimiterCheck,
} = vi.hoisted(() => ({
  mockResolveScope: vi.fn(),
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLockTeamWriter: vi.fn<(tx: unknown, req: unknown, params: Record<string, unknown>) => Promise<void>>(async () => undefined),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
  mockLogAuditInTx: vi.fn(),
  mockSaFindFirst: vi.fn(),
  mockTokenFindMany: vi.fn(),
  mockTokenCount: vi.fn().mockResolvedValue(0),
  mockTokenCreate: vi.fn(),
  mockTenantMemberFindMany: vi.fn().mockResolvedValue([]),
  mockDepartureFindMany: vi.fn().mockResolvedValue([]),
  mockTeamMemberFindMany: vi.fn().mockResolvedValue([]),
  mockQueryRaw: vi.fn(),
  mockExecuteRaw: vi.fn().mockResolvedValue(1),
  mockRateLimiterCheck: vi.fn().mockResolvedValue({ allowed: true }),
}));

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
    serviceAccount: { findFirst: mockSaFindFirst },
    serviceAccountToken: { findMany: mockTokenFindMany, count: mockTokenCount, create: mockTokenCreate },
    tenantMember: { findMany: mockTenantMemberFindMany },
    tenantMemberDeparture: { findMany: mockDepartureFindMany },
    teamMember: { findMany: mockTeamMemberFindMany },
    $queryRaw: mockQueryRaw,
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
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({ check: mockRateLimiterCheck, clear: vi.fn() }),
}));
const { mockReadLimiterCheck } = vi.hoisted(() => ({
  mockReadLimiterCheck: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock("@/lib/security/rate-limiters", () => ({
  teamSaManageReadLimiter: { check: mockReadLimiterCheck, clear: vi.fn() },
  teamSaManageReadKey: (teamId: string, userId: string) => `rl:team_sa_manage_read:${teamId}:${userId}`,
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));

import { GET, POST } from "@/app/api/teams/[teamId]/service-accounts/[saId]/tokens/route";
import { TeamAuthError } from "@/lib/auth/access/team-auth";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";
import { MS_PER_DAY } from "@/lib/constants/time";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_ID = "22222222-2222-4222-8222-222222222222";
const SA_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const SCOPE = { kind: "team", tenantId: TENANT_ID, teamId: TEAM_ID } as const;
const URL = `http://localhost/api/teams/${TEAM_ID}/service-accounts/${SA_ID}/tokens`;
const params = () => createParams({ teamId: TEAM_ID, saId: SA_ID });
const SA_SCOPE_WHERE = { id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID };

const saRow = (overrides: Record<string, unknown> = {}) => ({
  id: SA_ID,
  name: "ops-backup",
  description: null,
  isActive: true,
  teamId: TEAM_ID,
  deactivatedVia: null,
  tenant: { saTokenMaxExpiryDays: null },
  ...overrides,
});
const lockedRow = (isActive = true) => [
  { id: SA_ID, is_active: isActive, team_id: TEAM_ID, deactivated_via: null, ecdh_public_key_fingerprint: null, ecdh_public_key_registered_at: null },
];
const validBody = (overrides: Record<string, unknown> = {}) => ({
  name: "ci",
  scope: ["grants:read"],
  expiresAt: new Date(Date.now() + 30 * MS_PER_DAY).toISOString(),
  ...overrides,
});
const post = (body: unknown) => POST(createRequest("POST", URL, { body }), params());

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: ACTOR_ID } });
  mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
  mockResolveScope.mockResolvedValue({ actorUserId: ACTOR_ID, scope: SCOPE });
  mockRequireRecentSession.mockResolvedValue(null);
  mockRateLimiterCheck.mockResolvedValue({ allowed: true });
  mockReadLimiterCheck.mockResolvedValue({ allowed: true });
  mockLockTeamWriter.mockResolvedValue(undefined);
  mockTokenCount.mockReset().mockResolvedValue(0);
  mockSaFindFirst.mockResolvedValue(saRow());
  mockQueryRaw.mockResolvedValue(lockedRow());
  mockTokenCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "tok-new",
    name: data.name,
    scope: data.scope,
    prefix: data.prefix,
    expiresAt: data.expiresAt,
    createdAt: new Date(),
  }));
});

describe("GET /api/teams/[teamId]/service-accounts/[saId]/tokens", () => {
  it("spends the manage list's read budget, keyed by team and actor", async () => {
    mockTokenFindMany.mockResolvedValue([]);
    expect((await GET(createRequest("GET", URL), params())).status).toBe(200);
    expect(mockReadLimiterCheck).toHaveBeenCalledWith(`rl:team_sa_manage_read:${TEAM_ID}:${ACTOR_ID}`);
    expect(mockRateLimiterCheck).not.toHaveBeenCalled();
  });

  it("answers 429 when rate limited, before any read", async () => {
    mockReadLimiterCheck.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await GET(createRequest("GET", URL), params())).status).toBe(429);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
    expect(mockTokenFindMany).not.toHaveBeenCalled();
  });

  it("lists the SA's tokens with issuedVia, revokedReason and creatorAuthorized, and no creator", async () => {
    mockTokenFindMany.mockResolvedValue([
      {
        id: "tok-1", name: "t", scope: "grants:read", prefix: "sa_abcd", expiresAt: new Date(), createdAt: new Date("2026-12-01"),
        revokedAt: null, lastUsedAt: null, revokedReason: null, issuedVia: "TEAM",
        createdById: null, creatorUnrecorded: false, serviceAccount: { teamId: TEAM_ID },
      },
    ]);
    const { status, json } = await parseResponse(await GET(createRequest("GET", URL), params()));
    expect(status).toBe(200);
    expect(mockTokenFindMany.mock.calls[0][0].where).toEqual({ serviceAccountId: SA_ID, serviceAccount: SA_SCOPE_WHERE });
    // A NULL creator recorded after creators began to be recorded is refused (C4).
    expect(json).toEqual([expect.objectContaining({ id: "tok-1", issuedVia: "TEAM", revokedReason: null, creatorAuthorized: false })]);
    expect(json[0]).not.toHaveProperty("createdById");
    expect(json[0]).not.toHaveProperty("creatorUnrecorded");
    expect(json[0]).not.toHaveProperty("tokenHash");
  });

  it("answers 404 for an SA out of the team scope", async () => {
    mockSaFindFirst.mockResolvedValue(null);
    expect((await GET(createRequest("GET", URL), params())).status).toBe(404);
    expect(mockTokenFindMany).not.toHaveBeenCalled();
  });
});

describe("a non-uuid saId", () => {
  const bad = () => createParams({ teamId: TEAM_ID, saId: "not-a-uuid" });
  it.each([
    ["GET", () => GET(createRequest("GET", URL), bad())],
    ["POST", () => POST(createRequest("POST", URL, { body: validBody() }), bad())],
  ])("%s answers 404 before any read, step-up or write", async (_m, call) => {
    expect((await call()).status).toBe(404);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
    expect(mockReadLimiterCheck).not.toHaveBeenCalled();
    expect(mockTokenFindMany).not.toHaveBeenCalled();
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/teams/[teamId]/service-accounts/[saId]/tokens", () => {
  it("issues a TEAM token under the policy-gated lock, the SA share lock and the slot lock; audited in-tx", async () => {
    const res = await post(validBody({ scope: ["grants:read", "vault:status"] }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(json.token).toMatch(/^sa_[0-9a-f]{64}$/);
    expect(mockLockTeamWriter.mock.calls[0][2]).toEqual({
      tenantId: TENANT_ID, teamId: TEAM_ID, actorId: ACTOR_ID, requirePolicy: true, requireTeamKey: false,
    });
    expect(String(mockQueryRaw.mock.calls[0][0].join("?"))).toContain("FOR SHARE");
    expect(mockTokenCount.mock.calls[0][0].where).toMatchObject({ serviceAccountId: SA_ID, serviceAccount: SA_SCOPE_WHERE, revokedAt: null });
    expect(mockTokenCreate.mock.calls[0][0].data).toMatchObject({
      serviceAccountId: SA_ID, tenantId: TENANT_ID, issuedVia: "TEAM", createdById: ACTOR_ID, scope: "grants:read,vault:status",
    });
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({ action: "SERVICE_ACCOUNT_TOKEN_CREATE", scope: "TEAM", teamId: TEAM_ID, targetId: "tok-new" }),
    );
    expect(mockRateLimiterCheck).toHaveBeenCalledWith(`rl:team_sa_token:${TEAM_ID}:${ACTOR_ID}`);
  });

  it.each([
    ["access-request:create (FR4)", validBody({ scope: ["access-request:create"] })],
    ["an unknown scope", validBody({ scope: ["passwords:read"] })],
    ["an unknown field", { ...validBody(), issuedVia: "TENANT" }],
    ["an empty scope list", validBody({ scope: [] })],
  ])("refuses %s with 400 and writes no token", async (_l, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockTokenCreate).not.toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
  });

  it("refuses without step-up, before the SA pre-read (C8 ordering)", async () => {
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    expect((await post(validBody())).status).toBe(403);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });

  it("answers 404 for an SA out of scope and SA_INACTIVE for an inactive one", async () => {
    mockSaFindFirst.mockResolvedValueOnce(null);
    expect((await post(validBody())).status).toBe(404);
    mockSaFindFirst.mockResolvedValueOnce(saRow({ isActive: false }));
    const { status, json } = await parseResponse(await post(validBody()));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_INACTIVE");
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });

  it("refuses SA_INACTIVE when the SA was deactivated before the lock", async () => {
    mockQueryRaw.mockResolvedValue(lockedRow(false));
    const { status, json } = await parseResponse(await post(validBody()));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_INACTIVE");
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });

  it("answers SA_TEAM_MANAGEMENT_DISABLED when the policy is off", async () => {
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED));
    const { status, json } = await parseResponse(await post(validBody()));
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });

  it("refuses at the slot cap with SA_TOKEN_LIMIT_EXCEEDED", async () => {
    mockTokenCount.mockResolvedValue(5);
    const { status, json } = await parseResponse(await post(validBody()));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_LIMIT_EXCEEDED");
    expect(mockTokenCreate).not.toHaveBeenCalled();
  });

  it("clamps the expiry by the tenant's saTokenMaxExpiryDays", async () => {
    mockSaFindFirst.mockResolvedValue(saRow({ tenant: { saTokenMaxExpiryDays: 7 } }));
    await post(validBody({ expiresAt: new Date(Date.now() + 60 * MS_PER_DAY).toISOString() }));
    const expiresAt = mockTokenCreate.mock.calls[0][0].data.expiresAt as Date;
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 7 * MS_PER_DAY);
  });

  it("answers 429 when rate limited", async () => {
    mockRateLimiterCheck.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await post(validBody())).status).toBe(429);
    expect(mockTokenCreate).not.toHaveBeenCalled();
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
