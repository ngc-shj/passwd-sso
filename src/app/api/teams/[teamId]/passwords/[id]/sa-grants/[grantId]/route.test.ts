import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTeamPermission,
  MockTeamAuthError,
  mockWithTeamTenantRls,
  mockRequireRecentSession,
  mockWriteCheck,
  mockLogAuditInTx,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTeamPermission: vi.fn(),
  MockTeamAuthError: class MockTeamAuthError extends Error {
    status: number;
    constructor(message: string, status = 403) {
      super(message);
      this.name = "TeamAuthError";
      this.status = status;
    }
  },
  mockWithTeamTenantRls: vi.fn(),
  mockRequireRecentSession: vi.fn(),
  mockWriteCheck: vi.fn(),
  mockLogAuditInTx: vi.fn(),
}));

const txMock = {
  $queryRaw: vi.fn(),
  teamMember: { findFirst: vi.fn() },
  serviceAccountEntryGrant: { findFirst: vi.fn(), delete: vi.fn() },
};

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/auth/access/team-auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth/access/team-auth")>("@/lib/auth/access/team-auth");
  return {
    requireTeamPermission: mockRequireTeamPermission,
    activeTeamRole: actual.activeTeamRole,
    hasTeamPermission: actual.hasTeamPermission,
    TeamAuthError: MockTeamAuthError,
  };
});
vi.mock("@/lib/tenant-context", () => ({ withTeamTenantRls: mockWithTeamTenantRls }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({ requireRecentCurrentAuthMethod: mockRequireRecentSession }));
vi.mock("@/lib/security/rate-limiters", () => ({ saGrantWriteLimiter: { check: mockWriteCheck } }));
vi.mock("@/lib/audit/audit", () => ({
  logAuditInTx: mockLogAuditInTx,
  teamAuditBase: vi.fn((_req, userId, teamId) => ({ scope: "TEAM", userId, teamId })),
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (fn: (...args: unknown[]) => unknown) => fn,
}));

import { DELETE } from "./route";

const TEAM = "11111111-1111-4111-8111-111111111111";
const ENTRY = "22222222-2222-4222-8222-222222222222";
const GRANT = "44444444-4444-4444-8444-444444444444";
const USER = "user-1";
const del = (grantId = GRANT) =>
  DELETE(
    createRequest("DELETE", `http://localhost/api/teams/${TEAM}/passwords/${ENTRY}/sa-grants/${grantId}`),
    createParams({ teamId: TEAM, id: ENTRY, grantId }),
  );

describe("DELETE /api/teams/[teamId]/passwords/[id]/sa-grants/[grantId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: USER } });
    mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
    mockRequireRecentSession.mockResolvedValue(null);
    mockWriteCheck.mockResolvedValue({ allowed: true });
    mockWithTeamTenantRls.mockImplementation(async (_t: string, fn: (tenantId: string, tx: unknown) => unknown) => fn("tenant-1", txMock));
    txMock.$queryRaw.mockResolvedValue([{ id: ENTRY }]);
    txMock.teamMember.findFirst.mockResolvedValue({ role: "ADMIN" });
    txMock.serviceAccountEntryGrant.findFirst.mockResolvedValue({
      id: GRANT,
      serviceAccountId: "sa-1",
      recipientKeyFingerprint: "a".repeat(64),
    });
    txMock.serviceAccountEntryGrant.delete.mockResolvedValue({ id: GRANT });
  });

  const expectNoWrite = () => {
    expect(txMock.serviceAccountEntryGrant.delete).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  };

  it("returns 401 without a session and 403 without TEAM_UPDATE, writing nothing", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await del()).status).toBe(401);
    mockAuth.mockResolvedValue({ user: { id: USER } });
    mockRequireTeamPermission.mockRejectedValue(new MockTeamAuthError("FORBIDDEN", 403));
    expect((await del()).status).toBe(403);
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    expectNoWrite();
  });

  it("returns the step-up refusal before the limiter and any write", async () => {
    mockRequireRecentSession.mockResolvedValue(new Response(JSON.stringify({ error: "SESSION_STEP_UP_REQUIRED" }), { status: 403 }));
    expect((await del()).status).toBe(403);
    expect(mockWriteCheck).not.toHaveBeenCalled();
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
  });

  it("returns 429 before the lookup", async () => {
    mockWriteCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
    expect((await del()).status).toBe(429);
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
  });

  it("returns 404 for non-uuid ids without a lookup", async () => {
    expect((await del("nope")).status).toBe(404);
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
  });

  it("returns 404 and writes nothing for a grant that is not this entry's, this team's or this tenant's", async () => {
    txMock.serviceAccountEntryGrant.findFirst.mockResolvedValue(null);
    expect((await del()).status).toBe(404);
    expect(txMock.serviceAccountEntryGrant.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: GRANT, entryId: ENTRY, teamId: TEAM, tenantId: "tenant-1" } }),
    );
    expectNoWrite();
  });

  it("returns 404 and writes nothing when the entry is not this team's, without reading the grant", async () => {
    txMock.$queryRaw.mockResolvedValue([]);
    expect((await del()).status).toBe(404);
    expect(txMock.serviceAccountEntryGrant.findFirst).not.toHaveBeenCalled();
    expectNoWrite();
  });

  it("returns 403 ACTOR_NOT_PERMITTED when the actor lost TEAM_UPDATE under the tx, writing nothing", async () => {
    txMock.teamMember.findFirst.mockResolvedValue({ role: "MEMBER" });
    const res = await del();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("ACTOR_NOT_PERMITTED");
    expectNoWrite();
  });

  it("204 deletes the grant and audits SA_ENTRY_GRANT_REVOKE in the same tx", async () => {
    const res = await del();
    expect(res.status).toBe(204);
    expect(txMock.serviceAccountEntryGrant.delete).toHaveBeenCalledWith(expect.objectContaining({ where: { id: GRANT } }));
    expect(mockLogAuditInTx).toHaveBeenCalledTimes(1);
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      txMock,
      "tenant-1",
      expect.objectContaining({
        scope: "TEAM",
        teamId: TEAM,
        action: "SA_ENTRY_GRANT_REVOKE",
        targetId: ENTRY,
        metadata: { grantId: GRANT, serviceAccountId: "sa-1", fingerprint: "a".repeat(64) },
      }),
    );
  });
});
