import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../../../../../__tests__/helpers/mock-auth";
import {
  createRequest,
  parseResponse,
  createParams,
} from "../../../../../__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockLogAudit,
  mockServiceAccountFindUnique,
  mockServiceAccountUpdate,
  mockServiceAccountDelete,
  mockServiceAccountTokenUpdateMany,
  mockPrismaArrayTransaction,
  mockDispatchTenantWebhook,
  mockRequireRecentSession,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTenantPermission: vi.fn(),
  mockWithTenantRls: vi.fn(async (prisma: unknown, _tenantId: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
  mockLogAudit: vi.fn(),
  mockServiceAccountFindUnique: vi.fn(),
  mockServiceAccountUpdate: vi.fn(),
  mockServiceAccountDelete: vi.fn(),
  mockServiceAccountTokenUpdateMany: vi.fn(),
  mockPrismaArrayTransaction: vi.fn().mockResolvedValue([{ count: 1 }, {}]),
  mockDispatchTenantWebhook: vi.fn(),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
}));

const { mockUserFindMany, mockWithBypassRls } = vi.hoisted(() => ({
  mockUserFindMany: vi.fn().mockResolvedValue([]),
  mockWithBypassRls: vi.fn(async (p: unknown, fn: (tx: unknown) => unknown) => fn(p)),
}));

const { mockLockFootholdWriter } = vi.hoisted(() => ({
  mockLockFootholdWriter: vi.fn(async () => new Map()),
}));

const { mockGrantFindMany, mockServiceAccountFindFirst, mockServiceAccountCount, mockQueryRaw, mockExecuteRaw } = vi.hoisted(() => ({
  mockGrantFindMany: vi.fn().mockResolvedValue([]),
  mockServiceAccountFindFirst: vi.fn(),
  mockServiceAccountCount: vi.fn().mockResolvedValue(0),
  mockQueryRaw: vi.fn(),
  mockExecuteRaw: vi.fn().mockResolvedValue(1),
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
  return {
    requireTenantPermission: mockRequireTenantPermission,
    TenantAuthError,
  };
});
vi.mock("@/lib/prisma", () => ({
  prisma: {
    serviceAccount: {
      findUnique: mockServiceAccountFindUnique,
      findFirst: mockServiceAccountFindFirst,
      count: mockServiceAccountCount,
      update: mockServiceAccountUpdate,
      deleteMany: mockServiceAccountDelete,
    },
    serviceAccountToken: {
      updateMany: mockServiceAccountTokenUpdateMany,
    },
    serviceAccountEntryGrant: { findMany: mockGrantFindMany },
    $transaction: mockPrismaArrayTransaction,
    $queryRaw: mockQueryRaw,
    $executeRaw: mockExecuteRaw,
    user: { findMany: mockUserFindMany },
  },
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withTenantRls: mockWithTenantRls,
  withBypassRls: mockWithBypassRls,
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAudit,
  extractRequestMeta: () => ({ ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  tenantAuditBase: vi.fn((_, userId, tenantId) => ({ scope: "TENANT", userId, tenantId })),
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));
vi.mock("@/lib/webhook-dispatcher", () => ({
  dispatchTenantWebhook: mockDispatchTenantWebhook,
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));

import { GET, PUT, DELETE } from "@/app/api/tenant/service-accounts/[id]/route";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import { footholdGateCells } from "@/__tests__/helpers/foothold-gate-cells";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";

const ACTOR = { tenantId: "tenant-1", role: "ADMIN" };
const SA_ID = "5a000000-0000-4000-8000-000000000001";

const makeSA = (overrides: Record<string, unknown> = {}) => ({
  id: SA_ID,
  name: "ci-bot",
  description: "CI pipeline bot",
  identityType: "SERVICE_ACCOUNT",
  isActive: true,
  deactivatedVia: null,
  teamId: null,
  tenantId: "tenant-1",
  createdAt: new Date(),
  updatedAt: new Date(),
  createdById: DEFAULT_SESSION.user.id,
  _count: { tokens: 2 },
  ...overrides,
});

describe("GET /api/tenant/service-accounts/[id]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("selects the public key fields and returns them", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    const registeredAt = new Date("2026-12-01T00:00:00Z");
    mockServiceAccountFindUnique.mockResolvedValue(
      makeSA({
        ecdhPublicKey: '{"crv":"P-256"}',
        ecdhPublicKeyFingerprint: "a".repeat(64),
        ecdhPublicKeyRegisteredAt: registeredAt,
      }),
    );

    const res = await GET(
      createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`),
      createParams({ id: SA_ID }),
    );
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.ecdhPublicKey).toBe('{"crv":"P-256"}');
    expect(json.ecdhPublicKeyFingerprint).toBe("a".repeat(64));
    expect(json.ecdhPublicKeyRegisteredAt).toBe(registeredAt.toISOString());
    const select = mockServiceAccountFindUnique.mock.calls[0][0].select;
    expect(select).toMatchObject({
      ecdhPublicKey: true,
      ecdhPublicKeyFingerprint: true,
      ecdhPublicKeyRegisteredAt: true,
    });
  });

  it("returns who deactivated the account (deactivatedVia)", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(makeSA({ isActive: false, deactivatedVia: "TEAM" }));

    const res = await GET(
      createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`),
      createParams({ id: SA_ID }),
    );
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.deactivatedVia).toBe("TEAM");
    expect(mockServiceAccountFindUnique.mock.calls[0][0].select).toMatchObject({ deactivatedVia: true });
  });

  it("returns single service account", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(makeSA());
    mockUserFindMany.mockResolvedValue([{ id: DEFAULT_SESSION.user.id, name: "Test User", email: "user@example.com", image: null }]);

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.id).toBe(SA_ID);
    expect(json.name).toBe("ci-bot");
    expect(json.createdBy).toEqual({ id: DEFAULT_SESSION.user.id, name: "Test User", email: "user@example.com" });
    expect(mockWithBypassRls).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP,
    );
  });

  it("returns an account whose creator's users row does not come back, with an id-only creator, and reads no user relation in the tenant context", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(makeSA({ createdById: "user-departed" }));
    mockUserFindMany.mockResolvedValue([]);

    const res = await GET(
      createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`),
      createParams({ id: SA_ID }),
    );
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.createdBy).toEqual({ id: "user-departed", name: null, email: null });
    expect(mockServiceAccountFindUnique.mock.calls[0][0].select).not.toHaveProperty("createdBy");
  });

  describe("resumableGrantCount", () => {
    const FP = "a".repeat(64);
    const grant = (overrides: Record<string, unknown> = {}) => ({
      itemKeyId: "ik-1",
      recipientKeyFingerprint: FP,
      invalidatedAt: null,
      invalidatedReason: null,
      entry: { itemKeyId: "ik-1", deletedAt: null },
      ...overrides,
    });

    async function countFor(sa: Record<string, unknown>, grants: unknown[]) {
      mockAuth.mockResolvedValue(DEFAULT_SESSION);
      mockRequireTenantPermission.mockResolvedValue(ACTOR);
      mockServiceAccountFindUnique.mockResolvedValue(makeSA(sa));
      mockGrantFindMany.mockResolvedValue(grants);
      const res = await GET(
        createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`),
        createParams({ id: SA_ID }),
      );
      const { status, json } = await parseResponse(res);
      expect(status).toBe(200);
      return json.resumableGrantCount;
    }

    it("counts an inactive account's grants that reactivation would serve", async () => {
      expect(
        await countFor({ isActive: false, ecdhPublicKeyFingerprint: FP }, [grant(), grant()]),
      ).toBe(2);
      expect(mockGrantFindMany.mock.calls[0][0].where).toEqual({ serviceAccountId: SA_ID });
    });

    it("leaves out grants that would stay unserved after reactivation", async () => {
      expect(
        await countFor({ isActive: false, ecdhPublicKeyFingerprint: FP }, [
          grant(),
          grant({ invalidatedAt: new Date(), invalidatedReason: "ITEM_KEY_CHANGED" }),
          grant({ entry: { itemKeyId: "ik-2", deletedAt: null } }),
          grant({ recipientKeyFingerprint: "b".repeat(64) }),
          grant({ entry: { itemKeyId: "ik-1", deletedAt: new Date() } }),
        ]),
      ).toBe(1);
    });

    it("counts none when the account has no registered key", async () => {
      expect(
        await countFor({ isActive: false, ecdhPublicKeyFingerprint: null }, [grant()]),
      ).toBe(0);
    });
  });

  it("returns 404 when service account not found", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(null);

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 404 when service account belongs to a different tenant", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindUnique.mockResolvedValue(makeSA({ tenantId: "other-tenant" }));

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 for insufficient permission", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await GET(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(403);
  });
});

type RowState = { isActive: boolean; deactivatedVia: string | null; teamId: string | null };

/**
 * The SA as the 404 pre-read and the locked re-read see it: the pre-read and
 * the name re-read are findFirst, the row lock is lockServiceAccount's
 * $queryRaw. `locked` overrides what the lock sees (a change between the two).
 */
function arrangeRow(row: Partial<RowState> = {}, locked: Partial<RowState> = {}) {
  const pre = { isActive: true, deactivatedVia: null, teamId: null, ...row };
  const atLock = { ...pre, ...locked };
  mockServiceAccountFindFirst.mockResolvedValue(
    makeSA({ isActive: pre.isActive, deactivatedVia: pre.deactivatedVia, teamId: pre.teamId }),
  );
  mockQueryRaw.mockResolvedValue([
    {
      id: SA_ID,
      is_active: atLock.isActive,
      team_id: atLock.teamId,
      deactivated_via: atLock.deactivatedVia,
      ecdh_public_key_fingerprint: null,
      ecdh_public_key_registered_at: null,
    },
  ]);
}

const advisoryKeys = () =>
  mockExecuteRaw.mock.calls
    .filter((c) => String(c[0]).includes("pg_advisory_xact_lock"))
    .map((c) => c[1]);

describe("PUT /api/tenant/service-accounts/[id]", () => {
  beforeEach(() => vi.clearAllMocks());

  // Re-activation undoes a containment, so a body with `isActive: true` takes
  // the foothold write gate; deactivation (and a plain edit) stays ungated.
  const arrangePut = (row: Partial<RowState> = {}) => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow(row);
    mockServiceAccountUpdate.mockResolvedValue(makeSA());
  };
  const putBody = (body: Record<string, unknown>) =>
    PUT(createRequest("PUT", `http://localhost/api/tenant/service-accounts/${SA_ID}`, { body }), createParams({ id: SA_ID }));

  footholdGateCells({
    gate: mockLockFootholdWriter,
    permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
    actorId: DEFAULT_SESSION.user.id,
    tenantId: "tenant-1",
    okStatus: 200,
    arrange: arrangePut,
    call: () => putBody({ isActive: true }),
    assertNoWrite: () => expect(mockServiceAccountUpdate).not.toHaveBeenCalled(),
  });

  it.each([
    ["deactivation", { isActive: false }],
    ["a plain edit", { name: "ci-bot-v2" }],
  ])("does not take the foothold write gate for %s", async (_label, body) => {
    arrangePut();
    expect((await putBody(body)).status).toBe(200);
    expect(mockLockFootholdWriter).not.toHaveBeenCalled();
    expect(mockServiceAccountUpdate).toHaveBeenCalledTimes(1);
  });

  it("scopes the pre-read and the update to the actor's tenant", async () => {
    arrangePut();
    expect((await putBody({ name: "ci-bot-v2" })).status).toBe(200);
    expect(mockServiceAccountFindFirst.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: "tenant-1" });
    expect(mockServiceAccountUpdate.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: "tenant-1" });
  });

  it("stamps TENANT on an active→inactive transition", async () => {
    arrangePut();
    expect((await putBody({ isActive: false })).status).toBe(200);
    expect(mockServiceAccountUpdate.mock.calls[0][0].data).toEqual({ isActive: false, deactivatedVia: "TENANT" });
  });

  it.each([
    ["TEAM", "TENANT"],
    [null, "TENANT"],
  ])("moves an inactive SA from %s to the stricter TENANT on isActive: false", async (from, to) => {
    arrangePut({ isActive: false, deactivatedVia: from });
    expect((await putBody({ isActive: false })).status).toBe(200);
    expect(mockServiceAccountUpdate.mock.calls[0][0].data).toEqual({ isActive: false, deactivatedVia: to });
  });

  it("leaves a CONTAINMENT source alone (the trigger refuses leaving it)", async () => {
    arrangePut({ isActive: false, deactivatedVia: "CONTAINMENT" });
    expect((await putBody({ isActive: false })).status).toBe(200);
    expect(mockServiceAccountUpdate.mock.calls[0][0].data).toEqual({ isActive: false });
  });

  it("reactivates under the tenant cap lock, the team cap lock after it, excluding the SA itself", async () => {
    arrangePut({ isActive: false, deactivatedVia: "TEAM", teamId: "team-1" });
    expect((await putBody({ isActive: true })).status).toBe(200);
    expect(mockLockFootholdWriter).toHaveBeenCalledTimes(1);
    expect(advisoryKeys()).toEqual(["tenant-1", "team-sa-cap:team-1"]);
    expect(mockServiceAccountCount.mock.calls.map((c) => c[0].where)).toEqual([
      { tenantId: "tenant-1", isActive: true, id: { not: SA_ID } },
      { tenantId: "tenant-1", teamId: "team-1", isActive: true, id: { not: SA_ID } },
    ]);
    expect(mockServiceAccountUpdate.mock.calls[0][0].data).toEqual({ isActive: true });
  });

  it("refuses a reactivation at the team cap with SA_LIMIT_EXCEEDED and writes nothing", async () => {
    arrangePut({ isActive: false, teamId: "team-1" });
    mockServiceAccountCount.mockResolvedValueOnce(0).mockResolvedValueOnce(10);
    const res = await putBody({ isActive: true });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("SA_LIMIT_EXCEEDED");
    expect(mockServiceAccountUpdate).not.toHaveBeenCalled();
  });

  it("refuses with SA_STATE_CHANGED when the class changed between the pre-read and the lock", async () => {
    // Read as a pure deactivation (no lock); under the row lock it is already inactive.
    arrangeRow({ isActive: true }, { isActive: false });
    const res = await putBody({ isActive: false });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("SA_STATE_CHANGED");
    expect(mockServiceAccountUpdate).not.toHaveBeenCalled();
  });

  it("answers 404 when the row is gone at the lock", async () => {
    arrangePut();
    mockQueryRaw.mockResolvedValue([]);
    expect((await putBody({ name: "x" })).status).toBe(404);
    expect(mockServiceAccountUpdate).not.toHaveBeenCalled();
  });

  it("updates a service account successfully", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();
    const updated = makeSA({ name: "ci-bot-v2", description: "Updated bot" });
    mockServiceAccountUpdate.mockResolvedValue(updated);

    const req = createRequest(
      "PUT",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
      { body: { name: "ci-bot-v2", description: "Updated bot" } },
    );
    const res = await PUT(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.name).toBe("ci-bot-v2");
    expect(json.createdBy).toEqual({ id: DEFAULT_SESSION.user.id, name: null, email: null });
    expect(mockServiceAccountUpdate.mock.calls[0][0].select).not.toHaveProperty("createdBy");
    // Like the GETs: the source of a deactivation, and no raw creator id.
    expect(json).toHaveProperty("deactivatedVia", null);
    expect(json).not.toHaveProperty("createdById");
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SERVICE_ACCOUNT_UPDATE",
        tenantId: "tenant-1",
      }),
    );
  });

  it("returns the deactivation source a deactivating PUT stamped", async () => {
    arrangePut();
    mockServiceAccountUpdate.mockResolvedValue(makeSA({ isActive: false, deactivatedVia: "TENANT" }));

    const { status, json } = await parseResponse(await putBody({ isActive: false }));

    expect(status).toBe(200);
    expect(json.deactivatedVia).toBe("TENANT");
    expect(json).not.toHaveProperty("createdById");
  });

  it("returns 404 when service account not found", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindFirst.mockResolvedValue(null);

    const req = createRequest(
      "PUT",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
      { body: { name: "ci-bot-v2" } },
    );
    const res = await PUT(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 409 on name conflict (P2002)", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();

    const { Prisma } = await import("@prisma/client");
    const p2002 = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "5.0.0",
    });
    mockServiceAccountUpdate.mockRejectedValue(p2002);

    const req = createRequest(
      "PUT",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
      { body: { name: "duplicate-name" } },
    );
    const res = await PUT(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(409);
    expect(json.error).toBe("SA_NAME_CONFLICT");
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest(
      "PUT",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
      { body: { name: "ci-bot-v2" } },
    );
    const res = await PUT(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 for insufficient permission", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));

    const req = createRequest(
      "PUT",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
      { body: { name: "ci-bot-v2" } },
    );
    const res = await PUT(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(403);
  });

  it("returns 403 when session step-up is required", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();
    mockRequireRecentSession.mockResolvedValueOnce(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );

    const req = createRequest(
      "PUT",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
      { body: { name: "ci-bot-v2" } },
    );
    const res = await PUT(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockServiceAccountUpdate).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/tenant/service-accounts/[id]", () => {
  beforeEach(() => vi.clearAllMocks());

  it("hard-deletes a service account (cascade removes tokens)", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();
    mockServiceAccountDelete.mockResolvedValue({ count: 1 });

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(mockServiceAccountDelete.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: "tenant-1" });
    expect(mockLockFootholdWriter).not.toHaveBeenCalled();
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "SERVICE_ACCOUNT_DELETE",
        tenantId: "tenant-1",
      }),
    );
  });

  it("returns 404 when service account not found", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    mockServiceAccountFindFirst.mockResolvedValue(null);

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });

  it("returns 401 for unauthenticated users", async () => {
    mockAuth.mockResolvedValue(null);

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });

  it("returns 403 when session step-up is required", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();
    mockRequireRecentSession.mockResolvedValueOnce(
      Response.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }),
    );

    const req = createRequest(
      "DELETE",
      `http://localhost/api/tenant/service-accounts/${SA_ID}`,
    );
    const res = await DELETE(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockServiceAccountDelete).not.toHaveBeenCalled();
  });
});

describe("tenant service account [id]: a non-uuid id", () => {
  const BAD_ID = "not-a-uuid";
  const url = `http://localhost/api/tenant/service-accounts/${BAD_ID}`;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
  });

  it.each([
    ["GET", () => GET(createRequest("GET", url), createParams({ id: BAD_ID }))],
    ["PUT", () => PUT(createRequest("PUT", url, { body: { name: "x" } }), createParams({ id: BAD_ID }))],
    ["DELETE", () => DELETE(createRequest("DELETE", url), createParams({ id: BAD_ID }))],
  ])("%s answers 404 with no read, step-up or write", async (_method, call) => {
    expect((await call()).status).toBe(404);
    expect(mockServiceAccountFindUnique).not.toHaveBeenCalled();
    expect(mockServiceAccountFindFirst).not.toHaveBeenCalled();
    expect(mockRequireRecentSession).not.toHaveBeenCalled();
    expect(mockServiceAccountUpdate).not.toHaveBeenCalled();
    expect(mockServiceAccountDelete).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});

describe("PUT /api/tenant/service-accounts/[id]: an empty body", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();
    mockServiceAccountUpdate.mockResolvedValue(makeSA());
  });

  const put = (body: Record<string, unknown>) =>
    PUT(createRequest("PUT", `http://localhost/api/tenant/service-accounts/${SA_ID}`, { body }), createParams({ id: SA_ID }));

  it("answers 400 with no write and no audit", async () => {
    expect((await put({})).status).toBe(400);
    expect(mockServiceAccountUpdate).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("accepts a single-field body", async () => {
    expect((await put({ description: null })).status).toBe(200);
    expect(mockServiceAccountUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("DELETE /api/tenant/service-accounts/[id]: deleted after the pre-read", () => {
  beforeEach(() => vi.clearAllMocks());

  it("answers 404 and writes no delete audit row when the scoped delete removes nothing", async () => {
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
    arrangeRow();
    mockServiceAccountDelete.mockResolvedValue({ count: 0 });

    const res = await DELETE(
      createRequest("DELETE", `http://localhost/api/tenant/service-accounts/${SA_ID}`),
      createParams({ id: SA_ID }),
    );

    expect(res.status).toBe(404);
    expect(mockServiceAccountDelete).toHaveBeenCalledTimes(1);
    expect(mockLogAudit).not.toHaveBeenCalled();
  });
});
