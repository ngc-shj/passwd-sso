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
  mockTokenFindFirst,
  mockTokenUpdateMany,
} = vi.hoisted(() => ({
  mockResolveScope: vi.fn(),
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLockTeamWriter: vi.fn<(tx: unknown, req: unknown, params: Record<string, unknown>) => Promise<void>>(async () => undefined),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
  mockLogAuditInTx: vi.fn(),
  mockSaFindFirst: vi.fn(),
  mockTokenFindFirst: vi.fn(),
  mockTokenUpdateMany: vi.fn(),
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
    serviceAccountToken: { findFirst: mockTokenFindFirst, updateMany: mockTokenUpdateMany },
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
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));

import { DELETE } from "@/app/api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId]/route";
import { TeamAuthError } from "@/lib/auth/access/team-auth";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_ID = "22222222-2222-4222-8222-222222222222";
const SA_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const TOKEN_ID = "55555555-5555-4555-8555-555555555555";
const SCOPE = { kind: "team", tenantId: TENANT_ID, teamId: TEAM_ID } as const;
const URL = `http://localhost/api/teams/${TEAM_ID}/service-accounts/${SA_ID}/tokens/${TOKEN_ID}`;
const TOKEN_WHERE = {
  id: TOKEN_ID,
  serviceAccountId: SA_ID,
  serviceAccount: { id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID },
};

const del = () => DELETE(createRequest("DELETE", URL), createParams({ teamId: TEAM_ID, saId: SA_ID, tokenId: TOKEN_ID }));

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: ACTOR_ID } });
  mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
  mockResolveScope.mockResolvedValue({ actorUserId: ACTOR_ID, scope: SCOPE });
  mockRequireRecentSession.mockResolvedValue(null);
  mockLockTeamWriter.mockResolvedValue(undefined);
  mockSaFindFirst.mockResolvedValue({ id: SA_ID, isActive: true });
  mockTokenFindFirst.mockResolvedValue({ id: TOKEN_ID, revokedAt: null });
  mockTokenUpdateMany.mockResolvedValue({ count: 1 });
});

describe("DELETE /api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId]", () => {
  it("revokes under the lock without the policy (D4), with reason MANUAL, audited in-tx", async () => {
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(mockLockTeamWriter.mock.calls[0][2]).toEqual({
      tenantId: TENANT_ID, teamId: TEAM_ID, actorId: ACTOR_ID, requirePolicy: false, requireTeamKey: false,
    });
    expect(mockTokenFindFirst.mock.calls[0][0].where).toEqual(TOKEN_WHERE);
    expect(mockTokenUpdateMany.mock.calls[0][0]).toMatchObject({
      where: { ...TOKEN_WHERE, revokedAt: null },
      data: { revokedReason: "MANUAL", revokedAt: expect.any(Date) },
    });
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({ action: "SERVICE_ACCOUNT_TOKEN_REVOKE", scope: "TEAM", teamId: TEAM_ID, targetId: TOKEN_ID }),
    );
  });

  it("answers 404 for a token of another SA, before step-up (FR3)", async () => {
    mockTokenFindFirst.mockResolvedValue(null);
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    expect((await del()).status).toBe(404);
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockTokenUpdateMany).not.toHaveBeenCalled();
  });

  it("answers 404 for an SA out of the team scope", async () => {
    mockSaFindFirst.mockResolvedValue(null);
    expect((await del()).status).toBe(404);
    expect(mockTokenFindFirst).not.toHaveBeenCalled();
  });

  it("refuses without step-up", async () => {
    mockRequireRecentSession.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    expect((await del()).status).toBe(403);
    expect(mockTokenUpdateMany).not.toHaveBeenCalled();
  });

  it("answers SA_TOKEN_ALREADY_REVOKED after step-up", async () => {
    mockTokenFindFirst.mockResolvedValue({ id: TOKEN_ID, revokedAt: new Date() });
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_ALREADY_REVOKED");
    expect(mockRequireRecentSession).toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
  });

  it("answers SA_TOKEN_ALREADY_REVOKED when the token was revoked before the lock", async () => {
    mockTokenFindFirst.mockResolvedValueOnce({ id: TOKEN_ID, revokedAt: null }).mockResolvedValueOnce({ id: TOKEN_ID, revokedAt: new Date() });
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_ALREADY_REVOKED");
    expect(mockTokenUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses without an audit row when another revoker ended the token under the lock (CAS lost)", async () => {
    mockTokenUpdateMany.mockResolvedValue({ count: 0 });
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(409);
    expect(json.error).toBe("SA_TOKEN_ALREADY_REVOKED");
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it.each([
    ["saId", { saId: "not-a-uuid", tokenId: TOKEN_ID }],
    ["tokenId", { saId: SA_ID, tokenId: "not-a-uuid" }],
  ] as const)("answers 404 for a non-uuid %s, before any read or step-up", async (_l, ids) => {
    const res = await DELETE(createRequest("DELETE", URL), createParams({ teamId: TEAM_ID, ...ids }));
    expect(res.status).toBe(404);
    expect(mockSaFindFirst).not.toHaveBeenCalled();
    expect(mockTokenFindFirst).not.toHaveBeenCalled();
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("answers 403 when the writer lock refuses the actor's team role", async () => {
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.TEAM_ROLE));
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(403);
    expect(json.error).toBe("FORBIDDEN");
    expect(mockTokenUpdateMany).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });
});

describe("authentication and team permission (C2)", () => {
  it("answers 401 without a session, before the team check", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await del()).status).toBe(401);
    expect(mockRequireTeamPermission).not.toHaveBeenCalled();
    expect(mockResolveScope).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-member", 404, "NOT_FOUND"],
    ["a member without TEAM_UPDATE", 403, "FORBIDDEN"],
  ] as const)("answers %s what requireTeamPermission answers (%i)", async (_l, status, code) => {
    mockRequireTeamPermission.mockRejectedValue(new TeamAuthError(code, status));
    expect((await del()).status).toBe(status);
    expect(mockRequireTeamPermission).toHaveBeenCalledWith(ACTOR_ID, TEAM_ID, "team:update", expect.anything());
    expect(mockResolveScope).not.toHaveBeenCalled();
  });

  it("answers 403 when the actor has no active row in the team's tenant (D3)", async () => {
    mockResolveScope.mockResolvedValue(NextResponse.json({ error: "FORBIDDEN" }, { status: 403 }));
    expect((await del()).status).toBe(403);
    expect(mockResolveScope).toHaveBeenCalledWith(ACTOR_ID, TEAM_ID);
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockTokenUpdateMany).not.toHaveBeenCalled();
  });
});
