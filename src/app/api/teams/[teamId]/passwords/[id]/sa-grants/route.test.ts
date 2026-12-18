import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTeamPermission,
  MockTeamAuthError,
  mockWithTeamTenantRls,
  mockRequireRecentSession,
  mockReadCheck,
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
  mockReadCheck: vi.fn(),
  mockWriteCheck: vi.fn(),
  mockLogAuditInTx: vi.fn(),
}));

const txMock = {
  $queryRaw: vi.fn(),
  teamMember: { findFirst: vi.fn() },
  teamPasswordEntry: { findUnique: vi.fn() },
  serviceAccountEntryGrant: { findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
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
vi.mock("@/lib/security/rate-limiters", () => ({
  saGrantReadLimiter: { check: mockReadCheck },
  saGrantWriteLimiter: { check: mockWriteCheck },
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditInTx: mockLogAuditInTx,
  teamAuditBase: vi.fn((_req, userId, teamId) => ({ scope: "TEAM", userId, teamId })),
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (fn: (...args: unknown[]) => unknown) => fn,
}));

import { GET, POST } from "./route";
import { SA_GRANT_FIXTURE_MATRIX, SA_GRANT_FINGERPRINT, SA_GRANT_ITEM_KEY_ID } from "@/__tests__/helpers/sa-grant-fixtures";

const TEAM = "11111111-1111-4111-8111-111111111111";
const ENTRY = "22222222-2222-4222-8222-222222222222";
const SA = "33333333-3333-4333-8333-333333333333";
const USER = "user-1";
const URL_ = `http://localhost/api/teams/${TEAM}/passwords/${ENTRY}/sa-grants`;

let ephemeralJwk: string;
let privateJwk: string;
beforeEach(async () => {
  if (ephemeralJwk) return;
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  ephemeralJwk = JSON.stringify({ kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y });
  privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
});

const body = (over: Record<string, unknown> = {}) => ({
  serviceAccountId: SA,
  itemKeyId: SA_GRANT_ITEM_KEY_ID,
  recipientKeyFingerprint: SA_GRANT_FINGERPRINT,
  ephemeralPublicKey: ephemeralJwk,
  hkdfSalt: "5".repeat(64),
  encryptedItemKey: "6".repeat(64),
  itemKeyIv: "7".repeat(24),
  itemKeyAuthTag: "8".repeat(32),
  wrapVersion: 1,
  ...over,
});

const post = (b: unknown = body(), entryId = ENTRY) =>
  POST(createRequest("POST", URL_, { body: b }), createParams({ teamId: TEAM, id: entryId }));
const get = () => GET(createRequest("GET", URL_), createParams({ teamId: TEAM, id: ENTRY }));

const LOCKED_ENTRY = { item_key_version: 1, item_key_id: SA_GRANT_ITEM_KEY_ID, deleted_at: null };
const LOCKED_SA = { is_active: true, ecdh_public_key_fingerprint: SA_GRANT_FINGERPRINT };

function arrangeLocks(entry: unknown = LOCKED_ENTRY, sa: unknown = LOCKED_SA) {
  txMock.$queryRaw.mockReset();
  txMock.$queryRaw.mockResolvedValueOnce(entry ? [entry] : []).mockResolvedValueOnce(sa ? [sa] : []);
}

describe("sa-grants (entry): shared setup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: USER } });
    mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
    mockRequireRecentSession.mockResolvedValue(null);
    mockReadCheck.mockResolvedValue({ allowed: true });
    mockWriteCheck.mockResolvedValue({ allowed: true });
    mockWithTeamTenantRls.mockImplementation(async (_t: string, fn: (tenantId: string, tx: unknown) => unknown) => fn("tenant-1", txMock));
    txMock.teamMember.findFirst.mockResolvedValue({ role: "ADMIN" });
    arrangeLocks();
    txMock.serviceAccountEntryGrant.findUnique.mockResolvedValue(null);
    txMock.serviceAccountEntryGrant.create.mockResolvedValue({ id: "new-grant" });
    txMock.serviceAccountEntryGrant.update.mockResolvedValue({ id: "g-1" });
  });

  describe("GET", () => {
    beforeEach(() => {
      txMock.teamPasswordEntry.findUnique.mockResolvedValue({ teamId: TEAM, itemKeyId: SA_GRANT_ITEM_KEY_ID, deletedAt: null });
      txMock.serviceAccountEntryGrant.findMany.mockResolvedValue([]);
    });

    it("returns 401 / 403 / 429 before any read", async () => {
      mockAuth.mockResolvedValue(null);
      expect((await get()).status).toBe(401);
      mockAuth.mockResolvedValue({ user: { id: USER } });
      mockRequireTeamPermission.mockRejectedValue(new MockTeamAuthError("FORBIDDEN", 403));
      expect((await get()).status).toBe(403);
      mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
      mockReadCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
      expect((await get()).status).toBe(429);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });

    it("returns 404 for an entry of another team", async () => {
      txMock.teamPasswordEntry.findUnique.mockResolvedValue({ teamId: "other", itemKeyId: null, deletedAt: null });
      expect((await get()).status).toBe(404);
    });

    it("lists the entry's grants with the adjudicator's status, scoped to the entry, team and tenant", async () => {
      const rows = SA_GRANT_FIXTURE_MATRIX.map((c) => c.row());
      // The entry the route read is the live one; per-row entry facts do not apply here.
      txMock.serviceAccountEntryGrant.findMany.mockResolvedValue(rows.map((r) => ({ ...r, entry: undefined })));
      txMock.teamPasswordEntry.findUnique.mockResolvedValue({ teamId: TEAM, itemKeyId: SA_GRANT_ITEM_KEY_ID, deletedAt: null });

      const res = await get();
      const text = await res.text();
      const json = JSON.parse(text);

      expect(res.status).toBe(200);
      expect(txMock.serviceAccountEntryGrant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { entryId: ENTRY, teamId: TEAM, tenantId: "tenant-1" } }),
      );
      const select = txMock.serviceAccountEntryGrant.findMany.mock.calls[0][0].select;
      expect(select).not.toHaveProperty("createdBy");
      expect(select).not.toHaveProperty("encryptedItemKey");
      expect(json.grants).toHaveLength(rows.length);
      expect(json.grants[0]).toMatchObject({ serviceAccountId: expect.any(String), serviceAccountName: "z1mn-soma", status: "live", reason: null });
      expect(text).not.toContain("wrapped-ik");
    });
  });

  describe("POST: auth, step-up, limiter", () => {
    it("returns 401 without a session and 403 without TEAM_UPDATE; nothing is written", async () => {
      mockAuth.mockResolvedValue(null);
      expect((await post()).status).toBe(401);
      mockAuth.mockResolvedValue({ user: { id: USER } });
      mockRequireTeamPermission.mockRejectedValue(new MockTeamAuthError("FORBIDDEN", 403));
      expect((await post()).status).toBe(403);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    });

    it("returns the step-up refusal before the limiter and any write", async () => {
      mockRequireRecentSession.mockResolvedValue(new Response(JSON.stringify({ error: "SESSION_STEP_UP_REQUIRED" }), { status: 403 }));
      expect((await post()).status).toBe(403);
      expect(mockWriteCheck).not.toHaveBeenCalled();
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });

    it("returns 429 before the lookup, keyed by team and user", async () => {
      mockWriteCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
      expect((await post()).status).toBe(429);
      expect(mockWriteCheck).toHaveBeenCalledWith(`rl:team_sa_grant_write:${TEAM}:${USER}`);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });
  });

  describe("POST: body validation", () => {
    it.each([
      ["unknown member", { extra: 1 }],
      ["non-uuid service account", { serviceAccountId: "x" }],
      ["short fingerprint", { recipientKeyFingerprint: "abc" }],
      ["short salt", { hkdfSalt: "ab" }],
      ["short wrapped key", { encryptedItemKey: "ab" }],
      ["short iv", { itemKeyIv: "ab" }],
      ["short auth tag", { itemKeyAuthTag: "ab" }],
      ["wrapVersion outside the allowlist", { wrapVersion: 2 }],
      ["non-integer wrapVersion", { wrapVersion: 1.5 }],
    ])("rejects %s with 400 and writes nothing", async (_n, over) => {
      const res = await post(body(over));
      expect(res.status).toBe(400);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });

    it("rejects a private ephemeral key with 400 and never echoes it", async () => {
      const res = await post(body({ ephemeralPublicKey: privateJwk }));
      const text = await res.text();
      expect(res.status).toBe(400);
      expect(text).toContain("PrivateKeySupplied");
      expect(text).not.toContain(JSON.parse(privateJwk).d);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });

    it("rejects a malformed ephemeral key with 400", async () => {
      expect((await post(body({ ephemeralPublicKey: "{}" }))).status).toBe(400);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });

    it("returns 404 for a non-uuid entry id", async () => {
      expect((await post(body(), "nope")).status).toBe(404);
      expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    });
  });

  describe("POST: stale-input table (C5 adjudication)", () => {
    const refused = async (res: Response, status: number, error: string) => {
      expect(res.status).toBe(status);
      expect((await res.json()).error).toBe(error);
      expect(txMock.serviceAccountEntryGrant.create).not.toHaveBeenCalled();
      expect(txMock.serviceAccountEntryGrant.update).not.toHaveBeenCalled();
      expect(mockLogAuditInTx).not.toHaveBeenCalled();
    };

    it("409 SA_GRANT_STALE_INPUT when the entry's ItemKey is not the submitted one, before the write", async () => {
      arrangeLocks({ item_key_version: 1, item_key_id: "99999999-9999-4999-8999-999999999999" });
      await refused(await post(), 409, "SA_GRANT_STALE_INPUT");
    });

    it("409 SA_GRANT_STALE_INPUT when the entry has no ItemKey id", async () => {
      arrangeLocks({ item_key_version: 1, item_key_id: null });
      await refused(await post(), 409, "SA_GRANT_STALE_INPUT");
    });

    it("409 SA_GRANT_STALE_INPUT when the SA's fingerprint differs from the submitted one", async () => {
      arrangeLocks(LOCKED_ENTRY, { is_active: true, ecdh_public_key_fingerprint: "b".repeat(64) });
      await refused(await post(), 409, "SA_GRANT_STALE_INPUT");
    });

    it("409 SA_GRANT_STALE_INPUT when the SA has no key", async () => {
      arrangeLocks(LOCKED_ENTRY, { is_active: true, ecdh_public_key_fingerprint: null });
      await refused(await post(), 409, "SA_GRANT_STALE_INPUT");
    });

    it("409 SA_INACTIVE for an inactive SA", async () => {
      arrangeLocks(LOCKED_ENTRY, { is_active: false, ecdh_public_key_fingerprint: SA_GRANT_FINGERPRINT });
      await refused(await post(), 409, "SA_INACTIVE");
    });

    it("409 ENTRY_UPGRADE_REQUIRED for a legacy (v0) entry", async () => {
      arrangeLocks({ item_key_version: 0, item_key_id: null });
      await refused(await post(), 409, "ENTRY_UPGRADE_REQUIRED");
    });

    it("404 when the entry is not in the team, and when the SA is not bound to the team or tenant", async () => {
      arrangeLocks(null);
      await refused(await post(), 404, "NOT_FOUND");
      arrangeLocks(LOCKED_ENTRY, null);
      await refused(await post(), 404, "NOT_FOUND");
    });

    it("403 ACTOR_NOT_PERMITTED when the actor lost TEAM_UPDATE under the locks", async () => {
      txMock.teamMember.findFirst.mockResolvedValue({ role: "MEMBER" });
      await refused(await post(), 403, "ACTOR_NOT_PERMITTED");
    });

    it("locks the entry before the service account (lock order)", async () => {
      await post();
      const sql = txMock.$queryRaw.mock.calls.map((c) => (c[0] as readonly string[]).join("?"));
      expect(sql).toHaveLength(2);
      expect(sql[0]).toContain("team_password_entries");
      expect(sql[0]).toContain("FOR UPDATE");
      expect(sql[1]).toContain("service_accounts");
      expect(sql[1]).toContain("FOR SHARE");
    });
  });

  describe("POST: write", () => {
    it("201 creates a grant with canonical wrap fields and audits SA_ENTRY_GRANT_CREATE in the tx", async () => {
      const res = await post();
      const json = await res.json();

      expect(res.status).toBe(201);
      expect(json).toEqual({ id: "new-grant", serviceAccountId: SA, status: "live" });
      const data = txMock.serviceAccountEntryGrant.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        tenantId: "tenant-1",
        teamId: TEAM,
        serviceAccountId: SA,
        entryId: ENTRY,
        createdById: USER,
        itemKeyId: SA_GRANT_ITEM_KEY_ID,
        recipientKeyFingerprint: SA_GRANT_FINGERPRINT,
        wrapVersion: 1,
      });
      expect(JSON.parse(data.ephemeralPublicKey)).toEqual(JSON.parse(ephemeralJwk));
      expect(mockLogAuditInTx).toHaveBeenCalledTimes(1);
      expect(mockLogAuditInTx).toHaveBeenCalledWith(
        txMock,
        "tenant-1",
        expect.objectContaining({
          scope: "TEAM",
          teamId: TEAM,
          action: "SA_ENTRY_GRANT_CREATE",
          targetId: ENTRY,
          metadata: { grantId: "new-grant", serviceAccountId: SA, fingerprint: SA_GRANT_FINGERPRINT },
        }),
      );
    });

    it("answers the adjudicator's paused status for a grant on a trashed entry", async () => {
      arrangeLocks({ ...LOCKED_ENTRY, deleted_at: new Date("2026-12-10T00:00:00Z") });
      const res = await post();

      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ id: "new-grant", serviceAccountId: SA, status: "paused" });
    });

    it("reads deleted_at in the locked entry read", async () => {
      await post();
      const sql = (txMock.$queryRaw.mock.calls[0][0] as readonly string[]).join("?");
      expect(sql).toMatch(/SELECT[^]*deleted_at[^]*FOR UPDATE/);
    });

    it("200 refreshes an existing grant: clears invalidation, sets refreshedAt/By, audits SA_ENTRY_GRANT_REFRESH", async () => {
      txMock.serviceAccountEntryGrant.findUnique.mockResolvedValue({ id: "g-1", recipientKeyFingerprint: SA_GRANT_FINGERPRINT });
      const res = await post();

      expect(res.status).toBe(200);
      expect((await res.json()).id).toBe("g-1");
      expect(txMock.serviceAccountEntryGrant.create).not.toHaveBeenCalled();
      const upd = txMock.serviceAccountEntryGrant.update.mock.calls[0][0];
      expect(upd.where).toEqual({ id: "g-1" });
      expect(upd.data).toMatchObject({ invalidatedAt: null, invalidatedReason: null, refreshedById: USER });
      expect(upd.data.refreshedAt).toBeInstanceOf(Date);
      const meta = mockLogAuditInTx.mock.calls[0][2];
      expect(meta.action).toBe("SA_ENTRY_GRANT_REFRESH");
      expect(meta.metadata).toEqual({ grantId: "g-1", serviceAccountId: SA, fingerprint: SA_GRANT_FINGERPRINT });
    });

    it("adds the previous fingerprint to the REFRESH audit when the recipient key changed", async () => {
      txMock.serviceAccountEntryGrant.findUnique.mockResolvedValue({ id: "g-1", recipientKeyFingerprint: "c".repeat(64) });
      await post();
      expect(mockLogAuditInTx.mock.calls[0][2].metadata).toEqual({
        grantId: "g-1",
        serviceAccountId: SA,
        fingerprint: SA_GRANT_FINGERPRINT,
        previousFingerprint: "c".repeat(64),
      });
    });

    it("never accepts or stores a client-chosen tenant/team: create uses the route's team and the tx tenant", async () => {
      await post();
      const data = txMock.serviceAccountEntryGrant.create.mock.calls[0][0].data;
      expect(data.teamId).toBe(TEAM);
      expect(data.tenantId).toBe("tenant-1");
    });
  });
});
