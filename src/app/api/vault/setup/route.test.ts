import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest } from "@/__tests__/helpers/request-builder";
import { assertRedisFailClosed, snapshotFactory } from "@/__tests__/helpers/fail-closed";
import { teamKeyRecipientGuardError } from "@/__tests__/helpers/database-guard-error";
import { logAuditAsync } from "@/lib/audit/audit";

const { mockAuth, mockPrismaUser, mockPrismaVaultKey, mockTransaction, mockRateLimiter, mockCreateRateLimiter, mockWithUserTenantRls } = vi.hoisted(() => {
  const mockRateLimiter = { check: vi.fn() };
  return {
    mockAuth: vi.fn(),
    mockPrismaUser: { findUnique: vi.fn(), update: vi.fn() },
    mockPrismaVaultKey: { create: vi.fn() },
    mockTransaction: vi.fn(),
    mockRateLimiter,
    mockCreateRateLimiter: vi.fn(() => mockRateLimiter),
    mockWithUserTenantRls: vi.fn(async (_userId: string, fn: () => unknown) => fn()),
  };
});
vi.mock("@/auth", () => ({ auth: mockAuth }));
const { mockRequireRecentSession } = vi.hoisted(() => ({ mockRequireRecentSession: vi.fn() }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: mockPrismaUser,
    vaultKey: mockPrismaVaultKey,
    $transaction: mockTransaction,
  },
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: mockCreateRateLimiter,
}));
vi.mock("@/lib/crypto/crypto-server", () => ({
  hmacVerifier: vi.fn().mockReturnValue("a".repeat(64)),
}));
vi.mock("@/lib/logger", () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
  requestContext: { run: (_l: unknown, fn: () => unknown) => fn() },
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: vi.fn(),
  extractRequestMeta: vi.fn().mockReturnValue({ ip: "127.0.0.1", userAgent: "test" }),
  personalAuditBase: vi.fn((_, userId) => ({ scope: "PERSONAL", userId })),
}));
vi.mock("@/lib/tenant-context", () => ({
  withUserTenantRls: mockWithUserTenantRls,
}));

import { POST } from "./route";

// Captured immediately after import (before any beforeEach clears mocks) —
// the module-level `const setupLimiter = createRateLimiter(...)` call
// happens at import time.
const setupLimiterFactoryRecord = snapshotFactory(mockCreateRateLimiter);

const validBody = {
  encryptedSecretKey: "encrypted-key-data",
  secretKeyIv: "a".repeat(24),
  secretKeyAuthTag: "b".repeat(32),
  accountSalt: "c".repeat(64),
  authHash: "d".repeat(64),
  verifierHash: "a".repeat(64),
  verificationArtifact: {
    ciphertext: "verification-cipher",
    iv: "e".repeat(24),
    authTag: "f".repeat(32),
  },
  // ECDH key pair for team E2E
  ecdhPublicKey: '{"kty":"EC","crv":"P-256","x":"test","y":"test"}',
  encryptedEcdhPrivateKey: "encrypted-ecdh-private-key-data",
  ecdhPrivateKeyIv: "a".repeat(24),
  ecdhPrivateKeyAuthTag: "b".repeat(32),
};

describe("POST /api/vault/setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRecentSession.mockResolvedValue(null);
    mockAuth.mockResolvedValue({ user: { id: "test-user-id" } });
    mockRateLimiter.check.mockResolvedValue({ allowed: true });
    mockTransaction.mockResolvedValue([{}, {}]);
  });

  it("refuses a stale session with 403 and writes no vault", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    mockRequireRecentSession.mockResolvedValue(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockPrismaUser.update).not.toHaveBeenCalled();
    expect(mockPrismaVaultKey.create).not.toHaveBeenCalled();
  });

  it("reports an existing vault without asking for step-up", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: new Date() });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("VAULT_ALREADY_SETUP");
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(401);
  });

  it("fails closed (503, no mutation) when Redis is unavailable", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    await assertRedisFailClosed({
      invoke: () => POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody })),
      limiter: mockRateLimiter,
      expectation: { envelope: "canonical" },
      assertNoMutation: [mockPrismaUser.update, mockPrismaVaultKey.create],
      limiterFactory: setupLimiterFactoryRecord.replay(),
      failure: { allowed: false, redisErrored: true },
    });
  });

  it("returns 409 when vault already set up", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: new Date() });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe("VAULT_ALREADY_SETUP");
  });

  it("returns 400 on malformed JSON", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost:3000/api/vault/setup", {
      method: "POST",
      body: "not-json",
      headers: { "Content-Type": "application/json" },
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("INVALID_JSON");
  });

  it("returns 400 on invalid body", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: { authHash: "short" } }));
    expect(res.status).toBe(400);
  });

  it("returns 400 when secretKeyIv has wrong length", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", {
      body: { ...validBody, secretKeyIv: "short" },
    }));
    expect(res.status).toBe(400);
  });

  it("returns 409 VAULT_ALREADY_SETUP when the database refuses overwriting the ECDH public key", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    mockTransaction.mockRejectedValueOnce(teamKeyRecipientGuardError("ecdh_key_overwrite"));

    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("VAULT_ALREADY_SETUP");
    expect(logAuditAsync).not.toHaveBeenCalled();
  });

  it("rethrows another ECDH key guard refusal", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    mockTransaction.mockRejectedValueOnce(teamKeyRecipientGuardError("ecdh_key_change_with_keys"));

    await expect(
      POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody })),
    ).rejects.toThrow(/invocation/);
  });

  it("creates vault successfully (201)", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(logAuditAsync).toHaveBeenCalledTimes(1);
  });

  it("stores ECDH key pair fields in user update", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(201);

    // Verify user.update was called with ECDH fields
    expect(mockPrismaUser.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ecdhPublicKey: validBody.ecdhPublicKey,
          encryptedEcdhPrivateKey: validBody.encryptedEcdhPrivateKey,
          ecdhPrivateKeyIv: validBody.ecdhPrivateKeyIv,
          ecdhPrivateKeyAuthTag: validBody.ecdhPrivateKeyAuthTag,
        }),
      }),
    );
  });

  it("returns 400 when ECDH fields are missing", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const { ecdhPublicKey, encryptedEcdhPrivateKey, ecdhPrivateKeyIv, ecdhPrivateKeyAuthTag, ...bodyWithoutEcdh } = validBody;
    void ecdhPublicKey; void encryptedEcdhPrivateKey; void ecdhPrivateKeyIv; void ecdhPrivateKeyAuthTag;
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithoutEcdh }));
    expect(res.status).toBe(400);
  });

  it("returns 400 when ecdhPrivateKeyIv has wrong format", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", {
      body: { ...validBody, ecdhPrivateKeyIv: "short" },
    }));
    expect(res.status).toBe(400);
  });

  // KDF metadata tests

  it("stores KDF params when provided", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithKdf = {
      ...validBody,
      kdfParams: { kdfType: 0, kdfIterations: 600_000 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithKdf }));
    expect(res.status).toBe(201);
    expect(mockPrismaUser.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kdfType: 0,
          kdfIterations: 600_000,
        }),
      }),
    );
  });

  it("applies default KDF params when omitted", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: validBody }));
    expect(res.status).toBe(201);
    expect(mockPrismaUser.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kdfType: 0,
          kdfIterations: 600_000,
        }),
      }),
    );
  });

  it("rejects kdfType=1 (Argon2id) even with valid params — no client derives with it yet", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithArgon2 = {
      ...validBody,
      kdfParams: { kdfType: 1, kdfIterations: 3, kdfMemory: 65536, kdfParallelism: 4 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithArgon2 }));
    expect(res.status).toBe(400);
    expect(mockPrismaUser.update).not.toHaveBeenCalled();
  });

  it("rejects kdfType=1 without kdfMemory/kdfParallelism", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithArgon2 = {
      ...validBody,
      kdfParams: { kdfType: 1, kdfIterations: 3 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithArgon2 }));
    expect(res.status).toBe(400);
  });

  it("rejects kdfType=2 (unsupported)", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithBadType = {
      ...validBody,
      kdfParams: { kdfType: 2, kdfIterations: 600_000 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithBadType }));
    expect(res.status).toBe(400);
  });

  it("rejects kdfIterations below 600_000 (downgrade prevention)", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithLowIter = {
      ...validBody,
      kdfParams: { kdfType: 0, kdfIterations: 100_000 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithLowIter }));
    expect(res.status).toBe(400);
  });

  it("rejects float kdfIterations", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithFloat = {
      ...validBody,
      kdfParams: { kdfType: 0, kdfIterations: 600_000.5 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithFloat }));
    expect(res.status).toBe(400);
  });

  it("rejects kdfIterations above 10_000_000", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const body = {
      ...validBody,
      kdfParams: { kdfType: 0, kdfIterations: 20_000_000 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body }));
    expect(res.status).toBe(400);
  });

  it("strips extra fields from kdfType=0 params", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const body = {
      ...validBody,
      kdfParams: { kdfType: 0, kdfIterations: 600_000, kdfMemory: 65536, kdfParallelism: 4 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body }));
    expect(res.status).toBe(201);
    expect(mockPrismaUser.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kdfType: 0,
          kdfMemory: null,
          kdfParallelism: null,
        }),
      }),
    );
  });

  it("accepts custom high iteration count", async () => {
    mockPrismaUser.findUnique.mockResolvedValue({ vaultSetupAt: null, tenantId: "t1" });
    const bodyWithHighIter = {
      ...validBody,
      kdfParams: { kdfType: 0, kdfIterations: 1_000_000 },
    };
    const res = await POST(createRequest("POST", "http://localhost:3000/api/vault/setup", { body: bodyWithHighIter }));
    expect(res.status).toBe(201);
    expect(mockPrismaUser.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kdfIterations: 1_000_000,
        }),
      }),
    );
  });
});
