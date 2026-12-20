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
 * - B5 cells:
 *   - I1: the SA, token and key routes answer 404 for another team's SA, and a
 *     token addressed under another SA (same team or across teams) is not
 *     revoked; each with an own-team allow pair;
 *   - D2: a key held at an old version, produced by the real departure,
 *     rotate-key and return, is refused SA_TEAM_KEY_REQUIRED; after confirm-key
 *     distributes the current version the PUT and DELETE go through;
 *   - D3: a team member with no tenant row in the team's tenant is refused, and
 *     only the team's tenant policy decides when the session's tenant differs;
 *   - D1: an expired TENANT token and an access request in each status are a
 *     footprint; a tenant reactivation of a TEAM-deactivated SA is allowed;
 *   - C7: every team mutation writes a TEAM-scoped outbox row naming the team;
 *     the tenant surface stays tenant-scoped.
 *
 * Production routes run on the app role under FORCE RLS; only auth, step-up,
 * rate limits and the team network policy are mocked. Audit rows are read from
 * audit_outbox, so the outbox worker must not drain the scratch database.
 *
 * Run: npm run test:integration -- team-admin-sa-routes
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { assertRlsApplies, createTestContext, recipientKey, setBypassRlsGucs, type TestContext } from "./helpers";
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
import { PUT as teamKeyPut, DELETE as teamKeyDelete } from "@/app/api/teams/[teamId]/service-accounts/[saId]/public-key/route";
import { GET as teamTokensGet } from "@/app/api/teams/[teamId]/service-accounts/[saId]/tokens/route";
import { POST as rotateKey } from "@/app/api/teams/[teamId]/rotate-key/route";
import { POST as confirmKey } from "@/app/api/teams/[teamId]/members/[memberId]/confirm-key/route";
import { PUT as tenantSaPut } from "@/app/api/tenant/service-accounts/[id]/route";
import { departFromTenant, returnToTenant } from "@/lib/team/team-departure";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";

import { prisma } from "@/lib/prisma";
import { withTenantRls } from "@/lib/tenant-rls";
import { containMemberInTx, toContainmentRequest } from "@/lib/tenant/member-containment";
import { hashToken } from "@/lib/crypto/crypto-server";
import { ACTOR_TYPE, AUDIT_ACTION } from "@/lib/constants/audit/audit";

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

  async function teamMember(f: { tenantId: string; teamId: string }, userId: string, role: string, keyDistributed = true): Promise<string> {
    const rowId = randomUUID();
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"TeamRole", $6, now() - interval '2 hours', now())`,
      rowId, f.teamId, userId, f.tenantId, role, keyDistributed,
    );
    return rowId;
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

  async function token(
    f: Fx, saId: string, o: { issuedVia: "TENANT" | "TEAM"; revoked?: boolean; expired?: boolean; creator?: string },
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
         revoked_at, created_by_id, issued_via, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'sa_abcd', 'tok', 'grants:read',
         CASE WHEN $8 THEN now() - interval '1 day' ELSE now() + interval '30 days' END,
         CASE WHEN $5 THEN now() ELSE NULL END, $6::uuid, $7::"SaTokenIssuer", now() - interval '2 days')`,
      id, saId, f.tenantId, hashToken(`sa_${hex(24)}`), o.revoked ?? false, o.creator ?? f.actor, o.issuedVia, o.expired ?? false,
    );
    return id;
  }

  async function tokenRevoked(id: string): Promise<boolean> {
    const [row] = await sql<{ revoked: boolean }>(`SELECT revoked_at IS NOT NULL AS revoked FROM service_account_tokens WHERE id = $1::uuid`, id);
    return row.revoked;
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

  const create = (f: Fx, name = `sa-${randomUUID().slice(0, 8)}`) =>
    managePost(teamReq(f, "/manage", "POST", { name }), { params: Promise.resolve({ teamId: f.teamId }) });

  const revokeToken = (f: Fx, saId: string, tokenId: string) =>
    teamTokenDelete(teamReq(f, `/${saId}/tokens/${tokenId}`, "DELETE"), {
      params: Promise.resolve({ teamId: f.teamId, saId, tokenId }),
    });

  const mintToken = (f: Fx, saId: string) =>
    teamTokenPost(teamReq(f, `/${saId}/tokens`, "POST", {
      name: "ci", scope: ["grants:read"], expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    }), { params: Promise.resolve({ teamId: f.teamId, saId }) });

  async function keyPut(f: Fx, saId: string) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    return teamKeyPut(
      teamReq(f, `/${saId}/public-key`, "PUT", { publicKeyJwk: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }) }),
      { params: Promise.resolve({ teamId: f.teamId, saId }) },
    );
  }

  const keyDelete = (f: Fx, saId: string) =>
    teamKeyDelete(teamReq(f, `/${saId}/public-key`, "DELETE"), { params: Promise.resolve({ teamId: f.teamId, saId }) });

  async function fingerprintOf(saId: string): Promise<string | null> {
    const [row] = await sql<{ fp: string | null }>(`SELECT ecdh_public_key_fingerprint AS fp FROM service_accounts WHERE id = $1::uuid`, saId);
    return row.fp;
  }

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

    const tokenRows = () =>
      sql<{ issued_via: string; created_by_id: string; scope: string }>(
        `SELECT issued_via::text AS issued_via, created_by_id, scope FROM service_account_tokens WHERE service_account_id = $1::uuid`,
        sa,
      );

    expect((await call(["access-request:create"])).status).toBe(400);
    expect(await tokenRows()).toEqual([]);
    const ok = await call(["grants:read"]);
    expect(ok.status).toBe(201);
    expect(await tokenRows()).toEqual([{ issued_via: "TEAM", created_by_id: f.actor, scope: "grants:read" }]);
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

  it("D2: with a registered key and a live grant, a key-pending actor's PUT of another key and DELETE are refused SA_TEAM_KEY_REQUIRED and change nothing; a current-key actor's pair goes through", async () => {
    const f = await fixture({ keyDistributed: false });
    const sa = await serviceAccount(f);
    const key = JSON.stringify({ crv: "P-256", kty: "EC", x: randomUUID(), y: "fixture" });
    const fp = createHash("sha256").update(key, "utf8").digest("hex");
    await sql(
      `UPDATE service_accounts SET ecdh_public_key = $2::text, ecdh_public_key_fingerprint = $3::text, ecdh_public_key_registered_at = now()
        WHERE id = $1::uuid`,
      sa, key, fp,
    );
    const itemKeyId = randomUUID();
    const entryId = randomUUID();
    await sql(
      `INSERT INTO team_password_entries (
         id, team_id, tenant_id, created_by_id, updated_by_id,
         encrypted_blob, blob_iv, blob_auth_tag, encrypted_overview, overview_iv, overview_auth_tag,
         aad_version, team_key_version, item_key_version,
         encrypted_item_key, item_key_iv, item_key_auth_tag,
         item_key_id, item_key_team_key_version, item_key_version_high_water,
         entry_type, created_at, updated_at
       ) VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $4::uuid,
         $5, $6, $7, $5, $8, $7,
         1, 1, 1, $9, $10, $11, $12::uuid, 1, 1, 'LOGIN', now(), now()
       )`,
      entryId, f.teamId, f.tenantId, f.owner, hex(32), hex(12), hex(16), hex(12), hex(48), hex(12), hex(16), itemKeyId,
    );
    const grantId = randomUUID();
    await sql(
      `INSERT INTO service_account_entry_grants (id, tenant_id, team_id, service_account_id, entry_id, item_key_id,
         recipient_key_fingerprint, ephemeral_public_key, hkdf_salt, encrypted_item_key, item_key_iv, item_key_auth_tag,
         wrap_version, created_by_id, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9, $10, $11, $12, 1, $13::uuid, now())`,
      grantId, f.tenantId, f.teamId, sa, entryId, itemKeyId, fp, hex(32), hex(32), hex(48), hex(12), hex(16), f.owner,
    );
    const grantLive = async () =>
      (await sql<{ live: boolean }>(`SELECT invalidated_at IS NULL AS live FROM service_account_entry_grants WHERE id = $1::uuid`, grantId))[0].live;

    for (const call of [() => keyPut(f, sa), () => keyDelete(f, sa)]) {
      const res = await call();
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("SA_TEAM_KEY_REQUIRED");
      expect(await fingerprintOf(sa)).toBe(fp);
      expect(await grantLive()).toBe(true);
    }

    // Allow pair: a team ADMIN holding the current team key.
    const holder = await tenantUser(f.tenantId, "MEMBER");
    await teamMember(f, holder, "ADMIN", true);
    const h = { ...f, actor: holder, cookie: await seedSession(ctx, holder, f.tenantId) };
    expect((await keyPut(h, sa)).status).toBe(200);
    const replaced = await fingerprintOf(sa);
    expect(replaced).not.toBeNull();
    expect(replaced).not.toBe(fp);
    expect(await grantLive()).toBe(false);
    expect((await keyDelete(h, sa)).status).toBe(200);
    expect(await fingerprintOf(sa)).toBeNull();
  });

  // ── F2: the tenant surface keeps a team deactivation's source ──

  it("a tenant rename of a TEAM-deactivated SA leaves deactivated_via TEAM; an explicit tenant isActive: false moves it to TENANT", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f, { isActive: false, via: "TEAM" });

    expect((await tenantPut(f, sa, { name: `renamed-${sa.slice(0, 8)}` })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TEAM" });

    expect((await tenantPut(f, sa, { isActive: false })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TENANT" });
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
  // ── I1 (B5) ──────────────────────────────────────────────────

  it("I1: the token and key routes and the SA DELETE answer 404 for another team's SA and change nothing; the own team's SA allows", async () => {
    const f = await fixture();
    const foreign = await serviceAccount(f, { teamId: await newTeam(f.tenantId) });
    const own = await serviceAccount(f);

    const list = (saId: string) => teamTokensGet(teamReq(f, `/${saId}/tokens`, "GET"), { params: Promise.resolve({ teamId: f.teamId, saId }) });
    expect((await list(foreign)).status).toBe(404);
    expect((await mintToken(f, foreign)).status).toBe(404);
    expect(await sql(`SELECT 1 FROM service_account_tokens WHERE service_account_id = $1::uuid`, foreign)).toEqual([]);
    expect((await keyPut(f, foreign)).status).toBe(404);
    expect((await keyDelete(f, foreign)).status).toBe(404);
    expect(await fingerprintOf(foreign)).toBeNull();
    expect((await del(f, foreign)).status).toBe(404);
    expect(await saState(foreign)).toMatchObject({ is_active: true });

    expect((await list(own)).status).toBe(200);
    expect((await mintToken(f, own)).status).toBe(201);
    expect((await keyPut(f, own)).status).toBe(200);
    expect(await fingerprintOf(own)).not.toBeNull();
    expect((await keyDelete(f, own)).status).toBe(200);
    expect((await del(f, own)).status).toBe(200);
  });

  it("I1: a token of SA B addressed under SA A, in the same team and across teams, is not revoked; under SA B it is", async () => {
    const f = await fixture();
    const a = await serviceAccount(f);
    const b = await serviceAccount(f);
    const foreign = await serviceAccount(f, { teamId: await newTeam(f.tenantId) });
    const tokB = await token(f, b, { issuedVia: "TEAM" });
    const tokForeign = await token(f, foreign, { issuedVia: "TEAM" });

    expect((await revokeToken(f, a, tokB)).status).toBe(404);
    expect((await revokeToken(f, a, tokForeign)).status).toBe(404);
    expect((await revokeToken(f, foreign, tokForeign)).status).toBe(404);
    expect(await tokenRevoked(tokB)).toBe(false);
    expect(await tokenRevoked(tokForeign)).toBe(false);

    expect((await revokeToken(f, b, tokB)).status).toBe(200);
    expect(await tokenRevoked(tokB)).toBe(true);
  });

  // ── D2 (B5) ──────────────────────────────────────────────────

  it("D2: a key left at an old version by the real rotate-key is refused; after confirm-key the PUT and DELETE go through", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f);
    const actorRow = (await sql<{ id: string }>(`SELECT id FROM team_members WHERE team_id = $1::uuid AND user_id = $2::uuid`, f.teamId, f.actor))[0].id;
    await teamMember(f, f.owner, "OWNER");
    const keyBody = async (userId: string) => ({
      encryptedTeamKey: hex(32), teamKeyIv: hex(12), teamKeyAuthTag: hex(16), ephemeralPublicKey: hex(32), hkdfSalt: hex(32),
      keyVersion: 2, wrapVersion: 1, recipientKeyFingerprint: (await recipientKey(ctx.su, userId)).fingerprint,
    });
    const actorSystem = { actor: { userId: SYSTEM_ACTOR_ID, actorType: ACTOR_TYPE.SYSTEM } };
    const ownerCookie = await seedSession(ctx, f.owner, f.tenantId);
    const asOwner = (path: string, body: unknown) => {
      mockAuth.mockResolvedValue({ user: { id: f.owner } });
      return requestWithSession(ownerCookie, `${BASE}/api/teams/${f.teamId}${path}`, { method: "POST", body });
    };

    // The actor leaves, the team rotates without them, and they return holding version 1 only.
    await withTenantRls(prisma, f.tenantId, (tx) => departFromTenant(tx, f.tenantId, [f.actor], actorSystem));
    const rotated = await rotateKey(asOwner("/rotate-key", { newTeamKeyVersion: 2, entries: [], memberKeys: [{ userId: f.owner, ...(await keyBody(f.owner)) }] }), {
      params: Promise.resolve({ teamId: f.teamId }),
    });
    expect(rotated.status, await rotated.clone().text()).toBe(200);
    await withTenantRls(prisma, f.tenantId, (tx) => returnToTenant(tx, f.tenantId, [f.actor], actorSystem));
    f.cookie = await seedSession(ctx, f.actor, f.tenantId);

    const refused = await keyPut(f, sa);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe("SA_TEAM_KEY_REQUIRED");
    expect(await fingerprintOf(sa)).toBeNull();

    const confirmed = await confirmKey(asOwner(`/members/${actorRow}/confirm-key`, await keyBody(f.actor)), {
      params: Promise.resolve({ teamId: f.teamId, memberId: actorRow }),
    });
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    expect((await keyPut(f, sa)).status).toBe(200);
    expect(await fingerprintOf(sa)).not.toBeNull();
    expect((await keyDelete(f, sa)).status).toBe(200);
    expect(await fingerprintOf(sa)).toBeNull();
  });

  // ── D3 (B5) ──────────────────────────────────────────────────

  it("D3: a team ADMIN with no tenant row in the team's tenant is refused 403 with no row; with an active row there the create goes through", async () => {
    const f = await fixture();
    const elsewhere = await ctx.createTenant();
    cellTenants.push(elsewhere);
    const guest = await tenantUser(elsewhere, "MEMBER");
    await teamMember(f, guest, "ADMIN");
    const guestFx = { ...f, actor: guest, cookie: await seedSession(ctx, guest, elsewhere) };

    const refused = await create(guestFx, "guest-sa");
    expect(refused.status).toBe(403);
    expect(await sql(`SELECT 1 FROM service_accounts WHERE tenant_id = $1::uuid AND name = 'guest-sa'`, f.tenantId)).toEqual([]);

    // Allow pair: moved to the team's tenant (one active tenant row per user, the
    // user's active tenant and a session there, which the session row's RLS needs).
    await sql(`UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, elsewhere, guest);
    await sql(
      `INSERT INTO tenant_members (id, tenant_id, user_id, role, created_at, updated_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'MEMBER', now(), now())`,
      randomUUID(), f.tenantId, guest,
    );
    await sql(`UPDATE users SET tenant_id = $2::uuid WHERE id = $1::uuid`, guest, f.tenantId);
    guestFx.cookie = await seedSession(ctx, guest, f.tenantId);
    expect((await create(guestFx, "guest-sa")).status).toBe(201);
  });

  it.each([
    { team: false, other: true, status: 403 },
    { team: true, other: false, status: 201 },
  ])("D3: the team's tenant policy ($team) decides, not that of the actor's other tenant ($other)", async ({ team, other, status }) => {
    const f = await fixture({ policy: team });
    const otherTenant = await ctx.createTenant();
    cellTenants.push(otherTenant);
    await sql(`UPDATE tenants SET allow_team_service_account_management = $2 WHERE id = $1::uuid`, otherTenant, other);
    // The actor's row in another tenant, which they left: one active tenant row per
    // user, and the session's RLS (a write needs a session in the team's tenant)
    // make the team's tenant their active one (D-B5-3).
    await sql(
      `INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'ADMIN', now() - interval '3 hours', now() - interval '1 day', now())`,
      randomUUID(), otherTenant, f.actor,
    );

    const res = await create(f);
    expect(res.status).toBe(status);
    if (status === 403) expect((await res.json()).error).toBe("SA_TEAM_MANAGEMENT_DISABLED");
  });

  // ── D1 / D5 (B5) ─────────────────────────────────────────────

  it("D1: an expired TENANT token is a footprint for reactivate and delete", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f, { isActive: false, via: "TEAM" });
    await token(f, sa, { issuedVia: "TENANT", expired: true, creator: f.owner });
    for (const res of [await put(f, sa, { isActive: true }), await del(f, sa)]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("SA_TENANT_FOOTPRINT");
    }
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TEAM" });
  });

  it.each(["PENDING", "APPROVED", "DENIED", "EXPIRED"])("D1: an access request in status %s is a footprint for reactivate and delete", async (status) => {
    const f = await fixture();
    const sa = await serviceAccount(f, { isActive: false, via: "TEAM" });
    await sql(
      `INSERT INTO access_requests (id, tenant_id, service_account_id, requested_scope, status, requester_user_id, expires_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'passwords:read', $4::"AccessRequestStatus", $5::uuid, now() + interval '1 hour', now())`,
      randomUUID(), f.tenantId, sa, status, f.owner,
    );
    for (const res of [await put(f, sa, { isActive: true }), await del(f, sa)]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("SA_TENANT_FOOTPRINT");
    }
    expect(await saState(sa)).toMatchObject({ is_active: false, via: "TEAM" });
  });

  it("D5: a tenant reactivation of a TEAM-deactivated SA is allowed and clears the source", async () => {
    const f = await fixture();
    const sa = await serviceAccount(f, { isActive: false, via: "TEAM" });
    expect((await tenantPut(f, sa, { isActive: true })).status).toBe(200);
    expect(await saState(sa)).toMatchObject({ is_active: true, via: null });
  });

  // ── C7 (B5) ──────────────────────────────────────────────────

  it("C7: every team mutation writes one TEAM-scoped outbox row naming the team; the tenant PUT stays tenant-scoped", async () => {
    const f = await fixture();
    const created = await create(f);
    expect(created.status).toBe(201);
    const sa = ((await created.json()) as { id: string }).id;
    expect((await put(f, sa, { name: `renamed-${randomUUID().slice(0, 6)}` })).status).toBe(200);
    expect((await put(f, sa, { isActive: false })).status).toBe(200);
    expect((await put(f, sa, { isActive: true })).status).toBe(200);
    const minted = await mintToken(f, sa);
    expect(minted.status).toBe(201);
    const tokenId = ((await minted.json()) as { id: string }).id;
    expect((await revokeToken(f, sa, tokenId)).status).toBe(200);
    expect((await keyPut(f, sa)).status).toBe(200);
    expect((await keyDelete(f, sa)).status).toBe(200);
    expect((await del(f, sa)).status).toBe(200);

    const team = (await auditRows(f.tenantId)).filter((r) => r.action.startsWith("SERVICE_ACCOUNT"));
    expect(team.map((r) => r.action)).toEqual([
      AUDIT_ACTION.SERVICE_ACCOUNT_CREATE,
      AUDIT_ACTION.SERVICE_ACCOUNT_UPDATE,
      AUDIT_ACTION.SERVICE_ACCOUNT_UPDATE,
      AUDIT_ACTION.SERVICE_ACCOUNT_UPDATE,
      AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_CREATE,
      AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_REVOKE,
      AUDIT_ACTION.SERVICE_ACCOUNT_KEY_REGISTER,
      AUDIT_ACTION.SERVICE_ACCOUNT_KEY_CLEAR,
      AUDIT_ACTION.SERVICE_ACCOUNT_DELETE,
    ]);
    for (const r of team) expect(r).toMatchObject({ scope: "TEAM", teamId: f.teamId });

    const tenantSa = await serviceAccount(f, { teamId: null, creator: f.owner });
    expect((await tenantPut(f, tenantSa, { name: `tenant-${randomUUID().slice(0, 6)}` })).status).toBe(200);
    await vi.waitFor(async () => {
      const row = (await auditRows(f.tenantId)).find((r) => r.targetId === tenantSa);
      expect(row).toMatchObject({ action: AUDIT_ACTION.SERVICE_ACCOUNT_UPDATE, scope: "TENANT" });
      expect(row?.teamId ?? null).toBeNull();
    }, { timeout: 5_000 });
  });
});
