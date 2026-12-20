import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../../../../../../__tests__/helpers/mock-auth";
import {
  createRequest,
  parseResponse,
  createParams,
} from "../../../../../../__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockLogAuditInTx,
  mockQueryRaw,
  mockGrantCount,
  mockSaUpdate,
  mockStepUp,
  mockLimiterCheck,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTenantPermission: vi.fn(),
  mockWithTenantRls: vi.fn(),
  mockLogAuditInTx: vi.fn(),
  mockQueryRaw: vi.fn(),
  mockGrantCount: vi.fn(),
  mockSaUpdate: vi.fn(),
  mockStepUp: vi.fn(),
  mockLimiterCheck: vi.fn(),
}));

const { mockLockFootholdWriter } = vi.hoisted(() => ({
  mockLockFootholdWriter: vi.fn(async () => new Map()),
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
  return { requireTenantPermission: mockRequireTenantPermission, TenantAuthError };
});
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/tenant-rls", () => ({ withTenantRls: mockWithTenantRls }));
vi.mock("@/lib/audit/audit", () => ({
  logAuditInTx: mockLogAuditInTx,
  extractRequestMeta: () => ({ ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  tenantAuditBase: vi.fn((_, userId, tenantId) => ({ scope: "TENANT", userId, tenantId })),
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockStepUp,
}));
vi.mock("@/lib/security/rate-limiters", () => ({
  saPublicKeyLimiter: { check: mockLimiterCheck },
}));

import { PUT, DELETE } from "@/app/api/tenant/service-accounts/[id]/public-key/route";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { canonicalEcPublicJwk, saPublicKeyFingerprint } from "@/lib/crypto/crypto-sa-grant";
import { footholdGateCells } from "@/__tests__/helpers/foothold-gate-cells";

const ACTOR = { tenantId: "tenant-1", role: "ADMIN" };
const SA_ID = "11111111-1111-4111-8111-111111111111";
const URL_ = `http://localhost/api/tenant/service-accounts/${SA_ID}/public-key`;

async function makeJwk(): Promise<{ publicJwk: string; privateJwk: string; canonical: string; fingerprint: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const priv = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = JSON.stringify({ kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y });
  const canonical = await canonicalEcPublicJwk(publicJwk);
  return { publicJwk, privateJwk: JSON.stringify(priv), canonical, fingerprint: await saPublicKeyFingerprint(canonical) };
}

const put = (body: unknown) => PUT(createRequest("PUT", URL_, { body }), createParams({ id: SA_ID }));
const del = () => DELETE(createRequest("DELETE", URL_), createParams({ id: SA_ID }));

/** The locked account row, and `live` grants returned by the live-grant lock. */
function lockedRow(fp: string | null, at: Date | null = fp ? new Date("2026-12-01T00:00:00Z") : null, live = 0) {
  mockQueryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
    strings.join("").includes("service_account_entry_grants")
      ? Array.from({ length: live }, (_, i) => ({ id: `grant-${i}` }))
      : [{ ecdh_public_key_fingerprint: fp, ecdh_public_key_registered_at: at }],
  );
}

describe("service account public key routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockStepUp.mockResolvedValue(null);
    mockLimiterCheck.mockResolvedValue({ allowed: true });
    const tx = {
      $queryRaw: mockQueryRaw,
      serviceAccount: { update: mockSaUpdate },
      serviceAccountEntryGrant: { count: mockGrantCount },
    };
    mockWithTenantRls.mockImplementation(async (_p: unknown, _t: unknown, fn: (tx: unknown) => unknown) => fn(tx));
    mockSaUpdate.mockResolvedValue({ id: SA_ID });
  });

  // Registering a key decides where grants are wrapped, so it takes the
  // foothold write gate; clearing a key only invalidates grants and does not.
  describe("foothold write gate", () => {
    let jwk: Awaited<ReturnType<typeof makeJwk>>;
    beforeEach(async () => {
      jwk = await makeJwk();
    });

    footholdGateCells({
      gate: mockLockFootholdWriter,
      permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
      actorId: DEFAULT_SESSION.user.id,
      tenantId: ACTOR.tenantId,
      okStatus: 200,
      arrange: () => {
        lockedRow(null);
        mockGrantCount.mockResolvedValue(0);
      },
      call: () => put({ publicKeyJwk: jwk.publicJwk }),
      assertNoWrite: () => expect(mockSaUpdate).not.toHaveBeenCalled(),
    });

    it("does not take the foothold write gate for a key clear", async () => {
      lockedRow("a".repeat(64));
      mockGrantCount.mockResolvedValue(0);
      expect((await del()).status).toBe(200);
      expect(mockLockFootholdWriter).not.toHaveBeenCalled();
      expect(mockSaUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe("auth matrix", () => {
    it.each([
      ["PUT", () => put({ publicJwk: "x" })],
      ["DELETE", () => del()],
    ])("%s returns 401 without a session, touching nothing", async (_m, call) => {
      mockAuth.mockResolvedValue(null);
      const res = await call();
      expect(res.status).toBe(401);
      expect(mockWithTenantRls).not.toHaveBeenCalled();
    });

    it.each([
      ["PUT", () => put({ publicKeyJwk: "x" })],
      ["DELETE", () => del()],
    ])("%s returns 403 without SERVICE_ACCOUNT_MANAGE, touching nothing", async (_m, call) => {
      mockRequireTenantPermission.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));
      const res = await call();
      expect(res.status).toBe(403);
      expect(mockRequireTenantPermission).toHaveBeenCalledWith(
        DEFAULT_SESSION.user.id,
        TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
      );
      expect(mockWithTenantRls).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });

    it.each([
      ["PUT", () => put({ publicKeyJwk: "x" })],
      ["DELETE", () => del()],
    ])("%s returns the step-up refusal before any write", async (_m, call) => {
      mockStepUp.mockResolvedValue(new Response(JSON.stringify({ error: "SESSION_STEP_UP_REQUIRED" }), { status: 403 }));
      const res = await call();
      expect(res.status).toBe(403);
      expect(mockWithTenantRls).not.toHaveBeenCalled();
      expect(mockLimiterCheck).not.toHaveBeenCalled();
    });

    it.each([
      ["PUT", () => put({ publicKeyJwk: "x" })],
      ["DELETE", () => del()],
    ])("%s returns 429 when rate limited, before any lookup", async (_m, call) => {
      mockLimiterCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
      const res = await call();
      expect(res.status).toBe(429);
      expect(mockWithTenantRls).not.toHaveBeenCalled();
    });

    it("returns 404 for a non-uuid id without a lookup", async () => {
      const res = await PUT(createRequest("PUT", URL_, { body: {} }), createParams({ id: "not-a-uuid" }));
      expect(res.status).toBe(404);
      expect(mockWithTenantRls).not.toHaveBeenCalled();
    });
  });

  describe("PUT", () => {
    it("registers a new key: stores canonical form + fingerprint and audits with the moved grant count", async () => {
      const k = await makeJwk();
      lockedRow(null, null, 3);
      mockGrantCount.mockResolvedValue(0);

      const res = await put({ publicKeyJwk: k.publicJwk });
      const { status, json } = await parseResponse(res);

      expect(status).toBe(200);
      expect(json.fingerprint).toBe(k.fingerprint);
      expect(typeof json.registeredAt).toBe("string");
      expect(mockSaUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SA_ID, tenantId: "tenant-1" },
          data: expect.objectContaining({
            ecdhPublicKey: k.canonical,
            ecdhPublicKeyFingerprint: k.fingerprint,
          }),
        }),
      );
      expect(mockLogAuditInTx).toHaveBeenCalledTimes(1);
      expect(mockLogAuditInTx).toHaveBeenCalledWith(
        expect.anything(),
        "tenant-1",
        expect.objectContaining({
          action: "SERVICE_ACCOUNT_KEY_REGISTER",
          targetId: SA_ID,
          metadata: { fingerprint: k.fingerprint, invalidatedGrantCount: 3 },
        }),
      );
    });

    it("counts the live grants it locked minus those still live after the change", async () => {
      const k = await makeJwk();
      // 2 live grants locked; the trigger leaves none live.
      lockedRow("b".repeat(64), undefined, 2);
      mockGrantCount.mockResolvedValue(0);
      await put({ publicKeyJwk: k.publicJwk });
      const liveLock = mockQueryRaw.mock.calls
        .map((c) => (c[0] as TemplateStringsArray).join("?"))
        .find((sql) => sql.includes("service_account_entry_grants"));
      expect(liveLock).toMatch(/invalidated_at IS NULL\s+FOR UPDATE/);
      expect(mockGrantCount).toHaveBeenCalledWith({ where: { serviceAccountId: SA_ID, invalidatedAt: null } });
      expect(mockLogAuditInTx.mock.calls[0][2].metadata.invalidatedGrantCount).toBe(2);
    });

    it("is a no-op for the key already registered: existing registeredAt, no write, no audit", async () => {
      const k = await makeJwk();
      const at = new Date("2026-11-01T00:00:00Z");
      lockedRow(k.fingerprint, at);
      mockGrantCount.mockResolvedValue(1);

      const res = await put({ publicKeyJwk: k.publicJwk });
      const { status, json } = await parseResponse(res);

      expect(status).toBe(200);
      expect(json).toEqual({ fingerprint: k.fingerprint, registeredAt: at.toISOString() });
      expect(mockSaUpdate).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });

    it("refuses a private JWK with 400 before the account is read, and never echoes it", async () => {
      const k = await makeJwk();
      const res = await put({ publicKeyJwk: k.privateJwk });
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(text).toContain("PrivateKeySupplied");
      expect(text).not.toContain(JSON.parse(k.privateJwk).d);
      expect(mockWithTenantRls).not.toHaveBeenCalled();
      expect(mockSaUpdate).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });

    it.each([
      ["garbage", "not json"],
      ["wrong curve", JSON.stringify({ kty: "EC", crv: "P-384", x: "a", y: "b" })],
    ])("refuses an invalid key (%s) with 400 and no write", async (_n, jwk) => {
      const res = await put({ publicKeyJwk: jwk });
      expect(res.status).toBe(400);
      expect(mockSaUpdate).not.toHaveBeenCalled();
    });

    it("refuses an oversized body field and unknown members", async () => {
      expect((await put({ publicKeyJwk: "x".repeat(2000) })).status).toBe(400);
      expect((await put({ publicKeyJwk: "x", extra: 1 })).status).toBe(400);
      expect(mockWithTenantRls).not.toHaveBeenCalled();
    });

    it("returns 404 when the account is not in the tenant", async () => {
      const k = await makeJwk();
      mockQueryRaw.mockResolvedValue([]);
      const res = await put({ publicKeyJwk: k.publicJwk });
      expect(res.status).toBe(404);
      expect(mockSaUpdate).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });
  });

  describe("DELETE", () => {
    it("clears the key and audits the previous fingerprint with the moved grant count", async () => {
      lockedRow("c".repeat(64), undefined, 4);
      mockGrantCount.mockResolvedValue(0);

      const res = await del();
      expect(res.status).toBe(200);
      expect(mockSaUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { ecdhPublicKey: null, ecdhPublicKeyFingerprint: null, ecdhPublicKeyRegisteredAt: null },
        }),
      );
      expect(mockLogAuditInTx).toHaveBeenCalledWith(
        expect.anything(),
        "tenant-1",
        expect.objectContaining({
          action: "SERVICE_ACCOUNT_KEY_CLEAR",
          metadata: { fingerprint: "c".repeat(64), invalidatedGrantCount: 4 },
        }),
      );
    });

    it("is a no-op when no key is registered: no write, no audit", async () => {
      lockedRow(null);
      mockGrantCount.mockResolvedValue(0);
      const res = await del();
      expect(res.status).toBe(200);
      expect(mockSaUpdate).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });

    it("returns 404 when the account is not in the tenant", async () => {
      mockQueryRaw.mockResolvedValue([]);
      const res = await del();
      expect(res.status).toBe(404);
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });
  });
});
