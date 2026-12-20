/**
 * Integration test (real DB): the team service-account routes and the moved
 * tenant routes (docs/archive/review/team-admin-service-accounts-plan.md, B3).
 *
 * - C1/FR6: with the tenant policy off a team create is refused and writes
 *   nothing, while deactivation and token revocation still work; with it on
 *   the create binds the SA to the team and audits it TEAM-scoped (C7).
 * - D5 through the real routes: a team deactivation stamps TEAM and the team
 *   may reactivate it; a tenant `isActive: false` on that SA moves it to TENANT
 *   and a later team reactivation is refused SA_TENANT_DEACTIVATED; a team
 *   `isActive: false` plus a rename leaves TENANT alone (no laundering).
 *   Containment of a member whose SA the team deactivated stamps CONTAINMENT and
 *   the team reactivation is then refused (D-B2-9).
 * - D1: a revoked TENANT token is a footprint — the team delete and reactivate
 *   are refused SA_TENANT_FOOTPRINT and the list's hasTenantFootprint agrees;
 *   an SA with only TEAM tokens is deleted.
 * - FR4/C4: a team token is issued as TEAM with FR4's scopes only.
 * - D2: a key PUT by an actor whose team key is pending is refused
 *   SA_TEAM_KEY_REQUIRED and the key is unchanged.
 * - FR3: another team's SA answers 404.
 *
 * Production routes run on the app role under FORCE RLS; only auth, step-up,
 * rate limits and the team network policy are mocked. Audit rows are read from
 * audit_outbox, so the outbox worker must not drain the scratch database.
 *
 * Run: npm run test:integration -- team-admin-sa-routes
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { assertRlsApplies, createTestContext, setBypassRlsGucs, type TestContext } from "./helpers";
import { requestWithSession, seedSession } from "./session-request";

const mockAuth = vi.fn();
vi.mock("@/auth", () => ({ auth: (...args: unknown[]) => mockAuth(...args) }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: async () => null,
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({
    check: async () => ({ allowed: true, retryAfterMs: 0 }),
    clear: () => {},
  }),
}));
vi.mock("@/lib/auth/policy/access-restriction", () => ({ enforceAccessRestriction: async () => null }));
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchTenantWebhook: vi.fn() }));

import { GET as manageGet, POST as managePost } from "@/app/api/teams/[teamId]/service-accounts/manage/route";
import { GET as teamSaGet, PUT as teamSaPut, DELETE as teamSaDelete } from "@/app/api/teams/[teamId]/service-accounts/[saId]/route";
import { POST as teamTokenPost } from "@/app/api/teams/[teamId]/service-accounts/[saId]/tokens/route";
import { DELETE as teamTokenDelete } from "@/app/api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId]/route";
import { PUT as teamKeyPut } from "@/app/api/teams/[teamId]/service-accounts/[saId]/public-key/route";
import { PUT as tenantSaPut } from "@/app/api/tenant/service-accounts/[id]/route";
import { prisma } from "@/lib/prisma";
import { withTenantRls } from "@/lib/tenant-rls";
import { containMemberInTx, toContainmentRequest } from "@/lib/tenant/member-containment";
import { hashToken } from "@/lib/crypto/crypto-server";
import { AUDIT_ACTION } from "@/lib/constants/audit/audit";

const hex = (n: number) => randomBytes(n).toString("hex");
const BASE = "http://localhost";

type Fx = {
  tenantId: string;
  teamId: string;
  /** Team ADMIN holding the team key, tenant MEMBER (FR2). */
  actor: string;
  cookie: string;
  /** Tenant OWNER, for the tenant surface. */
  owner: string;
};

describe("team service-account routes — real-DB integration", () => {
  let ctx: TestContext;
  const cellTenants: string[] = [];

  beforeAll(async () => {
    ctx = await createTestContext();
    await assertRlsApplies(prisma);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    for (const t of cellTenants.splice(0)) await ctx.deleteTestData(t);
  });

  // ── Fixtures (superuser) ──────────────────────────────────────

  async function sql<T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> {
    return ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<T[]>(text, ...params);
    });
  }

  async function tenantUser(tenantId: string, role: "OWNER" | "ADMIN" | "MEMBER"): Promise<string> {
    const id = await ctx.createUser(tenantId);
    await sql(`UPDATE tenant_members SET role = $2::"TenantRole" WHERE tenant_id = $1::uuid AND user_id = $3::uuid`, tenantId, role, id);
    return id;
  }

  async function teamMember(f: { tenantId: string; teamId: string }, userId: string, role: string, keyDistributed = true) {
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"TeamRole", $6, now() - interval '2 hours', now())`,
      randomUUID(), f.teamId, userId, f.tenantId, role, keyDistributed,
    );
  }

  async function newTeam(tenantId: string): Promise<string> {
    const teamId = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
      teamId, tenantId, `team-${teamId.slice(0, 8)}`,
    );
    return teamId;
  }

  async function fixture(o: { policy?: boolean; keyDistributed?: boolean } = {}): Promise<Fx> {
    const tenantId = await ctx.createTenant();
    cellTenants.push(tenantId);
    await sql(`UPDATE tenants SET allow_team_service_account_management = $2 WHERE id = $1::uuid`, tenantId, o.policy ?? true);
    const teamId = await newTeam(tenantId);
    const actor = await tenantUser(tenantId, "MEMBER");
    await teamMember({ tenantId, teamId }, actor, "ADMIN", o.keyDistributed ?? true);
    const owner = await tenantUser(tenantId, "OWNER");
    const cookie = await seedSession(ctx, actor, tenantId);
    return { tenantId, teamId, actor, cookie, owner };
  }

  async function serviceAccount(
    f: Fx,
    o: { teamId?: string | null; creator?: string; isActive?: boolean; via?: string | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, is_active, deactivated_via, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7::"SaDeactivationSource", now(), now())`,
      id, f.tenantId, o.teamId === undefined ? f.teamId : o.teamId, `sa-${id.slice(0, 8)}`, o.creator ?? f.actor,
      o.isActive ?? true, o.via ?? null,
    );
    return id;
  }

  async function token(f: Fx, saId: string, o: { issuedVia: "TENANT" | "TEAM"; revoked?: boolean; creator?: string }): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
         revoked_at, created_by_id, issued_via, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'sa_abcd', 'tok', 'grants:read', now() + interval '30 days',
         CASE WHEN $5 THEN now() ELSE NULL END, $6::uuid, $7::"SaTokenIssuer", now())`,
      id, saId, f.tenantId, hashToken(`sa_${hex(24)}`), o.revoked ?? false, o.creator ?? f.actor, o.issuedVia,
    );
    return id;
  }

  async function saState(id: string): Promise<{ is_active: boolean; via: string | null; team_id: string | null } | undefined> {
    const [row] = await sql<{ is_active: boolean; via: string | null; team_id: string | null }>(
      `SELECT is_active, deactivated_via::text AS via, team_id FROM service_accounts WHERE id = $1::uuid`,
      id,
    );
    return row;
  }

  async function auditRows(tenantId: string): Promise<{ action: string; scope: string; teamId?: string; targetId: string }[]> {
    const rows = await sql<{ payload: string }>(
      `SELECT payload::text AS payload FROM audit_outbox WHERE tenant_id = $1::uuid ORDER BY created_at, id`,
      tenantId,
    );
    return rows.map((r) => JSON.parse(r.payload));
  }

  // ── Requests ──────────────────────────────────────────────────

  const asActor = (f: Fx) => mockAuth.mockResolvedValue({ user: { id: f.actor } });

  function teamReq(f: Fx, path: string, method: string, body?: unknown): NextRequest {
    asActor(f);
    return requestWithSession(f.cookie, `${BASE}/api/teams/${f.teamId}/service-accounts${path}`, { method, body });
  }

  const put = (f: Fx, saId: string, body: unknown) =>
    teamSaPut(teamReq(f, `/${saId}`, "PUT", body), { params: Promise.resolve({ teamId: f.teamId, saId }) });

  const del = (f: Fx, saId: string) =>
    teamSaDelete(teamReq(f, `/${saId}`, "DELETE"), { params: Promise.resolve({ teamId: f.teamId, saId }) });

  async function tenantPut(f: Fx, saId: string, body: unknown) {
    const cookie = await seedSession(ctx, f.owner, f.tenantId);
    mockAuth.mockResolvedValue({ user: { id: f.owner } });
    return tenantSaPut(
      requestWithSession(cookie, `${BASE}/api/tenant/service-accounts/${saId}`, { method: "PUT", body }),
      { params: Promise.resolve({ id: saId }) },
    );
  }

  // ── C1 / FR6 / C7 ─────────────────────────────────────────────

  it("policy off: create refused SA_TEAM_MANAGEMENT_DISABLED with no row and no audit; deactivate and token revoke still work", async () => {
    const f = await fixture({ policy: false });
    const res = await managePost(teamReq(f, "/manage", "POST", { name: "ops-backup" }), { params: Promise.resolve({ teamId: f.teamId }) });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
    expect(await sql(`SELECT 1 FROM service_accounts WHERE tenant_id = $1::uuid AND name = 'ops-backup'`, f.tenantId)).toHaveLength(0);
    expect((await auditRows(f.tenantId)).filter((r) => r.action === AUDIT_ACTION.SERVICE_ACCOUNT_CREATE)).toHaveLength(0);

    // A tenant-created SA bound to the team (FR6: containment covers every SA bound to the team).
    const sa = await serviceAccount(f, { creator: f.owner });
    const tok = await token(f, sa, { issuedVia: "TENANT", creator: f.owner });
    expect((await put(f, sa, { isActive: false })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TEAM" });
    const revoke = await teamTokenDelete(teamReq(f, `/${sa}/tokens/${tok}`, "DELETE"), {
      params: Promise.resolve({ teamId: f.teamId, saId: sa, tokenId: tok }),
    });
    expect(revoke.status).toBe(200);
    const [row] = await sql<{ reason: string | null }>(`SELECT revoked_reason::text AS reason FROM service_account_tokens WHERE id = $1::uuid`, tok);
    expect(row.reason).toBe("MANUAL");

    // The rename half of a PUT is still policy-gated.
    const rename = await put(f, sa, { name: "renamed" });
    expect(rename.status).toBe(403);
    expect((await rename.json()).error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
  });

  it("policy on: create binds the SA to the team and audits it TEAM-scoped in the transaction", async () => {
    const f = await fixture();
    const res = await managePost(teamReq(f, "/manage", "POST", { name: "ops-backup" }), { params: Promise.resolve({ teamId: f.teamId }) });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(await saState(body.id)).toMatchObject({ is_active: true, team_id: f.teamId });
    const audit = (await auditRows(f.tenantId)).find((r) => r.action === AUDIT_ACTION.SERVICE_ACCOUNT_CREATE);
    expect(audit).toMatchObject({ scope: "TEAM", teamId: f.teamId, targetId: body.id });

    const list = await manageGet(teamReq(f, "/manage", "GET"), { params: Promise.resolve({ teamId: f.teamId }) });
    const listed = await list.json();
    expect(listed.managementEnabled).toBe(true);
    expect(listed.serviceAccounts.map((s: { id: string }) => s.id)).toEqual([body.id]);
  });

  it("refuses a supplied teamId with 400 (I2)", async () => {
    const f = await fixture();
    const other = await newTeam(f.tenantId);
    const res = await managePost(teamReq(f, "/manage", "POST", { name: "x", teamId: other }), { params: Promise.resolve({ teamId: f.teamId }) });
    expect(res.status).toBe(400);
    expect(await sql(`SELECT 1 FROM service_accounts WHERE tenant_id = $1::uuid`, f.tenantId)).toHaveLength(0);
  });

  // ── D5 ───────────────────────────────────────────────────────

  it("a team deactivation stamps TEAM and the team may reactivate it, clearing the source", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f);
    expect((await put(f, sa, { isActive: false })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TEAM" });
    expect((await put(f, sa, { isActive: true })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: true, via: null });
  });

  it("a tenant isActive: false on a TEAM-deactivated SA moves it to TENANT; the team reactivation is then refused", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f, { isActive: false, via: "TEAM" });
    expect((await tenantPut(f, sa, { isActive: false })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TENANT" });

    const res = await put(f, sa, { isActive: true });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SA_TENANT_DEACTIVATED");
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TENANT" });

    // A tenant reactivation is allowed and clears the source.
    expect((await tenantPut(f, sa, { isActive: true })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: true, via: null });
  });

  it.each(["TENANT", "CONTAINMENT", null])(
    "a team isActive: false plus a rename leaves source %s alone, and the reactivation is refused",
    async (via) => {
      const f = await fixture();
      const sa = await serviceAccount(f, { isActive: false, via });
      expect((await put(f, sa, { isActive: false, name: `renamed-${randomUUID().slice(0, 6)}` })).status).toBe(200);
      expect((await saState(sa))?.via).toBe(via);
      const res = await put(f, sa, { isActive: true });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("SA_TENANT_DEACTIVATED");
    },
  );

  it("containment of a member whose SA the team deactivated stamps CONTAINMENT; the team reactivation is then refused (D-B2-9)", async () => {
    const f = await fixture();
    const target = await tenantUser(f.tenantId, "MEMBER");
    await teamMember(f, target, "ADMIN");
    const sa = await serviceAccount(f, { creator: target, isActive: false, via: "TEAM" });

    const request = toContainmentRequest({ revoke: { serviceAccountIds: [sa] } });
    if (!request) throw new Error("containment request names nothing");
    await withTenantRls(prisma, f.tenantId, (tx) =>
      containMemberInTx(tx, {
        req: new NextRequest(`${BASE}/api/tenant/members/${target}/passkeys`, { method: "DELETE" }),
        actorUserId: f.owner,
        tenantId: f.tenantId,
        targetUserId: target,
        request,
        role: "OWNER",
      }),
    );
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "CONTAINMENT" });

    const res = await put(f, sa, { isActive: true });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SA_TENANT_DEACTIVATED");
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "CONTAINMENT" });
  });

  // ── D1 ───────────────────────────────────────────────────────

  it("a revoked TENANT token is a footprint: delete and reactivate refused, and the list agrees", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f, { isActive: false, via: "TEAM" });
    await token(f, sa, { issuedVia: "TENANT", revoked: true, creator: f.owner });
    const clean = await serviceAccount(f, { isActive: false, via: "TEAM" });
    await token(f, clean, { issuedVia: "TEAM" });

    const list = await (await manageGet(teamReq(f, "/manage", "GET"), { params: Promise.resolve({ teamId: f.teamId }) })).json();
    const footprint = Object.fromEntries(list.serviceAccounts.map((s: { id: string; hasTenantFootprint: boolean }) => [s.id, s.hasTenantFootprint]));
    expect(footprint).toEqual({ [sa]: true, [clean]: false });

    const view = await (await teamSaGet(teamReq(f, `/${sa}`, "GET"), { params: Promise.resolve({ teamId: f.teamId, saId: sa }) })).json();
    expect(view.hasTenantFootprint).toBe(true);

    for (const res of [await put(f, sa, { isActive: true }), await del(f, sa)]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("SA_TENANT_FOOTPRINT");
    }
    expect(await saState(sa)).toMatchObject({ is_active: false });

    // Only TEAM tokens: the delete goes through.
    expect((await del(f, clean)).status).toBe(200);
    expect(await saState(clean)).toBeUndefined();
  });

  // ── FR4 / C4 ─────────────────────────────────────────────────

  it("issues a TEAM token with FR4 scopes and refuses access-request:create", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f);
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const call = (scope: string[]) =>
      teamTokenPost(teamReq(f, `/${sa}/tokens`, "POST", { name: "ci", scope, expiresAt }), {
        params: Promise.resolve({ teamId: f.teamId, saId: sa }),
      });

    expect((await call(["access-request:create"])).status).toBe(400);
    const ok = await call(["grants:read"]);
    expect(ok.status).toBe(201);
    const [row] = await sql<{ issued_via: string; created_by_id: string }>(
      `SELECT issued_via::text AS issued_via, created_by_id FROM service_account_tokens WHERE service_account_id = $1::uuid`,
      sa,
    );
    expect(row).toEqual({ issued_via: "TEAM", created_by_id: f.actor });
  });

  // ── D2 ───────────────────────────────────────────────────────

  it("a key PUT by an actor whose team key is pending is refused SA_TEAM_KEY_REQUIRED and changes nothing", async () => {
    const f = await fixture({ keyDistributed: false });
    const sa = await serviceAccount(f);
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const res = await teamKeyPut(
      teamReq(f, `/${sa}/public-key`, "PUT", { publicKeyJwk: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }) }),
      { params: Promise.resolve({ teamId: f.teamId, saId: sa }) },
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("SA_TEAM_KEY_REQUIRED");
    const [row] = await sql<{ fp: string | null }>(`SELECT ecdh_public_key_fingerprint AS fp FROM service_accounts WHERE id = $1::uuid`, sa);
    expect(row.fp).toBeNull();
  });

  // ── FR3 ──────────────────────────────────────────────────────

  it("answers 404 for another team's SA and an unbound one, with an allow pair on the own team", async () => {
    const f = await fixture();
    const otherTeam = await newTeam(f.tenantId);
    const foreign = await serviceAccount(f, { teamId: otherTeam });
    const unbound = await serviceAccount(f, { teamId: null });
    const own = await serviceAccount(f);
    const get = (saId: string) => teamSaGet(teamReq(f, `/${saId}`, "GET"), { params: Promise.resolve({ teamId: f.teamId, saId }) });

    expect((await get(foreign)).status).toBe(404);
    expect((await get(unbound)).status).toBe(404);
    expect((await put(f, foreign, { isActive: false })).status).toBe(404);
    expect(await saState(foreign)).toMatchObject({ is_active: true });
    expect((await get(own)).status).toBe(200);
  });
});
