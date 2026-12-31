import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const { mockAuth, mockPrismaGrant, mockPrismaUser, mockTxGrantUpdateMany, mockTxKeyPairCreate, mockRateLimiter, mockSendEmail, mockWithBypassRls } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockPrismaGrant: { findUnique: vi.fn(), updateMany: vi.fn() },
  mockPrismaUser: { findUnique: vi.fn() },
  mockTxGrantUpdateMany: vi.fn(),
  mockTxKeyPairCreate: vi.fn(),
  mockRateLimiter: { check: vi.fn() },
  mockSendEmail: vi.fn(),
  mockWithBypassRls: vi.fn(async (prisma: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
const { mockRequireRecentSession } = vi.hoisted(() => ({ mockRequireRecentSession: vi.fn() }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    emergencyAccessGrant: mockPrismaGrant,
    emergencyAccessKeyPair: { create: mockTxKeyPairCreate },
    user: mockPrismaUser,
  },
}));
vi.mock("@/lib/email", () => ({ sendEmail: mockSendEmail }));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: vi.fn(),
  extractRequestMeta: () => ({ ip: null, userAgent: null }),
  personalAuditBase: vi.fn((_, userId) => ({ scope: "PERSONAL", userId })),
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => mockRateLimiter,
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withBypassRls: mockWithBypassRls,
}));

import { POST } from "./route";
import { EA_STATUS } from "@/lib/constants";

const validBody = {
  granteePublicKey: "public-key-base64",
  encryptedPrivateKey: {
    ciphertext: "cipher",
    iv: "a".repeat(24),
    authTag: "b".repeat(32),
  },
};

const pendingGrant = {
  id: "grant-1",
  ownerId: "owner-1",
  granteeEmail: "grantee@example.com",
  granteeId: null,
  status: EA_STATUS.PENDING,
};

describe("POST /api/emergency-access/[id]/accept", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRecentSession.mockResolvedValue(null);
    mockAuth.mockResolvedValue({ user: { id: "grantee-1", email: "grantee@example.com" } });
    mockRateLimiter.check.mockResolvedValue({ allowed: true });
    mockPrismaGrant.findUnique.mockResolvedValue(pendingGrant);
    mockTxGrantUpdateMany.mockResolvedValue({ count: 1 });
    // transition({ db: tx }) runs directly on the withBypassRls callback's tx
    // (the mocked prisma), so the CAS updateMany lands on mockPrismaGrant.
    mockPrismaGrant.updateMany.mockImplementation((...args) => mockTxGrantUpdateMany(...args));
    mockTxKeyPairCreate.mockResolvedValue({});
    mockPrismaUser.findUnique.mockResolvedValue({ email: "owner@test.com", name: "Owner Name" });
  });

  it("refuses a stale session with 403 and stores no key pair", async () => {
    mockRequireRecentSession.mockResolvedValue(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockPrismaGrant.updateMany).not.toHaveBeenCalled();
    expect(mockTxKeyPairCreate).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("tells an account the grant is not addressed to so without asking for step-up", async () => {
    mockAuth.mockResolvedValue({ user: { id: "grantee-1", email: "someone-else@example.com" } });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" }),
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("NOT_AUTHORIZED_FOR_GRANT");
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 when user has no email", async () => {
    mockAuth.mockResolvedValue({ user: { id: "grantee-1", email: null } });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(401);
  });

  it("returns 429 when rate limited", async () => {
    mockRateLimiter.check.mockResolvedValue({ allowed: false });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(429);
  });

  it("returns 404 when grant not found", async () => {
    mockPrismaGrant.findUnique.mockResolvedValue(null);
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(404);
  });

  it("returns 400 when CAS finds no still-PENDING row (e.g. concurrent decline)", async () => {
    mockTxGrantUpdateMany.mockResolvedValue({ count: 0 });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("GRANT_NOT_PENDING");
    // Key pair must NOT be created when the CAS misses.
    expect(mockTxKeyPairCreate).not.toHaveBeenCalled();
  });

  it("returns 403 when email does not match", async () => {
    mockAuth.mockResolvedValue({ user: { id: "grantee-1", email: "other@example.com" } });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(403);
  });

  it("returns 400 when owner tries to accept own grant", async () => {
    mockAuth.mockResolvedValue({ user: { id: "owner-1", email: "grantee@example.com" } });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("CANNOT_GRANT_SELF");
  });

  it("returns 400 on malformed JSON", async () => {
    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/emergency-access/grant-1/accept", {
      method: "POST",
      body: "not-json",
      headers: { "Content-Type": "application/json" },
    });
    const res = await POST(req, createParams({ id: "grant-1" }));
    expect(res.status).toBe(400);
  });

  it("returns 400 on invalid body", async () => {
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: {} }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("VALIDATION_ERROR");
  });

  it("returns 410 when tokenExpiresAt is in the past", async () => {
    mockPrismaGrant.findUnique.mockResolvedValue({
      ...pendingGrant,
      tokenExpiresAt: new Date(Date.now() - 1000),
    });
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(410);
  });

  it("successfully accepts grant", async () => {
    const res = await POST(
      createRequest("POST", "http://localhost/api/emergency-access/grant-1/accept", { body: validBody }),
      createParams({ id: "grant-1" })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe(EA_STATUS.ACCEPTED);
    // Atomicity: the CAS transition + escrow keyPair.create run inside one
    // withBypassRls scope (findUnique + CAS + owner lookup = 3 calls).
    expect(mockWithBypassRls).toHaveBeenCalled();
    expect(mockTxGrantUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "grant-1",
          granteeEmail: pendingGrant.granteeEmail,
          status: { in: expect.arrayContaining([EA_STATUS.PENDING]) },
        }),
        data: expect.objectContaining({ status: EA_STATUS.ACCEPTED }),
      }),
    );
    expect(mockTxKeyPairCreate).toHaveBeenCalled();
    // Sends accepted email to owner
    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "owner@test.com",
        subject: expect.stringContaining("accepted"),
      })
    );
  });
});
