/**
 * Integration test (real DB): C9 writer by writer
 * (docs/archive/review/team-admin-service-accounts-plan.md, B5).
 *
 * Each real writer that changes or removes a team_members / tenant_members row
 * runs through its route or service under its own RLS context, and the cell
 * reads back every token of the fixture: the writer's role loss revokes
 * exactly the affected user's tokens of that issuer, team and tenant, with
 * the right reason, and nothing else. Writers that cannot take TEAM_UPDATE or
 * SERVICE_ACCOUNT_MANAGE away (a reactivation, an ownership transfer, a pending
 * row's rejection, rotate-key, confirm-key, vault reset) revoke nothing, with a
 * positive control in the same cell. The trigger writes no audit row; only the
 * departure helper does.
 *
 * Also: the team DELETE route unbinds (SA_UNBOUND only); a member who departed
 * and returned is revoked by the trigger on a later demotion; a demotion
 * committed while someone else's departure is held uncommitted is revoked.
 *
 * Run: npm run test:integration -- team-admin-sa-writers
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import {
  assertRlsApplies,
  createPrismaForRole,
  createTestContext,
  recipientKey,
  setBypassRlsGucs,
  type TestContext,
} from "./helpers";
import { createRaceHelpers, holdPrismaWriter } from "./race-helpers";
import { requestWithSession, seedSession } from "./session-request";

const { authStore } = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  return { authStore: new AsyncLocalStorage<{ user: { id: string; email?: string } }>() };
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
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchTenantWebhook: vi.fn(), dispatchWebhook: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendEmail: vi.fn() }));

import { DELETE as removeMember, PUT as changeRole } from "@/app/api/teams/[teamId]/members/[memberId]/route";
import { POST as addMember } from "@/app/api/teams/[teamId]/members/route";
import { POST as issueInvitation } from "@/app/api/teams/[teamId]/invitations/route";
import { POST as acceptInvitation } from "@/app/api/teams/invitations/accept/route";
import { POST as assignOwner } from "@/app/api/tenant/teams/[teamId]/owner/route";
import { POST as rejectPending } from "@/app/api/teams/[teamId]/members/[memberId]/reject/route";
import { PUT as changeTenantRole } from "@/app/api/tenant/members/[userId]/route";
import { DELETE as deleteTeam } from "@/app/api/teams/[teamId]/route";
import { POST as rotateKey } from "@/app/api/teams/[teamId]/rotate-key/route";
import { POST as confirmKey } from "@/app/api/teams/[teamId]/members/[memberId]/confirm-key/route";
import { prisma } from "@/lib/prisma";
import { withTenantRls } from "@/lib/tenant-rls";
import { departFromTenant, returnToTenant } from "@/lib/team/team-departure";
import { patchScimGroup } from "@/lib/services/scim-group-service";
import { executeVaultReset } from "@/lib/vault/vault-reset";
import { hashToken } from "@/lib/crypto/crypto-server";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { ACTOR_TYPE, AUDIT_ACTION } from "@/lib/constants/audit/audit";

const hex = (n: number) => randomBytes(n).toString("hex");
const BASE = "http://localhost";
const ACTOR = { userId: SYSTEM_ACTOR_ID, actorType: ACTOR_TYPE.SYSTEM };
const HELD_TX_TIMEOUT_MS = 30_000;

type User = { id: string; email: string; cookie: string };
type Reasons = Record<string, string | null>;

type Fx = {
  tenantId: string;
  /** The team every writer acts on, and a second team the creator also administers. */
  team: string;
  team2: string;
  /** Tenant OWNER, in no team. */
  tenantOwner: User;
  /** Team OWNER of both teams, tenant MEMBER. */
  teamOwner: User;
  /** Team ADMIN of both teams, tenant ADMIN: holds TEAM and TENANT tokens. */
  creator: User;
  /** Team ADMIN of `team`, tenant ADMIN: the same kinds of token, another user. */
  bystander: User;
  rows: { creator: string; creator2: string; bystander: string; teamOwner: string };
  /** Token id per label; `reasons()` reads them all back. */
  tokens: Record<string, string>;
};

describe("C9 writer by writer — real-DB integration", () => {
  let ctx: TestContext;
  let side: ReturnType<typeof createPrismaForRole>;
  let race: ReturnType<typeof createRaceHelpers>;
  const cellTenants: string[] = [];

  beforeAll(async () => {
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    ctx = await createTestContext();
    await assertRlsApplies(prisma);
    side = createPrismaForRole("superuser");
    race = createRaceHelpers(side.pool);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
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
    const [{ email }] = await sql<{ email: string }>(`SELECT email FROM users WHERE id = $1::uuid`, id);
    return { id, email, cookie: await seedSession(ctx, id, tenantId) };
  }

  async function newTeam(tenantId: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
      id, tenantId, `team-${id.slice(0, 8)}`,
    );
    return id;
  }

  /** A membership with the team key at version 1 (or, `inactive`, a row a removal ended). */
  async function teamMember(
    tenantId: string, teamId: string, userId: string, role: string, o: { inactive?: boolean; keyDistributed?: boolean } = {},
  ): Promise<string> {
    const rowId = randomUUID();
    const distributed = o.keyDistributed ?? !o.inactive;
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, deactivated_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"TeamRole", $6, CASE WHEN $7 THEN now() - interval '1 hour' END,
         now() - interval '2 hours', now())`,
      rowId, teamId, userId, tenantId, role, distributed, o.inactive ?? false,
    );
    if (distributed) {
      await sql(
        `INSERT INTO team_member_keys (id, team_id, tenant_id, user_id, encrypted_team_key, team_key_iv,
           team_key_auth_tag, ephemeral_public_key, hkdf_salt, key_version, wrap_version, recipient_key_fingerprint, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, 1, 1, $10, now(), now())`,
        randomUUID(), teamId, tenantId, userId, hex(32), hex(12), hex(16), hex(32), hex(32),
        (await recipientKey(ctx.su, userId)).fingerprint,
      );
    }
    return rowId;
  }

  async function serviceAccount(tenantId: string, teamId: string | null, creator: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, now(), now())`,
      id, tenantId, teamId, `sa-${id.slice(0, 8)}`, creator,
    );
    return id;
  }

  async function token(tenantId: string, saId: string, createdBy: string, issuedVia: "TENANT" | "TEAM"): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
         created_by_id, issued_via, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'sa_abcd', 'tok', 'grants:read', now() + interval '30 days',
         $5::uuid, $6::"SaTokenIssuer", now())`,
      id, saId, tenantId, hashToken(`sa_${hex(24)}`), createdBy, issuedVia,
    );
    return id;
  }

  async function fixture(): Promise<Fx> {
    const tenantId = await ctx.createTenant();
    cellTenants.push(tenantId);
    const team = await newTeam(tenantId);
    const team2 = await newTeam(tenantId);
    const tenantOwner = await tenantUser(tenantId, "OWNER");
    const teamOwner = await tenantUser(tenantId, "MEMBER");
    const creator = await tenantUser(tenantId, "ADMIN");
    const bystander = await tenantUser(tenantId, "ADMIN");
    const rows = {
      teamOwner: await teamMember(tenantId, team, teamOwner.id, "OWNER"),
      creator: await teamMember(tenantId, team, creator.id, "ADMIN"),
      creator2: await teamMember(tenantId, team2, creator.id, "ADMIN"),
      bystander: await teamMember(tenantId, team, bystander.id, "ADMIN"),
    };
    await teamMember(tenantId, team2, teamOwner.id, "OWNER");
    const sa = await serviceAccount(tenantId, team, creator.id);
    const sa2 = await serviceAccount(tenantId, team2, creator.id);
    const tenantSa = await serviceAccount(tenantId, null, creator.id);
    const tokens = {
      creatorTeam: await token(tenantId, sa, creator.id, "TEAM"),
      creatorTeam2: await token(tenantId, sa2, creator.id, "TEAM"),
      creatorTenant: await token(tenantId, tenantSa, creator.id, "TENANT"),
      bystanderTeam: await token(tenantId, sa, bystander.id, "TEAM"),
      bystanderTenant: await token(tenantId, tenantSa, bystander.id, "TENANT"),
      teamOwnerTeam: await token(tenantId, sa, teamOwner.id, "TEAM"),
    };
    return { tenantId, team, team2, tenantOwner, teamOwner, creator, bystander, rows, tokens };
  }

  /** Every fixture token's revoked_reason ("live" when unrevoked). */
  async function reasons(f: Fx): Promise<Reasons> {
    const out: Reasons = {};
    for (const [label, id] of Object.entries(f.tokens)) {
      const [row] = await sql<{ revoked: boolean; reason: string | null }>(
        `SELECT revoked_at IS NOT NULL AS revoked, revoked_reason::text AS reason FROM service_account_tokens WHERE id = $1::uuid`,
        id,
      );
      out[label] = row.revoked ? row.reason : "live";
    }
    return out;
  }

  /** The fixture with only `revoked` changed. */
  function expected(f: Fx, revoked: Reasons): Reasons {
    return { ...Object.fromEntries(Object.keys(f.tokens).map((k) => [k, "live"])), ...revoked };
  }

  async function revokeAuditCount(f: Fx): Promise<number> {
    const [row] = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' = $2`,
      f.tenantId, AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_REVOKE,
    );
    return row.n;
  }

  /** The trigger's cells: exactly `revoked` changed, and no per-token audit row (the trigger writes none). */
  async function expectTriggerRevoked(f: Fx, revoked: Reasons) {
    expect(await reasons(f)).toEqual(expected(f, revoked));
    expect(await revokeAuditCount(f)).toBe(0);
  }

  // ── Requests ──────────────────────────────────────────────────

  const as = <T,>(user: User, send: () => Promise<T>): Promise<T> =>
    authStore.run({ user: { id: user.id, email: user.email } }, send);

  function req(user: User, path: string, method: string, body?: unknown): NextRequest {
    return requestWithSession(user.cookie, `${BASE}${path}`, { method, body });
  }

  async function ok(res: Promise<Response>, status = 200): Promise<void> {
    const r = await res;
    expect(r.status, await r.clone().text()).toBe(status);
  }

  const setTeamRole = (f: Fx, by: User, teamId: string, rowId: string, role: string) =>
    as(by, () => changeRole(req(by, `/api/teams/${teamId}/members/${rowId}`, "PUT", { role }), {
      params: Promise.resolve({ teamId, memberId: rowId }),
    }));

  const inTenant = <T,>(f: Fx, fn: (tx: Prisma.TransactionClient) => Promise<T>) => withTenantRls(prisma, f.tenantId, fn);

  async function scimGroup(f: Fx, role: string): Promise<string> {
    const external = `grp-${randomUUID().slice(0, 8)}`;
    await sql(
      `INSERT INTO scim_group_mappings (id, tenant_id, team_id, external_group_id, role, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::"TeamRole", now(), now())`,
      randomUUID(), f.tenantId, f.team, external, role,
    );
    return external;
  }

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

  // ── Role-losing writers ──────────────────────────────────────

  describe("a writer that takes TEAM_UPDATE away revokes that user's TEAM tokens on that team, CREATOR_AUTHORITY_LOST", () => {
    it("members PUT (ADMIN -> MEMBER); re-promotion leaves the token revoked", async () => {
      const f = await fixture();
      await ok(setTeamRole(f, f.teamOwner, f.team, f.rows.creator, "MEMBER"));
      await expectTriggerRevoked(f, { creatorTeam: "CREATOR_AUTHORITY_LOST" });

      await ok(setTeamRole(f, f.teamOwner, f.team, f.rows.creator, "ADMIN"));
      await expectTriggerRevoked(f, { creatorTeam: "CREATOR_AUTHORITY_LOST" });
    });

    it("members DELETE", async () => {
      const f = await fixture();
      await ok(as(f.teamOwner, () => removeMember(req(f.teamOwner, `/api/teams/${f.team}/members/${f.rows.creator}`, "DELETE"), {
        params: Promise.resolve({ teamId: f.team, memberId: f.rows.creator }),
      })));
      await expectTriggerRevoked(f, { creatorTeam: "CREATOR_AUTHORITY_LOST" });
    });

    it("the SCIM group PATCH removing the member from their role's group (deactivates the row)", async () => {
      const f = await fixture();
      const group = await scimGroup(f, "ADMIN");
      await inTenant(f, (tx) => patchScimGroup(f.tenantId, group, [{ op: "remove", userId: f.creator.id }], `${BASE}/api/scim/v2`, tx));
      await expectTriggerRevoked(f, { creatorTeam: "CREATOR_AUTHORITY_LOST" });
    });

    it("the SCIM group PATCH adding the member to a lower role's group (changes the role)", async () => {
      const f = await fixture();
      const group = await scimGroup(f, "MEMBER");
      await inTenant(f, (tx) => patchScimGroup(f.tenantId, group, [{ op: "add", userId: f.creator.id }], `${BASE}/api/scim/v2`, tx));
      const [row] = await sql<{ role: string }>(`SELECT role::text AS role FROM team_members WHERE id = $1::uuid`, f.rows.creator);
      expect(row.role).toBe("MEMBER");
      await expectTriggerRevoked(f, { creatorTeam: "CREATOR_AUTHORITY_LOST" });
    });
  });

  describe("a writer that takes SERVICE_ACCOUNT_MANAGE away revokes that user's TENANT tokens, CREATOR_AUTHORITY_LOST", () => {
    it("tenant members PUT (ADMIN -> MEMBER)", async () => {
      const f = await fixture();
      await ok(as(f.tenantOwner, () => changeTenantRole(req(f.tenantOwner, `/api/tenant/members/${f.creator.id}`, "PUT", { role: "MEMBER" }), {
        params: Promise.resolve({ userId: f.creator.id }),
      })));
      await expectTriggerRevoked(f, { creatorTenant: "CREATOR_AUTHORITY_LOST" });
    });
  });

  // ── Writers that keep the permission ─────────────────────────

  describe("a writer that keeps or grants the permission revokes nothing", () => {
    it("members PUT ownership transfer: the old OWNER becomes ADMIN (still TEAM_UPDATE); a demotion in the same cell revokes", async () => {
      const f = await fixture();
      await ok(setTeamRole(f, f.teamOwner, f.team, f.rows.creator, "OWNER"));
      const [row] = await sql<{ role: string }>(`SELECT role::text AS role FROM team_members WHERE id = $1::uuid`, f.rows.teamOwner);
      expect(row.role).toBe("ADMIN");
      await expectTriggerRevoked(f, {});

      // Positive control: the new OWNER demotes the old one to MEMBER.
      await ok(setTeamRole(f, f.creator, f.team, f.rows.teamOwner, "MEMBER"));
      await expectTriggerRevoked(f, { teamOwnerTeam: "CREATOR_AUTHORITY_LOST" });
    });

    it("members POST re-adding a removed member, and an invitation accepted over a removed row: the old row was inactive", async () => {
      const f = await fixture();
      const [readded, invited] = [await tenantUser(f.tenantId, "MEMBER"), await tenantUser(f.tenantId, "MEMBER")];
      const readdedRow = await teamMember(f.tenantId, f.team, readded.id, "ADMIN", { inactive: true });
      await teamMember(f.tenantId, f.team, invited.id, "ADMIN", { inactive: true });
      // Tokens left unrevoked on the inactive rows (C4 refuses them; the trigger must not read a reactivation as a loss).
      const sa = await serviceAccount(f.tenantId, f.team, f.creator.id);
      f.tokens.readded = await token(f.tenantId, sa, readded.id, "TEAM");
      f.tokens.invited = await token(f.tenantId, sa, invited.id, "TEAM");

      await ok(as(f.teamOwner, () => addMember(req(f.teamOwner, `/api/teams/${f.team}/members`, "POST", { userId: readded.id, role: "ADMIN" }), {
        params: Promise.resolve({ teamId: f.team }),
      })), 201);
      const issued = await as(f.teamOwner, () => issueInvitation(
        req(f.teamOwner, `/api/teams/${f.team}/invitations`, "POST", { email: invited.email, role: "ADMIN" }),
        { params: Promise.resolve({ teamId: f.team }) },
      ));
      expect(issued.status, await issued.clone().text()).toBe(201);
      const { token: invitation } = (await issued.json()) as { token: string };
      await ok(as(invited, () => acceptInvitation(req(invited, `/api/teams/invitations/accept`, "POST", { token: invitation }))));
      await expectTriggerRevoked(f, {});

      // Positive control: the re-added ADMIN's row is active again, and its removal revokes.
      await ok(as(f.teamOwner, () => removeMember(req(f.teamOwner, `/api/teams/${f.team}/members/${readdedRow}`, "DELETE"), {
        params: Promise.resolve({ teamId: f.team, memberId: readdedRow }),
      })));
      await expectTriggerRevoked(f, { readded: "CREATOR_AUTHORITY_LOST" });
    });

    it("a tenant admin assigning the OWNER of an ownerless team; the departed owner's tokens keep their one reason", async () => {
      const f = await fixture();
      await inTenant(f, (tx) => departFromTenant(tx, f.tenantId, [f.teamOwner.id], { actor: ACTOR }));
      const departed = expected(f, { teamOwnerTeam: "CREATOR_DEPARTED" });
      expect(await reasons(f)).toEqual(departed);

      await ok(as(f.tenantOwner, () => assignOwner(req(f.tenantOwner, `/api/tenant/teams/${f.team}/owner`, "POST", { userId: f.creator.id }), {
        params: Promise.resolve({ teamId: f.team }),
      })));
      expect(await reasons(f)).toEqual(departed);

      // Positive control: the new OWNER demotes the bystander.
      await ok(setTeamRole(f, f.creator, f.team, f.rows.bystander, "MEMBER"));
      expect(await reasons(f)).toEqual({ ...departed, bystanderTeam: "CREATOR_AUTHORITY_LOST" });
    });

    it("rejecting a pending SCIM admission deletes a row that was inactive", async () => {
      const f = await fixture();
      const pending = await tenantUser(f.tenantId, "MEMBER");
      const rowId = randomUUID();
      await sql(
        `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, deactivated_at, scim_managed, scim_approval_pending, key_distributed, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'ADMIN', now(), true, true, false, now(), now())`,
        rowId, f.team, pending.id, f.tenantId,
      );
      f.tokens.pending = await token(f.tenantId, await serviceAccount(f.tenantId, f.team, f.creator.id), pending.id, "TEAM");

      await ok(as(f.teamOwner, () => rejectPending(req(f.teamOwner, `/api/teams/${f.team}/members/${rowId}/reject`, "POST"), {
        params: Promise.resolve({ teamId: f.team, memberId: rowId }),
      })));
      expect(await sql(`SELECT 1 FROM team_members WHERE id = $1::uuid`, rowId)).toEqual([]);
      await expectTriggerRevoked(f, {});
    });

    it("rotate-key, confirm-key and a vault reset change neither role nor deactivated_at; a demotion in the same cell revokes", async () => {
      const f = await fixture();
      const newcomer = await tenantUser(f.tenantId, "MEMBER");
      const newcomerRow = await teamMember(f.tenantId, f.team, newcomer.id, "MEMBER", { keyDistributed: false });

      const rotated = await as(f.teamOwner, async () => rotateKey(req(f.teamOwner, `/api/teams/${f.team}/rotate-key`, "POST", {
        newTeamKeyVersion: 2,
        entries: [],
        memberKeys: [await memberKeyBody(f.teamOwner.id, 2), await memberKeyBody(f.creator.id, 2), await memberKeyBody(f.bystander.id, 2)],
      }), { params: Promise.resolve({ teamId: f.team }) }));
      expect(rotated.status, await rotated.clone().text()).toBe(200);

      const confirmBody = { ...(await memberKeyBody(newcomer.id, 2)), userId: undefined };
      await ok(as(f.teamOwner, () => confirmKey(req(f.teamOwner, `/api/teams/${f.team}/members/${newcomerRow}/confirm-key`, "POST", confirmBody), {
        params: Promise.resolve({ teamId: f.team, memberId: newcomerRow }),
      })));

      await executeVaultReset(f.creator.id);
      const [row] = await sql<{ key_distributed: boolean }>(`SELECT key_distributed FROM team_members WHERE id = $1::uuid`, f.rows.creator);
      expect(row.key_distributed).toBe(false);
      await expectTriggerRevoked(f, {});

      // Positive control.
      await ok(setTeamRole(f, f.teamOwner, f.team, f.rows.bystander, "MEMBER"));
      await expectTriggerRevoked(f, { bystanderTeam: "CREATOR_AUTHORITY_LOST" });
    });
  });

  // ── Unbind ───────────────────────────────────────────────────

  it("the team DELETE route: every TEAM token on the team's SAs is SA_UNBOUND, nothing CREATOR_AUTHORITY_LOST, other teams and TENANT tokens untouched", async () => {
    const f = await fixture();
    await ok(as(f.teamOwner, () => deleteTeam(req(f.teamOwner, `/api/teams/${f.team}`, "DELETE"), {
      params: Promise.resolve({ teamId: f.team }),
    })));
    await expectTriggerRevoked(f, { creatorTeam: "SA_UNBOUND", bystanderTeam: "SA_UNBOUND", teamOwnerTeam: "SA_UNBOUND" });
  });

  // ── Departure and the trigger ────────────────────────────────

  describe("the departure mark binds to its own transaction", () => {
    it("a member who departed and returned (returnToTenant) and is demoted later is revoked by the trigger", async () => {
      const f = await fixture();
      await inTenant(f, (tx) => departFromTenant(tx, f.tenantId, [f.creator.id], { actor: ACTOR }));
      await inTenant(f, (tx) => returnToTenant(tx, f.tenantId, [f.creator.id], { actor: ACTOR }));
      const [row] = await sql<{ active: boolean }>(
        `SELECT deactivated_at IS NULL AS active FROM team_members WHERE id = $1::uuid`, f.rows.creator,
      );
      expect(row.active).toBe(true);
      const departed = { creatorTeam: "CREATOR_DEPARTED", creatorTeam2: "CREATOR_DEPARTED", creatorTenant: "CREATOR_DEPARTED" };
      // A token the returned member created after the return.
      f.tokens.afterReturn = await token(f.tenantId, await serviceAccount(f.tenantId, f.team, f.creator.id), f.creator.id, "TEAM");

      await ok(setTeamRole(f, f.teamOwner, f.team, f.rows.creator, "MEMBER"));
      expect(await reasons(f)).toEqual(expected(f, { ...departed, afterReturn: "CREATOR_AUTHORITY_LOST" }));
    });

    it("a demotion committed while another member's departure is held uncommitted is revoked by the trigger", async () => {
      const f = await fixture();
      const held = await holdPrismaWriter(
        ctx.su.prisma,
        async (tx) => {
          await setBypassRlsGucs(tx);
          await departFromTenant(tx, f.tenantId, [f.bystander.id], { actor: ACTOR });
        },
        HELD_TX_TIMEOUT_MS,
      );
      let demoting: Promise<Response> | undefined;
      try {
        demoting = setTeamRole(f, f.teamOwner, f.team, f.rows.creator, "MEMBER");
        // The demotion runs through, or waits on the held departure (team rows); either way it commits on its own.
        await race.settledOrBlocked(demoting, held.pid, held.pid);
      } finally {
        await held.release();
      }
      await ok(demoting);
      expect(await reasons(f)).toEqual(expected(f, {
        creatorTeam: "CREATOR_AUTHORITY_LOST",
        bystanderTeam: "CREATOR_DEPARTED",
        bystanderTenant: "CREATOR_DEPARTED",
      }));
    });
  });
});
