import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const { mockAuth, mockPrismaGrant, mockPrismaUser, mockSendEmail, mockWithBypassRls } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPrismaGrant: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  mockPrismaUser: { findUnique: vi.fn() },
  mockSendEmail: vi.fn(),
  mockWithBypassRls: vi.fn(async (prisma: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
const { mockRequireRecentSession, mockLimiterCheck } = vi.hoisted(() => ({
  mockRequireRecentSession: vi.fn(),
  mockLimiterCheck: vi.fn(),
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { emergencyAccessGrant: mockPrismaGrant, user: mockPrismaUser },
}));
vi.mock("@/lib/email", () => ({ sendEmail: mockSendEmail }));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: vi.fn(),
  extractRequestMeta: () => ({ ip: null, userAgent: null }),
  personalAuditBase: vi.fn((_, userId) => ({ scope: "PERSONAL", userId })),
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({ check: mockLimiterCheck }),
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withBypassRls: mockWithBypassRls,
}));

import { POST } from "./route";
import { EA_STATUS } from "@/lib/constants";

describe("POST /api/emergency-access/[id]/request", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRecentSession.mockResolvedValue(null);
    mockLimiterCheck.mockResolvedValue({ allowed: true });
    mockAuth.mockResolvedValue({ user: { id: "grantee-1" } });
    mockPrismaGrant.findUnique.mockResolvedValue({
      id: "grant-1",
      ownerId: "owner-1",
      granteeId: "grantee-1",
      waitDays: 7,
    });
    mockPrismaGrant.updateMany.mockResolvedValue({ count: 1 });
    mockPrismaUser.findUnique.mockImplementation(({ where }: { where: { id: string } }) => {
      if (where.id === "owner-1") return Promise.resolve({ email: "owner@test.com", name: "Owner Name" });
      if (where.id === "grantee-1") return Promise.resolve({ email: "grantee@test.com", name: "Grantee Name" });
      return Promise.resolve(null);
    });
  });

  it("refuses a stale session with 403 and starts no wait period", async () => {
    mockRequireRecentSession.mockResolvedValue(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/request"),
      createParams({ id: "grant-1" }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockLimiterCheck).not.toHaveBeenCalled();
    expect(mockPrismaGrant.updateMany).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/request"),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(401);
  });

  it("returns 404 when not grantee", async () => {
    mockAuth.mockResolvedValue({ user: { id: "other-user" } });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/request"),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 when status CAS finds no eligible row (e.g. grant in PENDING)", async () => {
    mockPrismaGrant.updateMany.mockResolvedValue({ count: 0 });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/request"),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(400);
  });

  it("creates emergency request successfully", async () => {
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/request"),
      createParams({ id: "grant-1" })
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.status).toBe(EA_STATUS.REQUESTED);
    expect(json.waitExpiresAt).toBeTruthy();
    expect(mockPrismaGrant.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "grant-1",
          granteeId: "grantee-1",
          status: { in: expect.arrayContaining([EA_STATUS.IDLE]) },
        }),
        data: expect.objectContaining({ status: EA_STATUS.REQUESTED }),
      })
    );
    // Sends requested email to owner
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "owner@test.com",
        subject: expect.stringContaining("requested"),
      })
    );
  });

  it("returns 400 when grant status is not in REQUESTED's permitted from-set (e.g. STALE)", async () => {
    // updateMany filters by status: { in: <matrix-derived allowed-from for (REQUESTED, GRANTEE)> } = [IDLE]
    // STALE is not in that set, so the row does not match and count is 0.
    mockPrismaGrant.updateMany.mockResolvedValue({ count: 0 });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/request"),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(400);
  });
});
