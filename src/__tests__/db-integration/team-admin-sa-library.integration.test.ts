/**
 * Integration test (real DB): the library half of team-admin-service-accounts
 * (docs/archive/review/team-admin-service-accounts-plan.md, B2).
 *
 * - C4: validateServiceAccountToken decides creator authority through
 *   saTokenCreatorVerdicts — TENANT, TEAM, legacy and unknown creators, tenant
 *   and team authority never standing in for each other, re-admission, a
 *   departure older than the token — and a refused token is answered as
 *   revoked with no lastUsedAt write and no audit row; one cell each through
 *   authOrToken and validateV1Auth.
 * - C4 (B5): a TEAM token whose creator is demoted or whose SA is unbound, and
 *   a JIT token whose approver is demoted, are revoked by C9 and refused, and
 *   with the revocation bypassed (triggers off) refused by C4 alone; the policy
 *   off keeps a TEAM token working.
 * - C9: the departure helpers (departFromTenant, departCreatedMembership, the
 *   SCIM user DELETE, a directory-sync run) revoke every token the departing
 *   creators minted with CREATOR_DEPARTED and one audit row per token; the
 *   role trigger revokes none of them because withMemberDepartureMark names
 *   exactly the departing users, for this transaction only.
 *
 * Production code runs on passwd_app under the tenant's RLS context (the
 * validator under its own bypass grant); fixtures are seeded by the superuser.
 *
 * Run: npm run test:integration -- team-admin-sa-library
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { assertRlsApplies, createPrismaForRole, createTestContext, setBypassRlsGucs, type TestContext } from "./helpers";
import { createRaceHelpers } from "./race-helpers";

const { mockFetchOktaUsers } = vi.hoisted(() => ({ mockFetchOktaUsers: vi.fn() }));
vi.mock("@/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/directory-sync/okta", () => ({ fetchOktaUsers: mockFetchOktaUsers }));
vi.mock("@/lib/directory-sync/credentials", () => ({
  decryptCredentials: () => JSON.stringify({ orgUrl: "https://example.okta.com", apiToken: "token" }),
}));
vi.mock("@/lib/webhook-dispatcher", () => ({ dispatchTenantWebhook: vi.fn() }));

import { prisma } from "@/lib/prisma";
import { withTenantRls } from "@/lib/tenant-rls";
import { hashToken } from "@/lib/crypto/crypto-server";
import { validateServiceAccountToken } from "@/lib/auth/tokens/service-account-token";
import { authOrToken } from "@/lib/auth/session/auth-or-token";
import { validateV1Auth } from "@/lib/auth/session/v1-auth";
import { departCreatedMembership, departFromTenant } from "@/lib/team/team-departure";
import { withMemberDepartureMark } from "@/lib/team/member-departure-mark";
import { deactivateScimUser } from "@/lib/services/scim-user-service";
import { runDirectorySync } from "@/lib/directory-sync/engine";
import { TeamRotationInProgressError } from "@/lib/team/team-key-rotation-lock";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { ACTOR_TYPE, AUDIT_ACTION } from "@/lib/constants/audit/audit";

const hex = (n: number) => randomBytes(n).toString("hex");
const ACTOR = { userId: SYSTEM_ACTOR_ID, actorType: ACTOR_TYPE.SYSTEM };
const HOUR = 3_600_000;
type Issuer = "TENANT" | "TEAM";

describe("team-admin-service-accounts library — real-DB integration", () => {
  let ctx: TestContext;
  let side: ReturnType<typeof createPrismaForRole>;
  let race: ReturnType<typeof createRaceHelpers>;
  let tenantId: string;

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

  beforeEach(async () => {
    mockFetchOktaUsers.mockReset();
    tenantId = await ctx.createTenant();
  });

  afterEach(async () => {
    await ctx.deleteTestData(tenantId);
  });

  // ── Fixtures (superuser) ───────────────────────────────────────

  async function sql<T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> {
    return ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<T[]>(text, ...params);
    });
  }

  async function user(role: "OWNER" | "ADMIN" | "MEMBER" = "MEMBER"): Promise<string> {
    const id = await ctx.createUser(tenantId);
    await sql(`UPDATE tenant_members SET role = $2::"TenantRole" WHERE tenant_id = $1::uuid AND user_id = $3::uuid`, tenantId, role, id);
    return id;
  }

  async function team(): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
      id, tenantId, `team-${id.slice(0, 8)}`,
    );
    return id;
  }

  /** A membership whose admission point (admitted_at is NULL on insert) is `createdAt`. */
  async function teamMember(teamId: string, userId: string, role: string, createdAt = new Date(Date.now() - 2 * HOUR)): Promise<void> {
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"TeamRole", true, $6::timestamptz, now())`,
      randomUUID(), teamId, userId, tenantId, role, createdAt,
    );
  }

  async function serviceAccount(creator: string, teamId: string | null = null): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, now(), now())`,
      id, tenantId, teamId, `sa-${id.slice(0, 8)}`, creator,
    );
    return id;
  }

  async function token(
    saId: string,
    createdBy: string | null,
    o: { issuedVia?: Issuer; createdAt?: Date } = {},
  ): Promise<{ id: string; plaintext: string }> {
    const id = randomUUID();
    const plaintext = `sa_${hex(24)}`;
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
         created_by_id, issued_via, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'tok', 'vault:status', now() + interval '30 days',
         $6::uuid, $7::"SaTokenIssuer", COALESCE($8::timestamptz, now() - interval '1 hour'))`,
      id, saId, tenantId, hashToken(plaintext), plaintext.slice(0, 8), createdBy, o.issuedVia ?? "TENANT", o.createdAt ?? null,
    );
    return { id, plaintext };
  }

  /** A legacy NULL-creator token: the guard refuses creator_unrecorded = true on insert, so it is set with the guard trigger off. */
  async function legacyToken(saId: string): Promise<{ id: string; plaintext: string }> {
    const t = await token(saId, null);
    await ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
      await tx.$executeRawUnsafe(`UPDATE service_account_tokens SET creator_unrecorded = true WHERE id = $1::uuid`, t.id);
    });
    return t;
  }

  async function tokenRow(id: string): Promise<{ revoked: boolean; reason: string | null; last_used_at: Date | null }> {
    const [row] = await sql<{ revoked: boolean; reason: string | null; last_used_at: Date | null }>(
      `SELECT revoked_at IS NOT NULL AS revoked, revoked_reason::text AS reason, last_used_at FROM service_account_tokens WHERE id = $1::uuid`,
      id,
    );
    return row;
  }

  async function revokeAudits(): Promise<{ targetId: string; reason: unknown }[]> {
    const rows = await sql<{ payload: { targetId: string; metadata: Record<string, unknown> } }>(
      `SELECT payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' = $2`,
      tenantId, AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_REVOKE,
    );
    return rows.map((r) => ({ targetId: r.payload.targetId, reason: r.payload.metadata.reason }));
  }

  async function auditRowsNaming(tokenId: string): Promise<number> {
    const [row] = await sql<{ n: number }>(
      `SELECT (SELECT count(*)::int FROM audit_outbox WHERE payload::text LIKE '%' || $1 || '%')
            + (SELECT count(*)::int FROM audit_logs WHERE target_id = $1 OR metadata::text LIKE '%' || $1 || '%') AS n`,
      tokenId,
    );
    return row.n;
  }

  const bearer = (plaintext: string, path = "/api/v1/vault/status") =>
    new NextRequest(`http://localhost${path}`, { headers: { authorization: `Bearer ${plaintext}` } });

  const validate = async (plaintext: string) => validateServiceAccountToken(bearer(plaintext));

  /**
   * A refused token: answered as revoked, its lastUsedAt untouched and no
   * audit row written. The positive control validates an accepted token after
   * it and waits for that token's lastUsedAt write to land, so a write the
   * refusal had fired earlier would have landed too.
   */
  async function expectRefused(t: { id: string; plaintext: string }, control: { id: string; plaintext: string }) {
    expect(await validate(t.plaintext)).toEqual({ ok: false, error: "SA_TOKEN_REVOKED" });
    expect((await validate(control.plaintext)).ok).toBe(true);
    await vi.waitFor(async () => expect((await tokenRow(control.id)).last_used_at).not.toBeNull(), { timeout: 5_000 });
    expect(await tokenRow(t.id)).toEqual({ revoked: false, reason: null, last_used_at: null });
    expect(await auditRowsNaming(t.id)).toBe(0);
  }

  /** An accepted TENANT token, the positive control for expectRefused. */
  async function controlToken(): Promise<{ id: string; plaintext: string }> {
    const admin = await user("ADMIN");
    return token(await serviceAccount(admin), admin);
  }

  // ── C4: validation-time creator authority ──────────────────────

  describe("C4: validateServiceAccountToken", () => {
    it("accepts a TENANT token whose creator holds SERVICE_ACCOUNT_MANAGE", async () => {
      const admin = await user("ADMIN");
      const t = await token(await serviceAccount(admin), admin);
      expect(await validate(t.plaintext)).toMatchObject({ ok: true, data: { tokenId: t.id, tenantId } });
    });

    it("refuses a TENANT token whose creator no longer holds SERVICE_ACCOUNT_MANAGE (no trigger revocation in play)", async () => {
      const member = await user("MEMBER");
      const t = await token(await serviceAccount(member), member);
      await expectRefused(t, await controlToken());
    });

    it("accepts a TEAM token whose creator is a team ADMIN and only a tenant MEMBER", async () => {
      const teamId = await team();
      const creator = await user("MEMBER");
      await teamMember(teamId, creator, "ADMIN");
      const t = await token(await serviceAccount(creator, teamId), creator, { issuedVia: "TEAM" });
      expect((await validate(t.plaintext)).ok).toBe(true);
    });

    it("does not let tenant authority stand in for team authority: a TEAM token of a tenant OWNER who is a team MEMBER", async () => {
      const teamId = await team();
      const creator = await user("OWNER");
      await teamMember(teamId, creator, "MEMBER");
      const t = await token(await serviceAccount(creator, teamId), creator, { issuedVia: "TEAM" });
      await expectRefused(t, await controlToken());
    });

    it("does not let team authority stand in for tenant authority: a TENANT token of a team OWNER who is a tenant MEMBER", async () => {
      const teamId = await team();
      const creator = await user("MEMBER");
      await teamMember(teamId, creator, "OWNER");
      const t = await token(await serviceAccount(creator, teamId), creator, { issuedVia: "TENANT" });
      await expectRefused(t, await controlToken());
    });

    it("refuses a TEAM token whose creator's membership began after the token (removed and re-added)", async () => {
      const teamId = await team();
      const creator = await user("MEMBER");
      await teamMember(teamId, creator, "ADMIN", new Date());
      const t = await token(await serviceAccount(creator, teamId), creator, { issuedVia: "TEAM", createdAt: new Date(Date.now() - HOUR) });
      await expectRefused(t, await controlToken());
    });

    /** A statement with every trigger off (session_replication_role): the state C4 alone must refuse. */
    async function withoutTriggers(text: string, ...params: unknown[]): Promise<void> {
      await ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await setBypassRlsGucs(tx);
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        await tx.$executeRawUnsafe(text, ...params);
      });
    }

    async function teamToken(): Promise<{ teamId: string; creator: string; saId: string; t: { id: string; plaintext: string } }> {
      const teamId = await team();
      const creator = await user("MEMBER");
      await teamMember(teamId, creator, "ADMIN");
      const saId = await serviceAccount(creator, teamId);
      return { teamId, creator, saId, t: await token(saId, creator, { issuedVia: "TEAM" }) };
    }

    const demoteInTeam = (teamId: string, userId: string) =>
      `UPDATE team_members SET role = 'MEMBER' WHERE team_id = '${teamId}'::uuid AND user_id = '${userId}'::uuid`;

    it("a TEAM token whose creator is demoted: revoked by C9 and refused; with the revocation bypassed, refused by C4 alone", async () => {
      const byTrigger = await teamToken();
      await sql(demoteInTeam(byTrigger.teamId, byTrigger.creator));
      expect(await tokenRow(byTrigger.t.id)).toMatchObject({ revoked: true, reason: "CREATOR_AUTHORITY_LOST" });
      expect(await validate(byTrigger.t.plaintext)).toEqual({ ok: false, error: "SA_TOKEN_REVOKED" });

      const alone = await teamToken();
      await withoutTriggers(demoteInTeam(alone.teamId, alone.creator));
      await expectRefused(alone.t, await controlToken());
    });

    it("a TEAM token whose SA is unbound: the team delete revokes it (SA_UNBOUND); an unbind with the revocation bypassed is refused by C4 alone", async () => {
      const deleted = await teamToken();
      await withTenantRls(prisma, tenantId, (tx) => tx.team.delete({ where: { id: deleted.teamId }, select: { id: true } }));
      expect(await tokenRow(deleted.t.id)).toMatchObject({ revoked: true, reason: "SA_UNBOUND" });
      expect(await validate(deleted.t.plaintext)).toEqual({ ok: false, error: "SA_TOKEN_REVOKED" });

      const alone = await teamToken();
      await withoutTriggers(`UPDATE service_accounts SET team_id = NULL WHERE id = $1::uuid`, alone.saId);
      await expectRefused(alone.t, await controlToken());
    });

    it("the tenant policy off keeps a TEAM token working", async () => {
      const { t } = await teamToken();
      await sql(`UPDATE tenants SET allow_team_service_account_management = false WHERE id = $1::uuid`, tenantId);
      expect(await validate(t.plaintext)).toMatchObject({ ok: true, data: { tokenId: t.id } });
    });

    it("a JIT token whose approver is demoted: revoked by C9 and refused; with the revocation bypassed, refused by C4 alone", async () => {
      async function jit(): Promise<{ approver: string; t: { id: string; plaintext: string } }> {
        const approver = await user("ADMIN");
        const requester = await user("ADMIN");
        const saId = await serviceAccount(requester);
        const t = await token(saId, approver);
        await sql(
          `INSERT INTO access_requests (id, tenant_id, service_account_id, requested_scope, status, requester_user_id, approved_by_id, approved_at, granted_token_id, expires_at, created_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'vault:status', 'APPROVED', $4::uuid, $5::uuid, now(), $6::uuid, now() + interval '1 hour', now())`,
          randomUUID(), tenantId, saId, requester, approver, t.id,
        );
        return { approver, t };
      }
      const demote = (userId: string) =>
        `UPDATE tenant_members SET role = 'MEMBER' WHERE tenant_id = '${tenantId}'::uuid AND user_id = '${userId}'::uuid`;

      const byTrigger = await jit();
      await sql(demote(byTrigger.approver));
      expect(await tokenRow(byTrigger.t.id)).toMatchObject({ revoked: true, reason: "CREATOR_AUTHORITY_LOST" });
      expect(await validate(byTrigger.t.plaintext)).toEqual({ ok: false, error: "SA_TOKEN_REVOKED" });

      const alone = await jit();
      await withoutTriggers(demote(alone.approver));
      await expectRefused(alone.t, await controlToken());
    });

    it("accepts a legacy NULL-creator token minted before creators were recorded", async () => {
      const admin = await user("ADMIN");
      const t = await legacyToken(await serviceAccount(admin));
      expect((await validate(t.plaintext)).ok).toBe(true);
    });

    it("refuses a NULL creator without creator_unrecorded (a deleted creator, or the rollout window)", async () => {
      const admin = await user("ADMIN");
      const t = await token(await serviceAccount(admin), null);
      await expectRefused(t, await controlToken());
    });

    it("accepts a token whose creator departed and returned before it was created", async () => {
      const admin = await user("ADMIN");
      await sql(
        `INSERT INTO tenant_member_departures (tenant_id, user_id, departed_at) VALUES ($1::uuid, $2::uuid, now() - interval '3 hours')`,
        tenantId, admin,
      );
      const t = await token(await serviceAccount(admin), admin);
      expect((await validate(t.plaintext)).ok).toBe(true);
    });

    it("refuses a token whose creator departed after it, seeded with revoked_at still NULL (C4 alone)", async () => {
      const admin = await user("ADMIN");
      const t = await token(await serviceAccount(admin), admin);
      await sql(
        `INSERT INTO tenant_member_departures (tenant_id, user_id, departed_at) VALUES ($1::uuid, $2::uuid, now())`,
        tenantId, admin,
      );
      await expectRefused(t, await controlToken());
    });

    it("authOrToken answers a refused token as no authentication, and an accepted one as the service account", async () => {
      const member = await user("MEMBER");
      const refused = await token(await serviceAccount(member), member);
      const accepted = await controlToken();
      expect(await authOrToken(bearer(refused.plaintext))).toBeNull();
      expect(await authOrToken(bearer(accepted.plaintext))).toMatchObject({ type: "service_account", tokenId: accepted.id, tenantId });
      expect((await tokenRow(refused.id)).last_used_at).toBeNull();
    });

    it("validateV1Auth answers a refused token 401, and an accepted one with the tenant", async () => {
      const member = await user("MEMBER");
      const refused = await token(await serviceAccount(member), member);
      const accepted = await controlToken();
      const denied = await validateV1Auth(bearer(refused.plaintext), "vault:status");
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.response.status).toBe(401);
      expect(await validateV1Auth(bearer(accepted.plaintext), "vault:status")).toMatchObject({ ok: true, data: { tenantId } });
      expect((await tokenRow(refused.id)).last_used_at).toBeNull();
    });
  });

  // ── C9: departure revokes with CREATOR_DEPARTED, the trigger none ──

  /** A team ADMIN (tenant MEMBER) with one TEAM and one TENANT token on the team's SA. */
  async function creatorWithTokens(teamId: string): Promise<{ id: string; tokens: string[] }> {
    const id = await user("MEMBER");
    await teamMember(teamId, id, "ADMIN");
    const sa = await serviceAccount(id, teamId);
    return { id, tokens: [(await token(sa, id, { issuedVia: "TEAM" })).id, (await token(sa, id, { issuedVia: "TENANT" })).id] };
  }

  async function expectDepartedTokens(tokens: string[]): Promise<void> {
    for (const id of tokens) expect(await tokenRow(id), id).toMatchObject({ revoked: true, reason: "CREATOR_DEPARTED" });
    const audits = await revokeAudits();
    expect(audits.filter((a) => tokens.includes(a.targetId)).sort((a, b) => a.targetId.localeCompare(b.targetId)))
      .toEqual([...tokens].sort().map((targetId) => ({ targetId, reason: "CREATOR_DEPARTED" })));
  }

  describe("C9: departure audit", () => {
    it("departFromTenant: one audit row per token of either issuer, CREATOR_DEPARTED, none by the trigger", async () => {
      const teamId = await team();
      const creator = await creatorWithTokens(teamId);
      await withTenantRls(prisma, tenantId, (tx) => departFromTenant(tx, tenantId, [creator.id], { actor: ACTOR }));
      await expectDepartedTokens(creator.tokens);
    });

    it("departCreatedMembership: the same, for a row created deactivated", async () => {
      const teamId = await team();
      const creator = await creatorWithTokens(teamId);
      // In the transaction that then departs it, as a SCIM POST or directory sync
      // would: the departed-member guard refuses a commit that leaves the
      // deactivated row beside active team memberships.
      await withTenantRls(prisma, tenantId, async (tx) => {
        await tx.$executeRaw`UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = ${tenantId}::uuid AND user_id = ${creator.id}::uuid`;
        await departCreatedMembership(tx, tenantId, [creator.id], { actor: ACTOR });
      });
      await expectDepartedTokens(creator.tokens);
    });

    it("the SCIM user DELETE (which deletes the team_members rows): the same", async () => {
      const teamId = await team();
      const creator = await creatorWithTokens(teamId);
      await withTenantRls(prisma, tenantId, () => deactivateScimUser(tenantId, creator.id, ACTOR));
      await expectDepartedTokens(creator.tokens);
    });
  });

  describe("C9: the departure mark", () => {
    it("two users departing in one transaction both get CREATOR_DEPARTED, one audit row per token", async () => {
      const teamId = await team();
      const a = await creatorWithTokens(teamId);
      const b = await creatorWithTokens(teamId);
      await withTenantRls(prisma, tenantId, (tx) => departFromTenant(tx, tenantId, [a.id, b.id], { actor: ACTOR }));
      await expectDepartedTokens([...a.tokens, ...b.tokens]);
    });

    it("departFromTenant twice in one transaction: every token still gets its CREATOR_DEPARTED row", async () => {
      const teamId = await team();
      const a = await creatorWithTokens(teamId);
      const b = await creatorWithTokens(teamId);
      await withTenantRls(prisma, tenantId, async (tx) => {
        await departFromTenant(tx, tenantId, [a.id], { actor: ACTOR });
        await departFromTenant(tx, tenantId, [b.id], { actor: ACTOR });
      });
      await expectDepartedTokens([...a.tokens, ...b.tokens]);
    });

    it("is per user, and restored after the helper: A departs and B is demoted in the same transaction, B's TEAM token CREATOR_AUTHORITY_LOST", async () => {
      const teamId = await team();
      const a = await creatorWithTokens(teamId);
      const b = await creatorWithTokens(teamId);
      await withTenantRls(prisma, tenantId, async (tx) => {
        await departFromTenant(tx, tenantId, [a.id], { actor: ACTOR });
        await tx.$executeRaw`UPDATE team_members SET role = 'MEMBER' WHERE team_id = ${teamId}::uuid AND user_id = ${b.id}::uuid`;
      });
      await expectDepartedTokens(a.tokens);
      expect(await tokenRow(b.tokens[0])).toMatchObject({ revoked: true, reason: "CREATOR_AUTHORITY_LOST" });
      expect(await tokenRow(b.tokens[1])).toMatchObject({ revoked: false });
      expect((await revokeAudits()).filter((r) => b.tokens.includes(r.targetId))).toEqual([]);
    });

    it("is transaction-local: on one connection, a demotion after a committed departure is revoked by the trigger", async () => {
      const single = createPrismaForRole("app", { max: 1 });
      try {
        const teamId = await team();
        const a = await creatorWithTokens(teamId);
        const b = await creatorWithTokens(teamId);
        // Both on the same backend: the pool holds one connection.
        const pids: number[] = [];
        await withTenantRls(single.prisma, tenantId, async (tx) => {
          pids.push((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
          await departFromTenant(tx, tenantId, [a.id], { actor: ACTOR });
          // A mark the helper never restored (its callback threw, the caller
          // caught it, and the transaction committed): only is_local = true
          // keeps it from outliving the transaction.
          await withMemberDepartureMark(tx, [b.id], async () => {
            throw new Error("caught by the caller");
          }).catch(() => {});
        });
        await withTenantRls(single.prisma, tenantId, async (tx) => {
          pids.push((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
          const [{ mark }] = await tx.$queryRaw<{ mark: string | null }[]>`SELECT current_setting('app.member_departure_users', true) AS mark`;
          expect(mark ?? "").toBe("");
          await tx.$executeRaw`UPDATE team_members SET role = 'MEMBER' WHERE team_id = ${teamId}::uuid AND user_id = ${a.id}::uuid`;
          await tx.$executeRaw`UPDATE team_members SET role = 'MEMBER' WHERE team_id = ${teamId}::uuid AND user_id = ${b.id}::uuid`;
        });
        expect(pids[0]).toBe(pids[1]);
        expect(await tokenRow(b.tokens[0])).toMatchObject({ revoked: true, reason: "CREATOR_AUTHORITY_LOST" });
      } finally {
        await single.prisma.$disconnect();
        await single.pool.end();
      }
    });

    it("a departure that hits the bounded team-lock timeout inside the mark returns its own error, and writes nothing", async () => {
      const teamId = await team();
      const creator = await creatorWithTokens(teamId);
      const blocker = await race.holdRowLock(`SELECT 1 FROM teams WHERE id = $1::uuid FOR UPDATE`, [teamId]);
      let thrown: unknown;
      try {
        thrown = await withTenantRls(prisma, tenantId, (tx) => departFromTenant(tx, tenantId, [creator.id], { actor: ACTOR }))
          .then(() => null, (e: unknown) => e);
      } finally {
        await blocker.release();
      }
      expect(thrown).toBeInstanceOf(TeamRotationInProgressError);
      for (const id of creator.tokens) expect(await tokenRow(id)).toMatchObject({ revoked: false });
      const [row] = await sql<{ deactivated: boolean }>(
        `SELECT deactivated_at IS NOT NULL AS deactivated FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        tenantId, creator.id,
      );
      expect(row.deactivated).toBe(false);
    });

    it("a directory-sync run departing two team ADMIN creators: every token gets a CREATOR_DEPARTED audit row", async () => {
      const configId = randomUUID();
      await sql(
        `INSERT INTO directory_sync_configs
           (id, tenant_id, provider, display_name, enabled, sync_interval_minutes,
            encrypted_credentials, credentials_iv, credentials_auth_tag, status, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, 'OKTA'::"DirectorySyncProvider", 'test-config', true, 60,
            'cipher', 'iv', 'tag', 'IDLE'::"DirectorySyncStatus", now(), now())`,
        configId, tenantId,
      );
      await user("OWNER");
      const teamId = await team();
      const creators = [await creatorWithTokens(teamId), await creatorWithTokens(teamId)];
      const okta = [];
      for (const c of creators) {
        await sql(`UPDATE tenant_members SET scim_managed = true WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, tenantId, c.id);
        const ext = `ext-${c.id.slice(0, 8)}`;
        await sql(
          `INSERT INTO scim_external_mappings (id, tenant_id, external_id, resource_type, internal_id, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, $3, 'User', $4, now(), now())`,
          randomUUID(), tenantId, ext, c.id,
        );
        const [{ email }] = await sql<{ email: string }>(`SELECT email FROM users WHERE id = $1::uuid`, c.id);
        okta.push({ id: ext, profile: { email, displayName: "User", firstName: "First", lastName: "Last" }, status: "SUSPENDED" });
      }
      mockFetchOktaUsers.mockResolvedValue(okta);

      const result = await runDirectorySync({ configId, tenantId, force: true });

      expect(result.success, result.errorMessage).toBe(true);
      await expectDepartedTokens(creators.flatMap((c) => c.tokens));
    });
  });
});
