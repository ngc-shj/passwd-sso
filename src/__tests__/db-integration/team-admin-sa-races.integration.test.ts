/**
 * Integration test (real DB): the concurrent cells of team-admin-service-accounts
 * (docs/archive/review/team-admin-service-accounts-plan.md, B5).
 *
 * - C3 races: a demotion, a policy-off, a session revoke and a rotation (for the
 *   key PUT) are each held uncommitted on a second connection. The team request
 *   is observed waiting on that transaction (pg_blocking_pids) in the C3 step
 *   that re-reads the changed row, and once the change commits it is refused
 *   with nothing written and no outbox row (C7). Each has an allow pair: the
 *   same lock held with no change, and the request goes through.
 * - C3/C5 SA_STATE_CHANGED: a tenant deactivation held uncommitted while a
 *   policy-off team deactivation waits on lockServiceAccount; after the commit
 *   the class changed and the PUT is refused 409 with no write.
 * - D1 footprint race: a TENANT token insert held uncommitted while a team
 *   delete waits on the SA row lock; after the commit the delete sees the
 *   footprint and refuses.
 * - C5 cap race: at 9 active SAs in the team, two creates (and two
 *   reactivations) queue on the cap key; exactly one goes through.
 * - No-deadlock cells: C3 against the real members DELETE and PUT,
 *   departFromTenant, the rotate-key route and the policy PATCH, and a team
 *   token revoke against a members PUT demoting its creator. A blocker holds a
 *   lock the C3 request takes after its C3 locks (the cap key, the SA row, the
 *   token row), so the request is parked holding them; the writer is then
 *   started and observed waiting on the request. On release both settle with
 *   the statuses of "C3 first" — a deadlock (40P01) would surface as a
 *   rejection, a 5xx or a lock-conflict 409.
 * - Manual revoke CAS (C4/C9): a creator demotion held uncommitted, its
 *   trigger having revoked the token (CREATOR_AUTHORITY_LOST), while a team
 *   and a tenant token DELETE wait on the token row; after the commit each is
 *   refused SA_TOKEN_ALREADY_REVOKED, the reason is unchanged and no revoke
 *   audit row is written.
 *
 * Requests from different users run concurrently, so `auth()` answers from an
 * AsyncLocalStorage the cell enters per request rather than a shared mock value.
 *
 * Run: npm run test:integration -- team-admin-sa-races
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import type { PoolClient } from "pg";
import {
  assertRlsApplies,
  createPrismaForRole,
  createTestContext,
  recipientKey,
  setBypassRlsGucs,
  type TestContext,
} from "./helpers";
import { createRaceHelpers } from "./race-helpers";
import { requestWithSession, seedSession } from "./session-request";

const { authStore } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return { authStore: new AsyncLocalStorage<{ user: { id: string } }>() };
});
vi.mock("@/auth", () => ({ auth: async () => authStore.getStore() ?? null }));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: async () => null,
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({
    check: async () => ({ allowed: true, retryAfterMs: 0 }),
    clear: () => {},
  }),
}));
vi.mock("@/lib/auth/policy/access-restriction", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/policy/access-restriction")>()),
  enforceAccessRestriction: async () => null,
}));
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchTenantWebhook: vi.fn() }));

import { POST as managePost } from "@/app/api/teams/[teamId]/service-accounts/manage/route";
import { PUT as teamSaPut, DELETE as teamSaDelete } from "@/app/api/teams/[teamId]/service-accounts/[saId]/route";
import { DELETE as teamTokenDelete } from "@/app/api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId]/route";
import { DELETE as tenantTokenDelete } from "@/app/api/tenant/service-accounts/[id]/tokens/[tokenId]/route";
import { PUT as teamKeyPut } from "@/app/api/teams/[teamId]/service-accounts/[saId]/public-key/route";
import { DELETE as removeMember, PUT as changeRole } from "@/app/api/teams/[teamId]/members/[memberId]/route";
import { POST as rotateKey } from "@/app/api/teams/[teamId]/rotate-key/route";
import { PATCH as patchPolicy } from "@/app/api/tenant/policy/route";
import { prisma } from "@/lib/prisma";
import { withTenantRls } from "@/lib/tenant-rls";
import { departFromTenant } from "@/lib/team/team-departure";
import { userAuthLockKey } from "@/lib/auth/session/user-auth-serialization";
import { hashSessionToken } from "@/lib/auth/session/session-cache";
import { hashToken } from "@/lib/crypto/crypto-server";
import { MAX_SERVICE_ACCOUNTS_PER_TEAM } from "@/lib/constants/auth/service-account";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { ACTOR_TYPE } from "@/lib/constants/audit/audit";

const hex = (n: number) => randomBytes(n).toString("hex");
const BASE = "http://localhost";

type User = { id: string; cookie: string };
type Fx = {
  tenantId: string;
  teamId: string;
  /** Team ADMIN holding the team key, tenant MEMBER. */
  actor: User;
  /** The actor's team_members row. */
  actorRow: string;
  /** Tenant OWNER and team OWNER. */
  owner: User;
};

describe("team service-account races — real-DB integration", () => {
  let ctx: TestContext;
  let side: ReturnType<typeof createPrismaForRole>;
  let race: ReturnType<typeof createRaceHelpers>;
  const cellTenants: string[] = [];

  beforeAll(async () => {
    ctx = await createTestContext();
    await assertRlsApplies(prisma);
    side = createPrismaForRole("superuser");
    race = createRaceHelpers(side.pool);
  });

  afterAll(async () => {
    await side.prisma.$disconnect();
    await side.pool.end();
    await ctx.cleanup();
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

  async function tenantUser(tenantId: string, role: "OWNER" | "ADMIN" | "MEMBER"): Promise<User> {
    const id = await ctx.createUser(tenantId);
    await sql(`UPDATE tenant_members SET role = $2::"TenantRole" WHERE tenant_id = $1::uuid AND user_id = $3::uuid`, tenantId, role, id);
    await recipientKey(ctx.su, id);
    return { id, cookie: await seedSession(ctx, id, tenantId) };
  }

  /** An active membership holding the team key at version 1; returns its row id. */
  async function teamMember(f: { tenantId: string; teamId: string }, userId: string, role: string): Promise<string> {
    const rowId = randomUUID();
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"TeamRole", true, now() - interval '2 hours', now())`,
      rowId, f.teamId, userId, f.tenantId, role,
    );
    await sql(
      `INSERT INTO team_member_keys (id, team_id, tenant_id, user_id, encrypted_team_key, team_key_iv,
         team_key_auth_tag, ephemeral_public_key, hkdf_salt, key_version, wrap_version, recipient_key_fingerprint, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, 1, 1, $10, now(), now())`,
      randomUUID(), f.teamId, f.tenantId, userId, hex(32), hex(12), hex(16), hex(32), hex(32),
      (await recipientKey(ctx.su, userId)).fingerprint,
    );
    return rowId;
  }

  async function fixture(): Promise<Fx> {
    const tenantId = await ctx.createTenant();
    cellTenants.push(tenantId);
    await sql(`UPDATE tenants SET allow_team_service_account_management = true WHERE id = $1::uuid`, tenantId);
    const teamId = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
      teamId, tenantId, `team-${teamId.slice(0, 8)}`,
    );
    const owner = await tenantUser(tenantId, "OWNER");
    await teamMember({ tenantId, teamId }, owner.id, "OWNER");
    const actor = await tenantUser(tenantId, "MEMBER");
    const actorRow = await teamMember({ tenantId, teamId }, actor.id, "ADMIN");
    return { tenantId, teamId, actor, actorRow, owner };
  }

  async function serviceAccount(
    f: Fx,
    o: { isActive?: boolean; via?: string | null; creator?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, is_active, deactivated_via, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7::"SaDeactivationSource", now(), now())`,
      id, f.tenantId, f.teamId, `sa-${id.slice(0, 8)}`, o.creator ?? f.actor.id, o.isActive ?? true, o.via ?? null,
    );
    return id;
  }

  async function token(f: Fx, saId: string, createdBy: string, issuedVia: "TENANT" | "TEAM" = "TEAM"): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
         created_by_id, issued_via, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'sa_abcd', 'tok', 'grants:read', now() + interval '30 days',
         $5::uuid, $6::"SaTokenIssuer", now() - interval '1 hour')`,
      id, saId, f.tenantId, hashToken(`sa_${hex(24)}`), createdBy, issuedVia,
    );
    return id;
  }

  async function revocationOf(tokenId: string): Promise<{ reason: string | null; revoked_at: Date | null }> {
    const [row] = await sql<{ reason: string | null; revoked_at: Date | null }>(
      `SELECT revoked_reason::text AS reason, revoked_at FROM service_account_tokens WHERE id = $1::uuid`,
      tokenId,
    );
    return row;
  }

  async function saRow(id: string) {
    const [row] = await sql<{ name: string; is_active: boolean; via: string | null; fp: string | null }>(
      `SELECT name, is_active, deactivated_via::text AS via, ecdh_public_key_fingerprint AS fp FROM service_accounts WHERE id = $1::uuid`,
      id,
    );
    return row;
  }

  async function teamSaCount(f: Fx): Promise<{ active: number; total: number }> {
    const [row] = await sql<{ active: number; total: number }>(
      `SELECT count(*) FILTER (WHERE is_active)::int AS active, count(*)::int AS total FROM service_accounts WHERE team_id = $1::uuid`,
      f.teamId,
    );
    return row;
  }

  /** Every SERVICE_ACCOUNT_* row this tenant's outbox holds. */
  async function saAudits(f: Fx): Promise<{ action: string; scope: string }[]> {
    const rows = await sql<{ payload: { action: string; scope: string } }>(
      `SELECT payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' LIKE 'SERVICE_ACCOUNT%'`,
      f.tenantId,
    );
    return rows.map((r) => ({ action: r.payload.action, scope: r.payload.scope }));
  }

  // ── Requests ──────────────────────────────────────────────────

  const as = <T,>(user: User, send: () => Promise<T>): Promise<T> => authStore.run({ user: { id: user.id } }, send);

  function req(user: User, path: string, method: string, body?: unknown): NextRequest {
    return requestWithSession(user.cookie, `${BASE}${path}`, { method, body });
  }

  const create = (f: Fx, user: User = f.actor, name = `sa-${randomUUID().slice(0, 8)}`) =>
    as(user, () => managePost(req(user, `/api/teams/${f.teamId}/service-accounts/manage`, "POST", { name }), {
      params: Promise.resolve({ teamId: f.teamId }),
    }));

  const put = (f: Fx, saId: string, body: unknown, user: User = f.actor) =>
    as(user, () => teamSaPut(req(user, `/api/teams/${f.teamId}/service-accounts/${saId}`, "PUT", body), {
      params: Promise.resolve({ teamId: f.teamId, saId }),
    }));

  const del = (f: Fx, saId: string) =>
    as(f.actor, () => teamSaDelete(req(f.actor, `/api/teams/${f.teamId}/service-accounts/${saId}`, "DELETE"), {
      params: Promise.resolve({ teamId: f.teamId, saId }),
    }));

  async function keyPut(f: Fx, saId: string) {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const body = { publicKeyJwk: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }) };
    return as(f.actor, () => teamKeyPut(req(f.actor, `/api/teams/${f.teamId}/service-accounts/${saId}/public-key`, "PUT", body), {
      params: Promise.resolve({ teamId: f.teamId, saId }),
    }));
  }

  const revokeToken = (f: Fx, saId: string, tokenId: string) =>
    as(f.actor, () => teamTokenDelete(req(f.actor, `/api/teams/${f.teamId}/service-accounts/${saId}/tokens/${tokenId}`, "DELETE"), {
      params: Promise.resolve({ teamId: f.teamId, saId, tokenId }),
    }));

  const tenantRevokeToken = (f: Fx, saId: string, tokenId: string) =>
    as(f.owner, () => tenantTokenDelete(req(f.owner, `/api/tenant/service-accounts/${saId}/tokens/${tokenId}`, "DELETE"), {
      params: Promise.resolve({ id: saId, tokenId }),
    }));

  const demoteActor = (f: Fx) =>
    as(f.owner, () => changeRole(req(f.owner, `/api/teams/${f.teamId}/members/${f.actorRow}`, "PUT", { role: "MEMBER" }), {
      params: Promise.resolve({ teamId: f.teamId, memberId: f.actorRow }),
    }));

  const removeActor = (f: Fx) =>
    as(f.owner, () => removeMember(req(f.owner, `/api/teams/${f.teamId}/members/${f.actorRow}`, "DELETE"), {
      params: Promise.resolve({ teamId: f.teamId, memberId: f.actorRow }),
    }));

  const policyOff = (f: Fx) =>
    as(f.owner, () => patchPolicy(req(f.owner, `/api/tenant/policy`, "PATCH", { allowTeamServiceAccountManagement: false })));

  async function memberKeyBody(userId: string, keyVersion: number) {
    return {
      userId,
      encryptedTeamKey: hex(32),
      teamKeyIv: hex(12),
      teamKeyAuthTag: hex(16),
      ephemeralPublicKey: hex(32),
      hkdfSalt: hex(32),
      keyVersion,
      wrapVersion: 1,
      recipientKeyFingerprint: (await recipientKey(ctx.su, userId)).fingerprint,
    };
  }

  async function rotate(f: Fx) {
    const body = { newTeamKeyVersion: 2, entries: [], memberKeys: [await memberKeyBody(f.owner.id, 2), await memberKeyBody(f.actor.id, 2)] };
    return as(f.owner, () => rotateKey(req(f.owner, `/api/teams/${f.teamId}/rotate-key`, "POST", body), {
      params: Promise.resolve({ teamId: f.teamId }),
    }));
  }

  const departActor = (f: Fx) =>
    withTenantRls(prisma, f.tenantId, (tx) =>
      departFromTenant(tx, f.tenantId, [f.actor.id], { actor: { userId: SYSTEM_ACTOR_ID, actorType: ACTOR_TYPE.SYSTEM } }),
    );

  async function errorOf(res: Response): Promise<string | undefined> {
    return ((await res.clone().json()) as { error?: string }).error;
  }

  /** The query a parked backend is waiting in. */
  async function waitingIn(pid: number): Promise<string> {
    return (await race.waitingQueryOf(pid)) ?? "";
  }

  // ── C3 races ─────────────────────────────────────────────────

  type C3Race = {
    name: string;
    /** The blocker's lock, taken before the request starts. */
    lock: (f: Fx) => { sql: string; params: unknown[] };
    /** The change the blocker makes while the request waits (none for the allow pair). */
    change: (blocker: PoolClient, f: Fx) => Promise<void>;
    /** A fragment of the statement the request waits in: the C3 step that re-reads the change. */
    waitsIn: string;
    send: (f: Fx, saId: string) => Promise<Response>;
    refused: { status: number; error?: string };
    assertNoWrite: (f: Fx, saId: string) => Promise<void>;
  };

  const createNamed = "c3-race-create";
  const noCreatedSa = async (f: Fx) => {
    expect(await sql(`SELECT 1 FROM service_accounts WHERE tenant_id = $1::uuid AND name = $2`, f.tenantId, createNamed)).toEqual([]);
  };

  const C3_RACES: C3Race[] = [
    {
      name: "a demotion of the actor's team role",
      lock: (f) => ({ sql: `SELECT id FROM team_members WHERE id = $1::uuid FOR UPDATE`, params: [f.actorRow] }),
      change: async (b, f) => {
        await b.query(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [f.actorRow]);
      },
      waitsIn: "FROM team_members",
      send: (f) => create(f, f.actor, createNamed),
      refused: { status: 403, error: "FORBIDDEN" },
      assertNoWrite: noCreatedSa,
    },
    {
      name: "the tenant policy turned off",
      lock: (f) => ({ sql: `SELECT id FROM tenants WHERE id = $1::uuid FOR NO KEY UPDATE`, params: [f.tenantId] }),
      change: async (b, f) => {
        await b.query(`UPDATE tenants SET allow_team_service_account_management = false WHERE id = $1::uuid`, [f.tenantId]);
      },
      waitsIn: "allow_team_service_account_management",
      send: (f) => create(f, f.actor, createNamed),
      refused: { status: 403, error: "SA_TEAM_MANAGEMENT_DISABLED" },
      assertNoWrite: noCreatedSa,
    },
    {
      name: "a revocation of the actor's session",
      lock: (f) => ({ sql: `SELECT pg_advisory_xact_lock(hashtext($1::text))`, params: [userAuthLockKey(f.actor.id)] }),
      change: async (b, f) => {
        await b.query(`DELETE FROM sessions WHERE session_token = $1`, [hashSessionToken(f.actor.cookie)]);
      },
      waitsIn: "pg_advisory_xact_lock",
      send: (f) => create(f, f.actor, createNamed),
      refused: { status: 401 },
      assertNoWrite: noCreatedSa,
    },
    {
      name: "a team key rotation leaving the actor's key pending (key PUT)",
      lock: (f) => ({ sql: `SELECT id FROM teams WHERE id = $1::uuid FOR NO KEY UPDATE`, params: [f.teamId] }),
      change: async (b, f) => {
        await b.query(`UPDATE team_members SET key_distributed = false WHERE id = $1::uuid`, [f.actorRow]);
        await b.query(`UPDATE teams SET team_key_version = 2 WHERE id = $1::uuid`, [f.teamId]);
      },
      waitsIn: "FROM teams",
      send: (f, saId) => keyPut(f, saId),
      refused: { status: 403, error: "SA_TEAM_KEY_REQUIRED" },
      assertNoWrite: async (_f, saId) => {
        expect((await saRow(saId)).fp).toBeNull();
      },
    },
  ];

  describe("C3: a change held uncommitted parks the team writer, which then refuses", () => {
    for (const r of C3_RACES) {
      it(`${r.name}: waits, then ${r.refused.status}${r.refused.error ? ` ${r.refused.error}` : ""} with no write and no outbox row`, async () => {
        const f = await fixture();
        const sa = await serviceAccount(f);
        const lock = r.lock(f);
        let parkedIn = "";
        const res = await race.parkBehind(lock.sql, lock.params, () => r.send(f, sa), async (blocker, pid) => {
          parkedIn = await waitingIn(pid);
          await r.change(blocker, f);
        });
        expect(parkedIn).toContain(r.waitsIn);
        expect(res.status).toBe(r.refused.status);
        if (r.refused.error) expect(await errorOf(res)).toBe(r.refused.error);
        await r.assertNoWrite(f, sa);
        expect(await saAudits(f)).toEqual([]);
      });

      it(`${r.name} — allow pair: the same lock held with no change, the request waits and goes through`, async () => {
        const f = await fixture();
        const sa = await serviceAccount(f);
        const lock = r.lock(f);
        let parkedIn = "";
        const res = await race.parkBehind(lock.sql, lock.params, () => r.send(f, sa), async (_blocker, pid) => {
          parkedIn = await waitingIn(pid);
        });
        expect(parkedIn).toContain(r.waitsIn);
        expect(res.status, await res.clone().text()).toBeLessThan(300);
        expect((await saAudits(f)).map((a) => a.scope)).toEqual(["TEAM"]);
      });
    }
  });

  // ── C3/C5: SA_STATE_CHANGED ──────────────────────────────────

  describe("C3/C5: the PUT's class is read again under lockServiceAccount", () => {
    async function policyOffFixture() {
      const f = await fixture();
      await sql(`UPDATE tenants SET allow_team_service_account_management = false WHERE id = $1::uuid`, f.tenantId);
      const sa = await serviceAccount(f);
      return { f, sa, name: (await saRow(sa)).name };
    }

    it("a tenant deactivation committed while a policy-off team deactivation waits: 409 SA_STATE_CHANGED, no write", async () => {
      const { f, sa, name } = await policyOffFixture();
      let parkedIn = "";
      const res = await race.parkBehind(
        `UPDATE service_accounts SET is_active = false, deactivated_via = 'TENANT' WHERE id = $1::uuid`,
        [sa],
        // At the pre-read a pure deactivation (name unchanged): the policy-free lock set.
        () => put(f, sa, { isActive: false, name }),
        async (_b, pid) => {
          parkedIn = await waitingIn(pid);
        },
      );
      expect(parkedIn).toContain("FROM service_accounts");
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toBe("SA_STATE_CHANGED");
      expect(await saRow(sa)).toMatchObject({ is_active: false, via: "TENANT" });
      expect(await saAudits(f)).toEqual([]);
    });

    it("allow pair: an unrelated change committed meanwhile leaves the class unchanged, and the deactivation lands", async () => {
      const { f, sa, name } = await policyOffFixture();
      let parkedIn = "";
      const res = await race.parkBehind(
        `UPDATE service_accounts SET updated_at = now() WHERE id = $1::uuid`,
        [sa],
        () => put(f, sa, { isActive: false, name }),
        async (_b, pid) => {
          parkedIn = await waitingIn(pid);
        },
      );
      expect(parkedIn).toContain("FROM service_accounts");
      expect(res.status).toBe(200);
      expect(await saRow(sa)).toMatchObject({ is_active: false, via: "TEAM" });
      expect((await saAudits(f)).map((a) => a.scope)).toEqual(["TEAM"]);
    });
  });

  // ── D1: footprint race ───────────────────────────────────────

  describe("D1: a token insert held uncommitted while a team delete waits on the SA row", () => {
    function tokenInsert(f: Fx, sa: string, issuedVia: "TENANT" | "TEAM") {
      return {
        sql: `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
                created_by_id, issued_via, created_at)
              VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'sa_abcd', 'tok', 'grants:read', now() + interval '30 days',
                $5::uuid, $6::"SaTokenIssuer", now())`,
        params: [randomUUID(), sa, f.tenantId, hashToken(`sa_${hex(24)}`), issuedVia === "TENANT" ? f.owner.id : f.actor.id, issuedVia],
      };
    }

    it("a TENANT token: the delete waits, then sees the footprint and refuses SA_TENANT_FOOTPRINT", async () => {
      const f = await fixture();
      const sa = await serviceAccount(f, { creator: f.owner.id });
      const insert = tokenInsert(f, sa, "TENANT");
      let parkedIn = "";
      const res = await race.parkBehind(insert.sql, insert.params, () => del(f, sa), async (_b, pid) => {
        parkedIn = await waitingIn(pid);
      });
      expect(parkedIn).toContain("FROM service_accounts");
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toBe("SA_TENANT_FOOTPRINT");
      expect(await saRow(sa)).toBeDefined();
      expect(await saAudits(f)).toEqual([]);
    });

    it("allow pair: a TEAM token is no footprint — the delete waits, then goes through", async () => {
      const f = await fixture();
      const sa = await serviceAccount(f);
      const insert = tokenInsert(f, sa, "TEAM");
      let parkedIn = "";
      const res = await race.parkBehind(insert.sql, insert.params, () => del(f, sa), async (_b, pid) => {
        parkedIn = await waitingIn(pid);
      });
      expect(parkedIn).toContain("FROM service_accounts");
      expect(res.status).toBe(200);
      expect(await saRow(sa)).toBeUndefined();
    });
  });

  // ── C5: cap race ─────────────────────────────────────────────

  describe("C5: two activations at one below the team cap", () => {
    /**
     * Holds the tenant's cap key (assertActivationCaps' first advisory lock),
     * starts both requests, sees both queued on it, then lets them run: the
     * one that takes the key first commits before the other counts.
     */
    async function raceTwo(f: Fx, send: () => Promise<Response>[]): Promise<Response[]> {
      const blocker = await race.holdRowLock(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, [f.tenantId]);
      let pending: Promise<Response>[] = [];
      try {
        pending = send();
        for (const p of pending) p.catch(() => {});
        const first = await race.waitForBackendBlockedBy(blocker.pid);
        const second = await race.waitForBackendBlockedBy(blocker.pid, [first]);
        for (const pid of [first, second]) expect(await waitingIn(pid)).toContain("pg_advisory_xact_lock");
      } finally {
        await blocker.release();
      }
      return Promise.all(pending);
    }

    async function atCapMinusOne(f: Fx, inactive = 0): Promise<string[]> {
      for (let i = 0; i < MAX_SERVICE_ACCOUNTS_PER_TEAM - 1; i++) await serviceAccount(f);
      const parked: string[] = [];
      for (let i = 0; i < inactive; i++) parked.push(await serviceAccount(f, { isActive: false, via: "TEAM" }));
      return parked;
    }

    function exactlyOne(results: Response[], okStatus: number) {
      expect(results.map((r) => r.status).sort()).toEqual([okStatus, 409].sort());
    }

    /**
     * A second team ADMIN: one actor's two requests serialise on their own
     * credential lock (C3 step 5) before either reaches the cap key.
     */
    async function secondAdmin(f: Fx): Promise<User> {
      const second = await tenantUser(f.tenantId, "MEMBER");
      await teamMember(f, second.id, "ADMIN");
      return second;
    }

    it("two creates: exactly one commits, the team ends at the cap", async () => {
      const f = await fixture();
      const second = await secondAdmin(f);
      await atCapMinusOne(f);

      const results = await raceTwo(f, () => [create(f, f.actor), create(f, second)]);

      exactlyOne(results, 201);
      const refused = results.find((r) => r.status === 409);
      expect(refused && (await errorOf(refused))).toBe("SA_LIMIT_EXCEEDED");
      expect(await teamSaCount(f)).toEqual({ active: MAX_SERVICE_ACCOUNTS_PER_TEAM, total: MAX_SERVICE_ACCOUNTS_PER_TEAM });
    });

    it("two reactivations: exactly one commits, the team ends at the cap", async () => {
      const f = await fixture();
      const second = await secondAdmin(f);
      const [a, b] = await atCapMinusOne(f, 2);

      const results = await raceTwo(f, () => [put(f, a, { isActive: true }), put(f, b, { isActive: true }, second)]);

      exactlyOne(results, 200);
      expect((await teamSaCount(f)).active).toBe(MAX_SERVICE_ACCOUNTS_PER_TEAM);
    });
  });

  // ── No-deadlock cells ────────────────────────────────────────

  describe("no deadlock: C3 against the writers it shares locks with", () => {
    type Overlap = {
      name: string;
      /** A lock the C3 request takes after its C3 locks, held by the blocker. */
      park: (f: Fx, sa: string, tok: string) => { sql: string; params: unknown[] };
      /** A fragment of the statement the parked request waits in. */
      parkedIn: string;
      send: (f: Fx, sa: string, tok: string) => Promise<Response>;
      sendStatus: number;
      writer: (f: Fx) => Promise<unknown>;
      /** The writer's answer once the request committed first. */
      settled: (written: unknown) => void | Promise<void>;
      after?: (f: Fx, sa: string, tok: string) => Promise<void>;
    };

    const capKey = (f: Fx) => ({ sql: `SELECT pg_advisory_xact_lock(hashtext($1::text))`, params: [f.tenantId] });
    const answered = (status: number) => (written: unknown) => {
      expect(written).toBeInstanceOf(Response);
      expect((written as Response).status).toBe(status);
    };

    const OVERLAPS: Overlap[] = [
      {
        name: "a team create against the members DELETE removing the actor",
        park: capKey, parkedIn: "pg_advisory_xact_lock",
        send: (f) => create(f), sendStatus: 201,
        writer: removeActor, settled: answered(200),
      },
      {
        name: "a team create against the members PUT demoting the actor",
        park: capKey, parkedIn: "pg_advisory_xact_lock",
        send: (f) => create(f), sendStatus: 201,
        writer: demoteActor, settled: answered(200),
      },
      {
        name: "a team create against the tenant policy PATCH turning the policy off",
        park: capKey, parkedIn: "pg_advisory_xact_lock",
        send: (f) => create(f), sendStatus: 201,
        writer: policyOff, settled: answered(200),
      },
      {
        name: "a team create against departFromTenant of the actor",
        park: capKey, parkedIn: "pg_advisory_xact_lock",
        send: (f) => create(f), sendStatus: 201,
        writer: departActor,
        settled: (written) => {
          expect(written).toBeDefined();
        },
        after: async (f) => {
          const [row] = await sql<{ departed: boolean }>(
            `SELECT deactivated_at IS NOT NULL AS departed FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
            f.tenantId, f.actor.id,
          );
          expect(row.departed).toBe(true);
        },
      },
      {
        name: "a key PUT (with the team key) against the rotate-key route",
        park: (_f, sa) => ({ sql: `SELECT id FROM service_accounts WHERE id = $1::uuid FOR UPDATE`, params: [sa] }),
        parkedIn: "FROM service_accounts",
        send: (f, sa) => keyPut(f, sa), sendStatus: 200,
        writer: rotate, settled: answered(200),
      },
      {
        name: "C9: a team token revoke against the members PUT demoting the token's creator",
        park: (_f, _sa, tok) => ({ sql: `SELECT id FROM service_account_tokens WHERE id = $1::uuid FOR UPDATE`, params: [tok] }),
        parkedIn: "service_account_tokens",
        send: (f, sa, tok) => revokeToken(f, sa, tok), sendStatus: 200,
        writer: demoteActor, settled: answered(200),
        // The request committed first, so the DELETE is the one revoker.
        after: async (_f, _sa, tok) => {
          expect((await revocationOf(tok)).reason).toBe("MANUAL");
        },
      },
    ];

    for (const o of OVERLAPS) {
      it(`${o.name}: the writer waits on the parked request, then both settle without a deadlock`, async () => {
        const f = await fixture();
        const sa = await serviceAccount(f);
        const tok = await token(f, sa, f.actor.id);
        const park = o.park(f, sa, tok);
        const blocker = await race.holdRowLock(park.sql, park.params);
        let sent: Promise<Response> | undefined;
        let written: Promise<unknown> | undefined;
        try {
          sent = o.send(f, sa, tok);
          sent.catch(() => {});
          const requestPid = await race.waitForBackendBlockedBy(blocker.pid);
          expect(await waitingIn(requestPid)).toContain(o.parkedIn);
          written = o.writer(f);
          written.catch(() => {});
          // The writer is inside its transaction, queued on a lock the parked request holds.
          await race.waitForBackendBlockedBy(requestPid);
        } finally {
          await blocker.release();
        }
        const [res, wrote] = await Promise.allSettled([sent, written]);
        expect(res.status, res.status === "rejected" ? String(res.reason) : "").toBe("fulfilled");
        expect(wrote.status, wrote.status === "rejected" ? String(wrote.reason) : "").toBe("fulfilled");
        if (res.status !== "fulfilled" || wrote.status !== "fulfilled") return;
        expect(res.value.status, await res.value.clone().text()).toBe(o.sendStatus);
        await o.settled(wrote.value);
        await o.after?.(f, sa, tok);
      });
    }
  });

  // ── Manual revoke CAS (C4/C9) ─────────────────────────────────

  describe("a manual token revoke does not overwrite a C9 revocation", () => {
    /** A second team ADMIN who creates the token; the actor (or the owner) revokes it. */
    async function teamCreator(f: Fx): Promise<{ user: User; row: string }> {
      const user = await tenantUser(f.tenantId, "MEMBER");
      return { user, row: await teamMember(f, user.id, "ADMIN") };
    }

    async function revokeAudits(f: Fx): Promise<number> {
      return (await saAudits(f)).filter((a) => a.action === "SERVICE_ACCOUNT_TOKEN_REVOKE").length;
    }

    it("team route: a creator demotion committed while the DELETE waits on the token row is refused, reason kept, unaudited", async () => {
      const f = await fixture();
      const creator = await teamCreator(f);
      const sa = await serviceAccount(f, { creator: creator.user.id });
      const tok = await token(f, sa, creator.user.id, "TEAM");
      let parkedIn = "";
      const res = await race.parkBehind(
        `UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`,
        [creator.row],
        () => revokeToken(f, sa, tok),
        async (_b, pid) => {
          parkedIn = await waitingIn(pid);
        },
      );
      expect(parkedIn).toContain("service_account_tokens");
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toBe("SA_TOKEN_ALREADY_REVOKED");
      expect((await revocationOf(tok)).reason).toBe("CREATOR_AUTHORITY_LOST");
      expect(await revokeAudits(f)).toBe(0);
    });

    it("tenant route: a creator demotion committed while the DELETE waits on the token row is refused, reason kept, unaudited", async () => {
      const f = await fixture();
      const creator = await tenantUser(f.tenantId, "ADMIN");
      const sa = await serviceAccount(f, { creator: creator.id });
      const tok = await token(f, sa, creator.id, "TENANT");
      let parkedIn = "";
      const res = await race.parkBehind(
        `UPDATE tenant_members SET role = 'MEMBER' WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        [f.tenantId, creator.id],
        () => tenantRevokeToken(f, sa, tok),
        async (_b, pid) => {
          parkedIn = await waitingIn(pid);
        },
      );
      expect(parkedIn).toContain("service_account_tokens");
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toBe("SA_TOKEN_ALREADY_REVOKED");
      expect((await revocationOf(tok)).reason).toBe("CREATOR_AUTHORITY_LOST");
      expect(await revokeAudits(f)).toBe(0);
    });

    it("both routes: after a committed demotion the DELETE is refused, the trigger's revocation kept, unaudited", async () => {
      const f = await fixture();
      const teamSide = await teamCreator(f);
      const teamSa = await serviceAccount(f, { creator: teamSide.user.id });
      const teamTok = await token(f, teamSa, teamSide.user.id, "TEAM");
      const tenantSide = await tenantUser(f.tenantId, "ADMIN");
      const tenantSa = await serviceAccount(f, { creator: tenantSide.id });
      const tenantTok = await token(f, tenantSa, tenantSide.id, "TENANT");

      await sql(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, teamSide.row);
      await sql(`UPDATE tenant_members SET role = 'MEMBER' WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, f.tenantId, tenantSide.id);
      const before = { team: await revocationOf(teamTok), tenant: await revocationOf(tenantTok) };
      expect(before.team.reason).toBe("CREATOR_AUTHORITY_LOST");
      expect(before.tenant.reason).toBe("CREATOR_AUTHORITY_LOST");

      for (const res of [await revokeToken(f, teamSa, teamTok), await tenantRevokeToken(f, tenantSa, tenantTok)]) {
        expect(res.status).toBe(409);
        expect(await errorOf(res)).toBe("SA_TOKEN_ALREADY_REVOKED");
      }
      expect(await revocationOf(teamTok)).toEqual(before.team);
      expect(await revocationOf(tenantTok)).toEqual(before.tenant);
      expect(await revokeAudits(f)).toBe(0);
    });
  });
});
