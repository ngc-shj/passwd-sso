import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { createRequest, parseResponse, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockResolveScope,
  mockWithTenantRls,
  mockLockTeamWriter,
  mockRequireRecentSession,
  mockLogAuditInTx,
  mockFetchUserDisplayMap,
  mockSaFindFirst,
  mockSaUpdate,
  mockSaDelete,
  mockSaCount,
  mockGrantFindMany,
  mockQueryRaw,
  mockExecuteRaw,
} = vi.hoisted(() => ({
  mockResolveScope: vi.fn(),
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLockTeamWriter: vi.fn<(tx: unknown, req: unknown, params: Record<string, unknown>) => Promise<void>>(async () => undefined),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
  mockLogAuditInTx: vi.fn(),
  mockFetchUserDisplayMap: vi.fn(async () => new Map()),
  mockSaFindFirst: vi.fn(),
  mockSaUpdate: vi.fn(),
  mockSaDelete: vi.fn(),
  mockSaCount: vi.fn().mockResolvedValue(0),
  mockGrantFindMany: vi.fn().mockResolvedValue([]),
  mockQueryRaw: vi.fn(),
  mockExecuteRaw: vi.fn().mockResolvedValue(1),
}));

const { mockReadLimiterCheck } = vi.hoisted(() => ({
  mockReadLimiterCheck: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock("@/lib/security/rate-limiters", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/security/rate-limiters")>()),
  teamSaManageReadLimiter: { check: mockReadLimiterCheck, clear: vi.fn() },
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
    serviceAccount: { findFirst: mockSaFindFirst, update: mockSaUpdate, delete: mockSaDelete, count: mockSaCount },
    serviceAccountEntryGrant: { findMany: mockGrantFindMany },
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
vi.mock("@/lib/audit/audit-user-lookup", () => ({ fetchUserDisplayMap: mockFetchUserDisplayMap }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));

import { GET, PUT, DELETE } from "@/app/api/teams/[teamId]/service-accounts/[saId]/route";
import { TeamAuthError } from "@/lib/auth/access/team-auth";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";
import { TeamRotationInProgressError } from "@/lib/team/team-key-rotation-lock";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_ID = "22222222-2222-4222-8222-222222222222";
const SA_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const SCOPE = { kind: "team", tenantId: TENANT_ID, teamId: TEAM_ID } as const;
const URL = `http://localhost/api/teams/${TEAM_ID}/service-accounts/${SA_ID}`;
const params = () => createParams({ teamId: TEAM_ID, saId: SA_ID });

type RowState = { isActive: boolean; deactivatedVia: string | null; footprint: number };

const saRow = (row: Partial<RowState> = {}) => ({
  id: SA_ID,
  name: "ops-backup",
  description: null,
  isActive: row.isActive ?? true,
  teamId: TEAM_ID,
  deactivatedVia: row.deactivatedVia ?? null,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  createdById: ACTOR_ID,
  identityType: "SERVICE_ACCOUNT",
  tenant: { saTokenMaxExpiryDays: null },
  ecdhPublicKey: null,
  ecdhPublicKeyFingerprint: null,
  ecdhPublicKeyRegisteredAt: null,
  _count: { tokens: row.footprint ?? 0, accessRequests: 0, selfServiceAccessRequests: 0 },
});

/** The pre-read, the locked re-read and the footprint read are findFirst; the row lock is $queryRaw. */
function arrangeRow(row: Partial<RowState> = {}, atLock: Partial<RowState> = {}) {
  const locked = { ...row, ...atLock };
  mockSaFindFirst.mockReset().mockResolvedValueOnce(saRow(row)).mockResolvedValue(saRow(locked));
  mockQueryRaw.mockResolvedValue([
    {
      id: SA_ID,
      is_active: locked.isActive ?? true,
      team_id: TEAM_ID,
      deactivated_via: locked.deactivatedVia ?? null,
      ecdh_public_key_fingerprint: null,
      ecdh_public_key_registered_at: null,
    },
  ]);
  mockSaUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...saRow(locked), ...data }));
}

const put = (body: unknown) => PUT(createRequest("PUT", URL, { body }), params());
const del = () => DELETE(createRequest("DELETE", URL), params());

const writerCall = () => mockLockTeamWriter.mock.calls[0]?.[2];
const advisoryKeys = () =>
  mockExecuteRaw.mock.calls.filter((c) => String(c[0]).includes("pg_advisory_xact_lock")).map((c) => c[1]);

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: ACTOR_ID } });
  mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
  mockResolveScope.mockResolvedValue({ actorUserId: ACTOR_ID, scope: SCOPE });
  mockRequireRecentSession.mockResolvedValue(null);
  mockLockTeamWriter.mockResolvedValue(undefined);
  mockSaCount.mockReset().mockResolvedValue(0);
  mockFetchUserDisplayMap.mockResolvedValue(new Map());
  mockReadLimiterCheck.mockResolvedValue({ allowed: true });
});

describe("team SA routes: scope resolution", () => {
  it.each([
    ["GET", () => GET(createRequest("GET", URL), params())],
    ["PUT", () => put({ name: "x" })],
    ["DELETE", () => del()],
  ])("%s answers what the scope resolver answers, before any read", async (_m, call) => {
    mockResolveScope.mockResolvedValue(NextResponse.json({ error: "NOT_FOUND" }, { status: 404 }));
    expect((await call()).status).toBe(404);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
    expect(mockResolveScope).toHaveBeenCalledWith(ACTOR_ID, TEAM_ID);
  });
});

describe("team SA routes: a non-uuid saId", () => {
  const bad = () => createParams({ teamId: TEAM_ID, saId: "not-a-uuid" });
  it.each([
    ["GET", () => GET(createRequest("GET", URL), bad())],
    ["PUT", () => PUT(createRequest("PUT", URL, { body: { isActive: false } }), bad())],
    ["DELETE", () => DELETE(createRequest("DELETE", URL), bad())],
  ])("%s answers 404 before any read, step-up or write", async (_m, call) => {
    expect((await call()).status).toBe(404);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
    expect(mockReadLimiterCheck).not.toHaveBeenCalled();
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockSaDelete).not.toHaveBeenCalled();
  });
});

describe("GET /api/teams/[teamId]/service-accounts/[saId]", () => {
  it("reads the SA in the team scope and returns the C6 view", async () => {
    mockSaFindFirst.mockResolvedValue(saRow({ footprint: 1, isActive: false, deactivatedVia: "TEAM" }));
    mockFetchUserDisplayMap.mockResolvedValue(new Map([[ACTOR_ID, { id: ACTOR_ID, name: "Alice", email: "a@x", image: null }]]));

    const { status, json } = await parseResponse(await GET(createRequest("GET", URL), params()));

    expect(status).toBe(200);
    expect(mockSaFindFirst.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID });
    expect(json).toMatchObject({
      id: SA_ID,
      hasTenantFootprint: true,
      deactivatedVia: "TEAM",
      resumableGrantCount: 0,
      createdBy: { name: "Alice" },
    });
    expect(json).not.toHaveProperty("createdById");
    expect(json).not.toHaveProperty("_count");
  });

  it("spends the manage list's read budget, keyed by team and actor", async () => {
    mockSaFindFirst.mockResolvedValue(saRow());
    expect((await GET(createRequest("GET", URL), params())).status).toBe(200);
    expect(mockReadLimiterCheck).toHaveBeenCalledWith(`rl:team_sa_manage_read:${TEAM_ID}:${ACTOR_ID}`);
  });

  it("answers 429 when rate limited, before any read", async () => {
    mockReadLimiterCheck.mockResolvedValueOnce({ allowed: false, retryAfterMs: 1000 });
    expect((await GET(createRequest("GET", URL), params())).status).toBe(429);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
  });

  it("answers createdBy null when the creator's user row is gone", async () => {
    mockSaFindFirst.mockResolvedValue(saRow());
    const { json } = await parseResponse(await GET(createRequest("GET", URL), params()));
    expect(json.createdBy).toBeNull();
  });

  it("answers 404 for an SA of another team, an unbound one or a missing one (FR3)", async () => {
    mockSaFindFirst.mockResolvedValue(null);
    expect((await GET(createRequest("GET", URL), params())).status).toBe(404);
  });
});

describe("PUT /api/teams/[teamId]/service-accounts/[saId]", () => {
  it("answers 404 for an SA out of scope before step-up (C8 ordering)", async () => {
    mockSaFindFirst.mockResolvedValue(null);
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    expect((await put({ name: "x" })).status).toBe(404);
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("refuses without step-up and writes nothing", async () => {
    arrangeRow();
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    const { status, json } = await parseResponse(await put({ name: "x" }));
    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
  });

  it.each([
    ["a supplied teamId", { teamId: TEAM_ID }],
    ["an unknown field", { name: "x", tenantId: TENANT_ID }],
  ])("refuses %s with 400 (strict schema, I3)", async (_l, body) => {
    arrangeRow();
    expect((await put(body)).status).toBe(400);
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("refuses an empty body with 400, writing and auditing nothing", async () => {
    arrangeRow();
    expect((await put({})).status).toBe(400);
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it("edits under the policy-gated lock and audits in the transaction with team scope", async () => {
    arrangeRow();
    const { status, json } = await parseResponse(await put({ name: "renamed" }));
    expect(status).toBe(200);
    expect(json.name).toBe("renamed");
    expect(writerCall()).toEqual({
      tenantId: TENANT_ID, teamId: TEAM_ID, actorId: ACTOR_ID, requirePolicy: true, requireTeamKey: false,
    });
    expect(mockSaUpdate.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID });
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({ action: "SERVICE_ACCOUNT_UPDATE", scope: "TEAM", teamId: TEAM_ID, targetId: SA_ID }),
    );
  });

  it("deactivates without the policy and stamps TEAM", async () => {
    arrangeRow();
    expect((await put({ isActive: false })).status).toBe(200);
    expect(writerCall()).toMatchObject({ requirePolicy: false, requireTeamKey: false });
    expect(mockSaUpdate.mock.calls[0][0].data).toEqual({ isActive: false, deactivatedVia: "TEAM" });
  });

  it("treats a deactivation carrying unchanged fields as a deactivation", async () => {
    arrangeRow();
    expect((await put({ isActive: false, name: "ops-backup", description: null })).status).toBe(200);
    expect(writerCall()).toMatchObject({ requirePolicy: false });
  });

  it("gates a deactivation that also renames by the policy (an edit)", async () => {
    arrangeRow();
    expect((await put({ isActive: false, name: "other" })).status).toBe(200);
    expect(writerCall()).toMatchObject({ requirePolicy: true });
    expect(mockSaUpdate.mock.calls[0][0].data).toEqual({ name: "other", isActive: false, deactivatedVia: "TEAM" });
  });

  it("leaves the source of an inactive SA alone on a team isActive: false (no laundering)", async () => {
    arrangeRow({ isActive: false, deactivatedVia: "TENANT" });
    expect((await put({ isActive: false, name: "other" })).status).toBe(200);
    expect(mockSaUpdate.mock.calls[0][0].data).toEqual({ name: "other", isActive: false });
  });

  it("answers SA_TEAM_MANAGEMENT_DISABLED when the policy is off, writing nothing", async () => {
    arrangeRow();
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED));
    const { status, json } = await parseResponse(await put({ name: "x" }));
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it.each([TEAM_SA_WRITER_REFUSAL.TEAM_ROLE, TEAM_SA_WRITER_REFUSAL.TENANT_AUTHORITY])(
    "answers 403 FORBIDDEN when the writer lock refuses (%s)",
    async (reason) => {
      arrangeRow();
      mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(reason));
      const { status, json } = await parseResponse(await put({ isActive: false }));
      expect(status).toBe(403);
      expect(json.error).toBe("FORBIDDEN");
      expect(mockSaUpdate).not.toHaveBeenCalled();
    },
  );

  it("answers TEAM_BUSY when a bounded lock wait runs out", async () => {
    arrangeRow();
    mockLockTeamWriter.mockRejectedValue(new TeamRotationInProgressError());
    const res = await put({ isActive: false });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("TEAM_BUSY");
    expect(res.headers.get("Retry-After")).not.toBeNull();
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("refuses with SA_STATE_CHANGED when the class changed under the lock", async () => {
    // Pre-read: active, so a pure deactivation without the policy; at the lock it is already inactive.
    arrangeRow({ isActive: true }, { isActive: false });
    const { status, json } = await parseResponse(await put({ isActive: false }));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_STATE_CHANGED");
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  describe("reactivate (D1, D5, caps)", () => {
    it("reactivates a TEAM-deactivated SA with no footprint under both cap locks, tenant first", async () => {
      arrangeRow({ isActive: false, deactivatedVia: "TEAM" });
      expect((await put({ isActive: true })).status).toBe(200);
      expect(writerCall()).toMatchObject({ requirePolicy: true });
      expect(advisoryKeys()).toEqual([TENANT_ID, `team-sa-cap:${TEAM_ID}`]);
      expect(mockSaCount.mock.calls.map((c) => c[0].where)).toEqual([
        { tenantId: TENANT_ID, isActive: true, id: { not: SA_ID } },
        { tenantId: TENANT_ID, teamId: TEAM_ID, isActive: true, id: { not: SA_ID } },
      ]);
      expect(mockSaUpdate.mock.calls[0][0].data).toEqual({ isActive: true });
    });

    it.each(["TENANT", "CONTAINMENT", null])(
      "refuses SA_TENANT_DEACTIVATED when the source is %s",
      async (source) => {
        arrangeRow({ isActive: false, deactivatedVia: source });
        const { status, json } = await parseResponse(await put({ isActive: true }));
        expect(status).toBe(403);
        expect(json.error).toBe("SA_TENANT_DEACTIVATED");
        expect(mockSaUpdate).not.toHaveBeenCalled();
      },
    );

    it("refuses SA_TENANT_FOOTPRINT when the SA has a TENANT token or access request", async () => {
      arrangeRow({ isActive: false, deactivatedVia: "TEAM", footprint: 1 });
      const { status, json } = await parseResponse(await put({ isActive: true }));
      expect(status).toBe(403);
      expect(json.error).toBe("SA_TENANT_FOOTPRINT");
      // The footprint counts TENANT tokens of any state and every access request.
      const footprintRead = mockSaFindFirst.mock.calls.find((c) => c[0].select?._count);
      expect(footprintRead?.[0].select._count.select).toEqual({
        tokens: { where: { issuedVia: "TENANT" } },
        accessRequests: true,
        selfServiceAccessRequests: true,
      });
      expect(mockSaUpdate).not.toHaveBeenCalled();
    });

    it("refuses at the team cap with SA_LIMIT_EXCEEDED", async () => {
      arrangeRow({ isActive: false, deactivatedVia: "TEAM" });
      mockSaCount.mockResolvedValueOnce(0).mockResolvedValueOnce(10);
      const { status, json } = await parseResponse(await put({ isActive: true }));
      expect(status).toBe(409);
      expect(json.error).toBe("SA_LIMIT_EXCEEDED");
      expect(mockSaUpdate).not.toHaveBeenCalled();
    });

    it("answers SA_TEAM_MANAGEMENT_DISABLED when the policy is off", async () => {
      arrangeRow({ isActive: false, deactivatedVia: "TEAM" });
      mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED));
      expect((await put({ isActive: true })).status).toBe(403);
      expect(mockSaUpdate).not.toHaveBeenCalled();
    });
  });

  it("answers SA_NAME_CONFLICT on a tenant-wide name clash", async () => {
    arrangeRow();
    const { Prisma } = await import("@prisma/client");
    mockSaUpdate.mockRejectedValue(new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "7" }));
    const { status, json } = await parseResponse(await put({ name: "taken" }));
    expect(status).toBe(409);
    expect(json.error).toBe("SA_NAME_CONFLICT");
  });
});

describe("DELETE /api/teams/[teamId]/service-accounts/[saId]", () => {
  it("answers 404 before step-up for an SA out of scope", async () => {
    mockSaFindFirst.mockResolvedValue(null);
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    expect((await del()).status).toBe(404);
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("refuses without step-up", async () => {
    arrangeRow();
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    expect((await del()).status).toBe(403);
    expect(mockSaDelete).not.toHaveBeenCalled();
  });

  it("deletes an SA with no footprint under the policy-gated lock, after the row lock", async () => {
    arrangeRow();
    expect((await del()).status).toBe(200);
    expect(writerCall()).toMatchObject({ requirePolicy: true, requireTeamKey: false });
    expect(String(mockQueryRaw.mock.calls[0][0].join("?"))).toContain("FOR UPDATE");
    expect(mockSaDelete.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID });
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({ action: "SERVICE_ACCOUNT_DELETE", scope: "TEAM", teamId: TEAM_ID }),
    );
  });

  it("refuses SA_TENANT_FOOTPRINT and deletes nothing", async () => {
    arrangeRow({ footprint: 2 });
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TENANT_FOOTPRINT");
    expect(mockSaDelete).not.toHaveBeenCalled();
  });

  it("answers SA_TEAM_MANAGEMENT_DISABLED when the policy is off", async () => {
    arrangeRow();
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED));
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
    expect(mockSaDelete).not.toHaveBeenCalled();
  });

  it("answers 404 when the row is gone at the lock", async () => {
    arrangeRow();
    mockQueryRaw.mockResolvedValue([]);
    expect((await del()).status).toBe(404);
    expect(mockSaDelete).not.toHaveBeenCalled();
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
