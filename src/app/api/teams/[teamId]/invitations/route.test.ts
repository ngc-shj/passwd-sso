import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const { mockAuth, mockPrismaTeamInvitation, mockPrismaUser, mockPrismaTeam, mockPrismaTeamMember, mockRequireTeamPermission, TeamAuthError, mockWithTeamTenantRls, mockWithBypassRls, mockLogAuditAsync, mockLogAuditInTx, txSentinel } = vi.hoisted(() => {
  const _txSentinel: { current: unknown } = { current: null };
  class _TeamAuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "TeamAuthError";
      this.status = status;
    }
  }
  return {
    mockAuth: vi.fn(),
    mockPrismaTeamInvitation: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    mockPrismaUser: { findUnique: vi.fn(), findMany: vi.fn() },
    mockPrismaTeam: { findUnique: vi.fn() },
    mockPrismaTeamMember: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
    mockRequireTeamPermission: vi.fn(),
    TeamAuthError: _TeamAuthError,
    // The issuing transaction runs as fn(tenantId, tx); tx delegates to the
    // prisma mock but is a distinct object, so an audit written through the
    // transaction is told apart from one written on the module client.
    mockWithTeamTenantRls: vi.fn(async (_teamId: string, fn: (tenantId: string, tx: unknown) => unknown) => {
      const prisma = (await import("@/lib/prisma")).prisma;
      _txSentinel.current = Object.create(prisma);
      return fn("tenant-1", _txSentinel.current);
    }),
    mockLogAuditAsync: vi.fn(),
    mockLogAuditInTx: vi.fn(),
    txSentinel: _txSentinel,
    mockWithBypassRls: vi.fn(async (prisma: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  };
});

vi.mock("@/auth", () => ({ auth: mockAuth }));
const { mockRequireRecentSession } = vi.hoisted(() => ({ mockRequireRecentSession: vi.fn() }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    teamInvitation: mockPrismaTeamInvitation,
    user: mockPrismaUser,
    team: mockPrismaTeam,
    teamMember: mockPrismaTeamMember,
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    $executeRaw: mockExecuteRaw,
  },
}));
vi.mock("@/lib/auth/access/team-auth", async () => ({
  requireTeamPermission: mockRequireTeamPermission,
  // The real role → permission table: POST re-checks the inviter's role under the lock.
  hasTeamPermission: (await vi.importActual<typeof import("@/lib/auth/access/team-auth")>("@/lib/auth/access/team-auth")).hasTeamPermission,
  activeTeamAdmission: (await vi.importActual<typeof import("@/lib/auth/access/team-auth")>("@/lib/auth/access/team-auth")).activeTeamAdmission,
  TeamAuthError,
}));
const { mockLockTenantRows } = vi.hoisted(() => ({ mockLockTenantRows: vi.fn() }));
const { mockExecuteRaw } = vi.hoisted(() => ({ mockExecuteRaw: vi.fn() }));
const { mockLockTeamsAgainstRotation } = vi.hoisted(() => ({ mockLockTeamsAgainstRotation: vi.fn() }));
vi.mock("@/lib/team/team-key-rotation-lock", async (importOriginal) => ({
  ...(await importOriginal()) as Record<string, unknown>,
  lockTeamsAgainstRotation: mockLockTeamsAgainstRotation,
}));
vi.mock("@/lib/team/tenant-row-lock", async (importOriginal) => ({
  ...(await importOriginal()) as Record<string, unknown>,
  lockTenantRows: mockLockTenantRows,
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAuditAsync,
  logAuditInTx: mockLogAuditInTx,
  teamAuditBase: vi.fn((_, userId, teamId) => ({ scope: "TEAM", userId, teamId })),
}));
vi.mock("@/lib/tenant-context", () => ({
  withTeamTenantRls: mockWithTeamTenantRls,
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withBypassRls: mockWithBypassRls,
}));

import { GET, POST } from "./route";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { TEAM_ROLE, INVITATION_STATUS } from "@/lib/constants";

const TEAM_ID = "team-123";
const now = new Date("2025-01-01T00:00:00Z");
// A pending invitation that has not expired yet, whatever the wall clock.
const FUTURE = new Date("2999-01-01T00:00:00Z");

describe("GET /api/teams/[teamId]/invitations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: "test-user-id" } });
    mockRequireTeamPermission.mockResolvedValue({ role: TEAM_ROLE.ADMIN });
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(401);
  });

  it("returns 403 when lacking invite permission", async () => {
    mockRequireTeamPermission.mockRejectedValue(new TeamAuthError("FORBIDDEN", 403));
    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(403);
  });

  it("returns list of pending invitations", async () => {
    mockPrismaTeamInvitation.findMany.mockResolvedValue([
      {
        id: "inv-1",
        email: "user@test.com",
        role: TEAM_ROLE.MEMBER,
        tokenHash: "a".repeat(64),
        status: INVITATION_STATUS.PENDING,
        expiresAt: now,
        createdAt: now,
        invitedById: "u1",
      },
    ]);
    mockPrismaUser.findMany.mockResolvedValue([{ id: "u1", name: "Admin", email: "admin@test.com", image: null }]);

    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json).toHaveLength(1);
    expect(json[0].email).toBe("user@test.com");
    // An explicit key set: neither the token nor its digest is listed.
    expect(Object.keys(json[0]).sort()).toEqual(["createdAt", "email", "expiresAt", "id", "invitedBy", "role", "status"]);
    expect(json[0].invitedBy).toEqual({ id: "u1", name: "Admin", email: "admin@test.com" });
    expect(mockWithBypassRls).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP,
    );
  });

  it("lists an invitation whose inviter's users row does not come back, with an id-only inviter, and reads no user relation in the tenant context", async () => {
    mockPrismaTeamInvitation.findMany.mockResolvedValue([
      {
        id: "inv-1",
        email: "user@test.com",
        role: TEAM_ROLE.MEMBER,
        tokenHash: "a".repeat(64),
        status: INVITATION_STATUS.PENDING,
        expiresAt: now,
        createdAt: now,
        invitedById: "u-departed",
      },
    ]);
    mockPrismaUser.findMany.mockResolvedValue([]);

    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json[0].invitedBy).toEqual({ id: "u-departed", name: null, email: null });
    expect(mockPrismaTeamInvitation.findMany.mock.calls[0][0]).not.toHaveProperty("include");
  });
});

const ACTOR_ADMITTED_AT = new Date("2026-03-01T00:00:00.000Z");

describe("POST /api/teams/[teamId]/invitations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRecentSession.mockResolvedValue(null);
    mockAuth.mockResolvedValue({ user: { id: "test-user-id" } });
    mockRequireTeamPermission.mockResolvedValue({ role: TEAM_ROLE.ADMIN });
    mockPrismaUser.findMany.mockResolvedValue([]);
    mockPrismaTeam.findUnique.mockResolvedValue({ name: "Team", tenantId: "tenant-1" });
    mockPrismaTeamMember.findMany.mockResolvedValue([]);
    mockPrismaTeamInvitation.findMany.mockResolvedValue([]);
    mockPrismaTeamInvitation.updateMany.mockResolvedValue({ count: 0 });
    mockLockTenantRows.mockResolvedValue(new Map());
    // The inviter's membership, re-read under their tenant row: an active ADMIN.
    mockPrismaTeamMember.findFirst.mockResolvedValue({ role: TEAM_ROLE.ADMIN, admittedAt: ACTOR_ADMITTED_AT, createdAt: ACTOR_ADMITTED_AT });
    mockLockTeamsAgainstRotation.mockResolvedValue(undefined);
    mockLogAuditInTx.mockResolvedValue(undefined);
  });

  it("refuses a stale session with 403 and issues no invitation", async () => {
    mockRequireRecentSession.mockResolvedValue(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, { body: { email: "new@test.com", role: "MEMBER" } }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
    expect(mockLogAuditAsync).not.toHaveBeenCalled();
  });

  it("answers a caller without the invite permission FORBIDDEN without asking for step-up", async () => {
    mockRequireTeamPermission.mockRejectedValue(new TeamAuthError("FORBIDDEN", 403));
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, { body: { email: "new@test.com", role: "MEMBER" } }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("FORBIDDEN");
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(401);
  });

  it("returns 400 on invalid body", async () => {
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "invalid" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(400);
  });

  it("returns 409 when user is already a member", async () => {
    mockPrismaUser.findMany.mockResolvedValue([{ id: "existing-user" }]);
    mockPrismaTeamMember.findMany.mockResolvedValue([{ deactivatedAt: null, scimManaged: false, deactivatedByTenant: false }]);

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "existing@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe("ALREADY_A_MEMBER");
  });

  it("blocks re-inviting a guest member found via bypass user lookup", async () => {
    mockPrismaUser.findMany.mockResolvedValue([{ id: "guest-user" }]);
    mockPrismaTeamMember.findMany.mockResolvedValue([{ deactivatedAt: null, scimManaged: false, deactivatedByTenant: false }]);

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "guest@test.com", role: TEAM_ROLE.ADMIN },
      }),
      createParams({ teamId: TEAM_ID }),
    );

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe("ALREADY_A_MEMBER");
    expect(mockWithBypassRls).toHaveBeenCalledTimes(1);
    expect(mockPrismaUser.findMany).toHaveBeenCalledWith({
      where: { email: { in: ["guest@test.com"], mode: "insensitive" } },
      select: { id: true },
    });
    expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
  });

  it("returns 409 when invitation already pending", async () => {
    mockPrismaTeamInvitation.findMany.mockResolvedValue([{ id: "existing-inv", createdAt: now, expiresAt: FUTURE }]);

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "pending@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe("INVITATION_ALREADY_SENT");
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
    expect(mockLogAuditAsync).not.toHaveBeenCalled();
  });

  it("returns 409 TEAM_BUSY with Retry-After when the team row lock wait times out", async () => {
    const { TeamRotationInProgressError } = await vi.importActual<typeof import("@/lib/team/team-key-rotation-lock")>("@/lib/team/team-key-rotation-lock");
    mockLockTeamsAgainstRotation.mockRejectedValue(new TeamRotationInProgressError());

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("TEAM_BUSY");
    expect(res.headers.get("Retry-After")).toBe("3");
    expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
  });

  it("returns 409 CONFLICT without Retry-After when the tenant row lock wait times out", async () => {
    const { TenantMemberLockTimeoutError } = await vi.importActual<typeof import("@/lib/team/tenant-row-lock")>("@/lib/team/tenant-row-lock");
    mockLockTenantRows.mockRejectedValue(new TenantMemberLockTimeoutError());

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("CONFLICT");
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
  });

  it("creates invitation successfully (201)", async () => {
    mockPrismaTeamInvitation.create.mockResolvedValue({
      id: "new-inv",
      email: "new@test.com",
      role: TEAM_ROLE.MEMBER,
      tokenHash: "a".repeat(64),
      expiresAt: now,
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(201);
    expect(json.email).toBe("new@test.com");
    expect(json.token).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(json).sort()).toEqual(["createdAt", "email", "expiresAt", "id", "role", "token"]);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(mockLogAuditInTx).toHaveBeenCalledTimes(1);
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      txSentinel.current,
      "tenant-1",
      expect.objectContaining({
        action: "TEAM_MEMBER_INVITE",
        targetType: "TeamInvitation",
        targetId: "new-inv",
        metadata: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
      }),
    );
    expect(mockLogAuditAsync).not.toHaveBeenCalled();
  });

  it("propagates a failing in-transaction audit instead of mapping it to a 4xx", async () => {
    mockPrismaTeamInvitation.create.mockResolvedValue({
      id: "new-inv",
      email: "new@test.com",
      role: TEAM_ROLE.MEMBER,
      tokenHash: "a".repeat(64),
      expiresAt: now,
      createdAt: now,
    });
    mockLogAuditInTx.mockRejectedValue(new Error("audit_outbox insert failed"));

    await expect(
      POST(
        createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
          body: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
        }),
        createParams({ teamId: TEAM_ID }),
      ),
    ).rejects.toThrow("audit_outbox insert failed");
  });

  it("stores only the digest of the token it returns", async () => {
    mockPrismaTeamInvitation.create.mockResolvedValue({
      id: "new-inv",
      email: "new@test.com",
      role: TEAM_ROLE.MEMBER,
      tokenHash: "a".repeat(64),
      expiresAt: now,
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, {
        body: { email: "new@test.com", role: TEAM_ROLE.MEMBER },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    const { token } = await res.json();
    const { data } = mockPrismaTeamInvitation.create.mock.calls[0][0];
    expect(data).not.toHaveProperty("token");
    expect(data.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
  });
  describe("re-invitation after a tenant departure", () => {
    const invite = (email = "left@test.com") =>
      POST(
        createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, { body: { email, role: TEAM_ROLE.MEMBER } }),
        createParams({ teamId: TEAM_ID }),
      );
    const departed = (deactivatedAt: Date) =>
      new Map([["left-user", { hasRow: true, deactivatedAt, departedAt: null }]]);

    beforeEach(() => {
      mockPrismaUser.findMany.mockResolvedValue([{ id: "left-user" }]);
      mockPrismaTeamInvitation.create.mockResolvedValue({ id: "new-inv", email: "left@test.com", role: TEAM_ROLE.MEMBER, tokenHash: "a".repeat(64), expiresAt: now, createdAt: now });
    });

    it("expires a pending invitation issued before the invitee left and issues a new one", async () => {
      mockPrismaTeamInvitation.findMany.mockResolvedValue([{ id: "stale-inv", createdAt: now, expiresAt: FUTURE }]);
      mockLockTenantRows.mockResolvedValue(departed(new Date(now.getTime() + 1)));

      const res = await invite();

      expect(res.status).toBe(201);
      expect(mockPrismaTeamInvitation.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["stale-inv"] }, status: INVITATION_STATUS.PENDING },
        data: { status: INVITATION_STATUS.EXPIRED },
      });
      expect(mockPrismaTeamInvitation.create).toHaveBeenCalledOnce();
    });

    it("treats a pending invitation issued at the instant of the departure as stale", async () => {
      mockPrismaTeamInvitation.findMany.mockResolvedValue([{ id: "stale-inv", createdAt: now, expiresAt: FUTURE }]);
      mockLockTenantRows.mockResolvedValue(departed(now));

      expect((await invite()).status).toBe(201);
    });

    it("keeps refusing a pending invitation issued after the departure", async () => {
      mockPrismaTeamInvitation.findMany.mockResolvedValue([{ id: "live-inv", createdAt: now, expiresAt: FUTURE }]);
      mockLockTenantRows.mockResolvedValue(departed(new Date(now.getTime() - 1)));

      const res = await invite();

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("INVITATION_ALREADY_SENT");
      expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
    });

    it("re-invites a SCIM-managed membership the tenant departure ended", async () => {
      mockPrismaTeamMember.findMany.mockResolvedValue([{ deactivatedAt: now, scimManaged: true, deactivatedByTenant: true }]);

      expect((await invite()).status).toBe(201);
    });

    it("still refuses a SCIM-managed membership the IdP's group removal ended", async () => {
      mockPrismaTeamMember.findMany.mockResolvedValue([{ deactivatedAt: now, scimManaged: true, deactivatedByTenant: false }]);

      const res = await invite();

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("SCIM_MANAGED_MEMBER");
    });

    it("refuses SCIM_APPROVAL_PENDING for a pending member, ahead of SCIM_MANAGED_MEMBER (a pending row is always scimManaged too)", async () => {
      mockPrismaTeamMember.findMany.mockResolvedValue([
        { deactivatedAt: now, scimManaged: true, deactivatedByTenant: false, scimApprovalPending: true },
      ]);

      const res = await invite();

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("SCIM_APPROVAL_PENDING");
    });

    it("refuses, issuing nothing, when the inviter's membership ended after the permission check", async () => {
      // A departure committed between requireTeamPermission and the lock: an
      // invitation stamped now would read as issued after that departure.
      mockPrismaTeamMember.findFirst.mockResolvedValue(null);

      const res = await invite();

      expect(res.status).toBe(403);
      expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
      expect(mockLogAuditAsync).not.toHaveBeenCalled();
      expect(mockPrismaTeamMember.findFirst).toHaveBeenCalledWith({
        where: { teamId: TEAM_ID, userId: "test-user-id", deactivatedAt: null },
        select: { role: true, admittedAt: true, createdAt: true },
      });
      expect(mockLockTenantRows.mock.invocationCallOrder[0]).toBeLessThan(mockPrismaTeamMember.findFirst.mock.invocationCallOrder[0]);
    });

    it("re-reads the inviter's role after the tenant rows and then the team are locked", async () => {
      const res = await invite();

      expect(res.status).toBe(201);
      expect(mockLockTeamsAgainstRotation).toHaveBeenCalledWith(expect.anything(), [TEAM_ID], expect.anything());
      const [tenantLock] = mockLockTenantRows.mock.invocationCallOrder;
      const [teamLock] = mockLockTeamsAgainstRotation.mock.invocationCallOrder;
      const [roleRead] = mockPrismaTeamMember.findFirst.mock.invocationCallOrder;
      expect(tenantLock).toBeLessThan(teamLock);
      expect(teamLock).toBeLessThan(roleRead);
    });

    it("serializes issuance per (team, address) after the team lock and before the pending read", async () => {
      const res = await invite("New@Test.com");

      expect(res.status).toBe(201);
      expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
      // Tagged-template call: the key is the first interpolated value.
      expect(mockExecuteRaw.mock.calls[0][1]).toBe(`team-invitation:${TEAM_ID}:new@test.com`);
      const [addressLock] = mockExecuteRaw.mock.invocationCallOrder;
      expect(mockLockTeamsAgainstRotation.mock.invocationCallOrder[0]).toBeLessThan(addressLock);
      // The pending-invitation read is the invitation findMany inside the tx (the
      // outer GET-style read is not made by POST), so it must follow the lock.
      expect(addressLock).toBeLessThan(mockPrismaTeamInvitation.findMany.mock.invocationCallOrder[0]);
      expect(addressLock).toBeLessThan(mockPrismaTeamInvitation.create.mock.invocationCallOrder[0]);
    });

    it("refuses when the inviter's role no longer allows inviting", async () => {
      mockPrismaTeamMember.findFirst.mockResolvedValue({ role: TEAM_ROLE.VIEWER, admittedAt: ACTOR_ADMITTED_AT, createdAt: ACTOR_ADMITTED_AT });

      expect((await invite()).status).toBe(403);
      expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
    });

    describe("an inviter who left the tenant, judged against their admission to the team", () => {
      const actorRow = (deactivatedAt: Date | null, departedAt: Date | null = null) =>
        new Map([["test-user-id", { hasRow: true, role: null, deactivatedAt, departedAt }]]);
      const after = (ms: number) => new Date(ACTOR_ADMITTED_AT.getTime() + ms);

      beforeEach(() => {
        mockPrismaTeamInvitation.create.mockResolvedValue({ id: "new-inv", email: "new@test.com", role: TEAM_ROLE.MEMBER, tokenHash: "a".repeat(64), expiresAt: now, createdAt: now });
      });

      it("refuses an ADMIN inviter whose tenant row departed after their admission", async () => {
        mockLockTenantRows.mockResolvedValue(actorRow(after(1)));

        const res = await invite("new@test.com");

        expect(res.status).toBe(403);
        expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
      });

      it("refuses when the departure equals the admission", async () => {
        mockLockTenantRows.mockResolvedValue(actorRow(ACTOR_ADMITTED_AT));
        expect((await invite("new@test.com")).status).toBe(403);
        expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
      });

      it("allows a guest inviter with no tenant row", async () => {
        mockLockTenantRows.mockResolvedValue(new Map());
        expect((await invite("new@test.com")).status).toBe(201);
      });

      it("allows an inviter whose tenant row is active", async () => {
        mockLockTenantRows.mockResolvedValue(actorRow(null));
        expect((await invite("new@test.com")).status).toBe(201);
      });

      it("allows an inviter re-admitted after their departure", async () => {
        mockLockTenantRows.mockResolvedValue(actorRow(after(-1000)));
        expect((await invite("new@test.com")).status).toBe(201);
      });

      it("allows an inviter re-provisioned active whose old departure record predates their membership", async () => {
        mockLockTenantRows.mockResolvedValue(actorRow(null, after(-1000)));
        expect((await invite("new@test.com")).status).toBe(201);
      });
    });

    it("locks the inviter's and every case variant's tenant row before issuing", async () => {
      mockPrismaUser.findMany.mockResolvedValue([{ id: "left-user" }, { id: "left-user-upper" }]);

      await invite("Left@Test.com");

      expect(mockLockTenantRows).toHaveBeenCalledWith(
        expect.anything(), "tenant-1", ["test-user-id", "left-user", "left-user-upper"], "share", expect.anything(),
      );
      expect(mockLockTenantRows.mock.invocationCallOrder[0]).toBeLessThan(mockPrismaTeamInvitation.create.mock.invocationCallOrder[0]);
    });
  });

  describe("expired PENDING invitations", () => {
    const clock = new Date("2026-06-01T00:00:00Z");
    const invite = () =>
      POST(
        createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/invitations`, { body: { email: "pending@test.com", role: TEAM_ROLE.MEMBER } }),
        createParams({ teamId: TEAM_ID }),
      );

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(clock);
      mockPrismaTeamInvitation.create.mockResolvedValue({ id: "new-inv", email: "pending@test.com", role: TEAM_ROLE.MEMBER, tokenHash: "a".repeat(64), expiresAt: now, createdAt: now });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("issues a new invitation and flips the row when the only PENDING one has expired", async () => {
      mockPrismaTeamInvitation.findMany.mockResolvedValue([
        { id: "expired-inv", createdAt: now, expiresAt: new Date(clock.getTime() - 1) },
      ]);

      const res = await invite();

      expect(res.status).toBe(201);
      expect(mockPrismaTeamInvitation.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["expired-inv"] }, status: INVITATION_STATUS.PENDING },
        data: { status: INVITATION_STATUS.EXPIRED },
      });
      expect(mockPrismaTeamInvitation.create).toHaveBeenCalledOnce();
    });

    it("treats a PENDING invitation expiring at the current instant as still live, as accept does", async () => {
      mockPrismaTeamInvitation.findMany.mockResolvedValue([
        { id: "boundary-inv", createdAt: now, expiresAt: new Date(clock.getTime()) },
      ]);

      const res = await invite();

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("INVITATION_ALREADY_SENT");
      expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
    });

    it("refuses with ALREADY_SENT when a live PENDING invitation sits beside an expired one", async () => {
      mockPrismaTeamInvitation.findMany.mockResolvedValue([
        { id: "expired-inv", createdAt: now, expiresAt: new Date(clock.getTime() - 1) },
        { id: "live-inv", createdAt: now, expiresAt: new Date(clock.getTime() + 1) },
      ]);

      const res = await invite();

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("INVITATION_ALREADY_SENT");
      expect(mockPrismaTeamInvitation.create).not.toHaveBeenCalled();
    });
  });
});
