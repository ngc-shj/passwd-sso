import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";
import { createRequest, parseResponse, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockResolveScope,
  mockWithTenantRls,
  mockLockTeamWriter,
  mockStepUp,
  mockLimiterCheck,
  mockLogAuditInTx,
  mockQueryRaw,
  mockGrantCount,
  mockSaUpdate,
} = vi.hoisted(() => ({
  mockResolveScope: vi.fn(),
  mockWithTenantRls: vi.fn(),
  mockLockTeamWriter: vi.fn<(tx: unknown, req: unknown, params: Record<string, unknown>) => Promise<void>>(async () => undefined),
  mockStepUp: vi.fn(),
  mockLimiterCheck: vi.fn(),
  mockLogAuditInTx: vi.fn(),
  mockQueryRaw: vi.fn(),
  mockGrantCount: vi.fn(),
  mockSaUpdate: vi.fn(),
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
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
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
  requireRecentCurrentAuthMethod: mockStepUp,
}));
vi.mock("@/lib/security/rate-limiters", () => ({
  saPublicKeyLimiter: { check: mockLimiterCheck },
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));

import { PUT, DELETE } from "@/app/api/teams/[teamId]/service-accounts/[saId]/public-key/route";
import { TeamAuthError } from "@/lib/auth/access/team-auth";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";
import { TeamRotationInProgressError } from "@/lib/team/team-key-rotation-lock";
import { canonicalEcPublicJwk, saPublicKeyFingerprint } from "@/lib/crypto/crypto-sa-grant";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_ID = "22222222-2222-4222-8222-222222222222";
const SA_ID = "33333333-3333-4333-8333-333333333333";
const ACTOR_ID = "44444444-4444-4444-8444-444444444444";
const SCOPE = { kind: "team", tenantId: TENANT_ID, teamId: TEAM_ID } as const;
const URL_ = `http://localhost/api/teams/${TEAM_ID}/service-accounts/${SA_ID}/public-key`;

async function makeJwk(): Promise<{ publicJwk: string; fingerprint: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const publicJwk = JSON.stringify({ kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y });
  return { publicJwk, fingerprint: await saPublicKeyFingerprint(await canonicalEcPublicJwk(publicJwk)) };
}

const put = (body: unknown, saId = SA_ID) =>
  PUT(createRequest("PUT", URL_, { body }), createParams({ teamId: TEAM_ID, saId }));
const del = (saId = SA_ID) => DELETE(createRequest("DELETE", URL_), createParams({ teamId: TEAM_ID, saId }));

/** The locked account row (lockServiceAccount), or none; and its live grants. */
function lockedRow(fp: string | null, opts: { missing?: boolean; live?: number } = {}) {
  mockQueryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
    if (strings.join("").includes("service_account_entry_grants")) {
      return Array.from({ length: opts.live ?? 0 }, (_, i) => ({ id: `grant-${i}` }));
    }
    return opts.missing
      ? []
      : [{ id: SA_ID, is_active: true, team_id: TEAM_ID, deactivated_via: null, ecdh_public_key_fingerprint: fp, ecdh_public_key_registered_at: fp ? new Date() : null }];
  });
}

const writerParams = () => mockLockTeamWriter.mock.calls[0]?.[2];

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue({ user: { id: ACTOR_ID } });
  mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
  mockResolveScope.mockResolvedValue({ actorUserId: ACTOR_ID, scope: SCOPE });
  mockStepUp.mockResolvedValue(null);
  mockLimiterCheck.mockResolvedValue({ allowed: true });
  mockLockTeamWriter.mockResolvedValue(undefined);
  mockGrantCount.mockResolvedValue(0);
  mockSaUpdate.mockResolvedValue({ id: SA_ID });
  const tx = {
    $queryRaw: mockQueryRaw,
    serviceAccount: { update: mockSaUpdate },
    serviceAccountEntryGrant: { count: mockGrantCount },
  };
  mockWithTenantRls.mockImplementation(async (_p: unknown, _t: unknown, fn: (tx: unknown) => unknown) => fn(tx));
});

describe("PUT /api/teams/[teamId]/service-accounts/[saId]/public-key", () => {
  it("registers under the lock with the policy and the team key (D2); audited in-tx with team scope", async () => {
    const jwk = await makeJwk();
    lockedRow(null, { live: 2 });
    const { status, json } = await parseResponse(await put({ publicKeyJwk: jwk.publicJwk }));

    expect(status).toBe(200);
    expect(json.fingerprint).toBe(jwk.fingerprint);
    expect(writerParams()).toEqual({
      tenantId: TENANT_ID, teamId: TEAM_ID, actorId: ACTOR_ID, requirePolicy: true, requireTeamKey: true,
    });
    // The row lock is scoped to the team.
    expect(mockQueryRaw.mock.calls[0].slice(1)).toEqual([SA_ID, TENANT_ID, TEAM_ID, TEAM_ID]);
    expect(mockSaUpdate.mock.calls[0][0].where).toEqual({ id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID });
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({
        action: "SERVICE_ACCOUNT_KEY_REGISTER", scope: "TEAM", teamId: TEAM_ID,
        metadata: { fingerprint: jwk.fingerprint, invalidatedGrantCount: 2 },
      }),
    );
  });

  it("answers SA_TEAM_KEY_REQUIRED when the actor lacks the current team key, changing nothing", async () => {
    const jwk = await makeJwk();
    lockedRow(null);
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.TEAM_KEY));
    const { status, json } = await parseResponse(await put({ publicKeyJwk: jwk.publicJwk }));
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_KEY_REQUIRED");
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it("answers SA_TEAM_MANAGEMENT_DISABLED when the policy is off", async () => {
    const jwk = await makeJwk();
    lockedRow(null);
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED));
    const { status, json } = await parseResponse(await put({ publicKeyJwk: jwk.publicJwk }));
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("answers TEAM_BUSY when the rotation lock wait runs out", async () => {
    const jwk = await makeJwk();
    lockedRow(null);
    mockLockTeamWriter.mockRejectedValue(new TeamRotationInProgressError());
    const res = await put({ publicKeyJwk: jwk.publicJwk });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("TEAM_BUSY");
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("answers 404 from the lock for an SA out of the team scope", async () => {
    const jwk = await makeJwk();
    lockedRow(null, { missing: true });
    expect((await put({ publicKeyJwk: jwk.publicJwk })).status).toBe(404);
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("answers 404 for a non-UUID id before step-up", async () => {
    expect((await put({ publicKeyJwk: "{}" }, "not-a-uuid")).status).toBe(404);
    expect(mockStepUp).not.toHaveBeenCalled();
  });

  // A valid key on an SA whose lock would succeed: a bypassed check would reach the write.
  it("refuses without step-up, before the limiter, the lock and the write", async () => {
    const jwk = await makeJwk();
    lockedRow(null, { live: 2 });
    mockStepUp.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    const { status, json } = await parseResponse(await put({ publicKeyJwk: jwk.publicJwk }));
    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockLimiterCheck).not.toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it("answers 429 when the key limiter refuses, before the lock and the write", async () => {
    const jwk = await makeJwk();
    lockedRow(null, { live: 2 });
    mockLimiterCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
    expect((await put({ publicKeyJwk: jwk.publicJwk })).status).toBe(429);
    expect(mockLimiterCheck).toHaveBeenCalledWith(`rl:sa_public_key:${TENANT_ID}:${ACTOR_ID}`);
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it("refuses an unknown body field with 400", async () => {
    const jwk = await makeJwk();
    expect((await put({ publicKeyJwk: jwk.publicJwk, teamId: TEAM_ID })).status).toBe(400);
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/teams/[teamId]/service-accounts/[saId]/public-key", () => {
  it("clears under the lock with the policy and the team key; audited in-tx", async () => {
    lockedRow("a".repeat(64), { live: 1 });
    expect((await del()).status).toBe(200);
    expect(writerParams()).toMatchObject({ requirePolicy: true, requireTeamKey: true });
    expect(mockSaUpdate.mock.calls[0][0]).toMatchObject({
      where: { id: SA_ID, tenantId: TENANT_ID, teamId: TEAM_ID },
      data: { ecdhPublicKey: null, ecdhPublicKeyFingerprint: null, ecdhPublicKeyRegisteredAt: null },
    });
    expect(mockLogAuditInTx).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_ID,
      expect.objectContaining({ action: "SERVICE_ACCOUNT_KEY_CLEAR", scope: "TEAM", teamId: TEAM_ID }),
    );
  });

  it("answers SA_TEAM_KEY_REQUIRED when the actor lacks the current team key", async () => {
    lockedRow("a".repeat(64));
    mockLockTeamWriter.mockRejectedValue(new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.TEAM_KEY));
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(403);
    expect(json.error).toBe("SA_TEAM_KEY_REQUIRED");
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });

  it("answers 404 from the lock for an SA out of scope", async () => {
    lockedRow(null, { missing: true });
    expect((await del()).status).toBe(404);
  });

  // A live key with live grants: a bypassed step-up would clear it and audit.
  it("refuses without step-up, before the limiter, the lock and the write", async () => {
    lockedRow("a".repeat(64), { live: 1 });
    mockStepUp.mockResolvedValue(NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: 403 }));
    const { status, json } = await parseResponse(await del());
    expect(status).toBe(403);
    expect(json.error).toBe("SESSION_STEP_UP_REQUIRED");
    expect(mockLimiterCheck).not.toHaveBeenCalled();
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
    expect(mockLogAuditInTx).not.toHaveBeenCalled();
  });

  it("writes nothing when no key is registered", async () => {
    lockedRow(null);
    expect((await del()).status).toBe(200);
    expect(mockSaUpdate).not.toHaveBeenCalled();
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
    lockedRow("a".repeat(64), { live: 1 });
    mockResolveScope.mockResolvedValue(NextResponse.json({ error: "FORBIDDEN" }, { status: 403 }));
    expect((await del()).status).toBe(403);
    expect(mockResolveScope).toHaveBeenCalledWith(ACTOR_ID, TEAM_ID);
    expect(mockLockTeamWriter).not.toHaveBeenCalled();
    expect(mockSaUpdate).not.toHaveBeenCalled();
  });
});
