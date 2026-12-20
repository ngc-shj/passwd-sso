/**
 * Integration test (real DB): the schema half of team-admin-service-accounts
 * (docs/archive/review/team-admin-service-accounts-plan.md, B1).
 *
 * - C4: the creator_unrecorded backfill (read from the migration file and run
 *   as passwd_app in a rolled-back transaction), the token guard
 *   (service_account_token_creator_unrecorded_guard) and the revoked_reason
 *   fill.
 * - C5 (D5): service_account_deactivated_via_guard.
 * - C9: the deployed role predicates against the TS maps, the behavioural
 *   role-pair matrices over real member rows, the departure-mark skip, the RLS
 *   context the triggers run in, cross-tenant isolation, and the unbind
 *   trigger through a direct unbind and a real team DELETE.
 *
 * Writes under test run on passwd_app under a tenant context (or the context a
 * cell names) and commit; fixtures are seeded by the superuser. A state the
 * guard refuses (a creator_unrecorded = true row) is seeded by
 * writeRefusedState. Route-level writers (members PUT/DELETE, SCIM, departure
 * helpers) are B5's; here the triggers are driven by the SQL those writers
 * issue.
 *
 * Run: npm run test:integration -- team-admin-sa-schema
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import type { Prisma, TeamRole, TenantRole } from "@prisma/client";
import {
  appConnectionString,
  assertRlsApplies,
  collectNotices,
  createTestContext,
  guardArmOf,
  gucSentinels,
  readGucs,
  redProofOverride,
  setBypassRlsGucs,
  setTestBypass,
  sqlStateOf,
  writeRefusedState,
  type TestContext,
} from "./helpers";
import { createPool } from "@/lib/db/pool-factory";
import { SQLSTATE_CHECK_VIOLATION } from "@/lib/prisma/prisma-error";
import { TEAM_PERMISSION, TEAM_ROLE_VALUES } from "@/lib/constants";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { TENANT_ROLE } from "@/lib/constants/auth/tenant-role";
import { hasTeamPermission } from "@/lib/auth/access/team-permissions";
import { hasTenantPermission } from "@/lib/auth/access/tenant-permissions";

const hex = (n: number) => randomBytes(n).toString("hex");
const MIGRATION_DIR = "20261220000000_team_admin_service_accounts";
const CREATOR_MIGRATION_DIR = "20261109162613_service_account_token_creator";
const CREATOR_MIGRATION_NAME = CREATOR_MIGRATION_DIR;
const BACKFILL = "sa-token-creator-unrecorded";
const AUTHORITY_BACKFILL = "sa-token-creator-authority-lost";
const CREATOR_BACKFILL = "service-account-token-creator";
const TOKEN_GUARD = "SA_TOKEN_CREATOR_GUARD";
const SOURCE_GUARD = "SA_DEACTIVATION_SOURCE_GUARD";
const GUARD_TRIGGER = "service_account_token_creator_unrecorded_guard";
const MARK = "app.member_departure_users";
const TENANT_ROLES = Object.values(TENANT_ROLE) as TenantRole[];
const TEAM_ROLES = [...TEAM_ROLE_VALUES] as TeamRole[];

type Issuer = "TENANT" | "TEAM";
type Source = "TENANT" | "TEAM" | "CONTAINMENT" | null;

function readMigration(dir: string, override?: string): string {
  return readFileSync((override && redProofOverride(override)) ?? join(process.cwd(), "prisma/migrations", dir, "migration.sql"), "utf8");
}

function blockOf(migration: string, name: string): string {
  const block = new RegExp(`-- BEGIN BACKFILL ${name}\\n([\\s\\S]*?)-- END BACKFILL ${name}`).exec(migration)?.[1];
  if (!block) throw new Error(`backfill block ${name} not found`);
  return block;
}

function outcomeOf(error: unknown, guard: string): string {
  if (error === null) return "committed";
  return guardArmOf(error, guard) ?? sqlStateOf(error) ?? "none";
}

function expectRefused(error: unknown, guard: string, arm: string): void {
  expect({ code: sqlStateOf(error), arm: guardArmOf(error, guard) }, `actual=${outcomeOf(error, guard)}`)
    .toEqual({ code: SQLSTATE_CHECK_VIOLATION, arm });
}

function expectAllowed(error: unknown): void {
  if (error === null) return;
  throw new Error(`expected the write to commit: ${error instanceof Error ? error.message : String(error)}`);
}

describe("team-admin-service-accounts schema — real-DB integration", () => {
  let ctx: TestContext;
  let appPool: pg.Pool;
  const cellTenants: string[] = [];

  beforeAll(async () => {
    ctx = await createTestContext();
    await assertRlsApplies(ctx.app.prisma);
    appPool = createPool({ connectionString: appConnectionString(), max: 4, idleTimeoutMillis: 10_000 });
    const { rows } = await appPool.query<{ super: boolean; bypass: boolean }>(
      `SELECT rolsuper AS super, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]).toEqual({ super: false, bypass: false });
  });

  afterAll(async () => {
    await appPool?.end();
    await ctx.cleanup();
  });

  afterEach(async () => {
    for (const t of cellTenants.splice(0)) await ctx.deleteTestData(t);
  });

  // ── Runners ───────────────────────────────────────────────────

  async function tenantGucs(client: pg.PoolClient, tenantId: string, bypassTables: readonly string[] = []): Promise<void> {
    await client.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.bypass_rls', $2, true),
              set_config('app.bypass_tables', $3, true)`,
      [tenantId, bypassTables.length > 0 ? "on" : "off", bypassTables.join(",")],
    );
  }

  /**
   * `fn` in one passwd_app transaction under `t`'s context, committed when it
   * resolves; the error it threw, or null.
   */
  async function appTx(t: string, fn: (client: pg.PoolClient) => Promise<void>, pool: pg.Pool = appPool): Promise<unknown> {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      await tenantGucs(client, t);
      try {
        await fn(client);
      } catch (error) {
        await client.query("ROLLBACK").catch((e: unknown) => {
          broken = e instanceof Error ? e : new Error(String(e));
        });
        return error;
      }
      await client.query("COMMIT");
      return null;
    } finally {
      client.release(broken);
    }
  }

  const asApp = (t: string, text: string, params: readonly unknown[] = []) =>
    appTx(t, async (c) => {
      await c.query(text, [...params]);
    });

  // ── Fixtures (superuser) ───────────────────────────────────────

  async function sql<T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> {
    return ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<T[]>(text, ...params);
    });
  }

  async function tenant(): Promise<string> {
    const id = await ctx.createTenant();
    cellTenants.push(id);
    return id;
  }

  async function team(t: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
      id, t, `team-${id.slice(0, 8)}`,
    );
    return id;
  }

  async function teamMember(t: string, teamId: string, userId: string, role: TeamRole, o: { deactivated?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, deactivated_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::"TeamRole", true, CASE WHEN $6 THEN now() ELSE NULL END, now(), now())`,
      id, teamId, userId, t, role, o.deactivated ?? false,
    );
    return id;
  }

  async function setTenantRole(t: string, userId: string, role: TenantRole): Promise<void> {
    await sql(`UPDATE tenant_members SET role = $3::"TenantRole" WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, t, userId, role);
  }

  async function serviceAccount(
    t: string,
    creator: string,
    o: { teamId?: string | null; active?: boolean; via?: Source } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, is_active, deactivated_via, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7::"SaDeactivationSource", now(), now())`,
      id, t, o.teamId ?? null, `sa-${id.slice(0, 8)}`, creator, o.active ?? true, o.via ?? null,
    );
    return id;
  }

  async function token(
    t: string,
    saId: string,
    createdBy: string | null,
    o: { issuedVia?: Issuer; createdAt?: Date; revokedReason?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at,
         created_by_id, issued_via, created_at, revoked_at, revoked_reason)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'tok', 'vault:status', now() + interval '30 days',
         $6::uuid, $7::"SaTokenIssuer", COALESCE($8::timestamptz, now()),
         CASE WHEN $9::text IS NULL THEN NULL ELSE now() END, $9::"SaTokenRevokedReason")`,
      id, saId, t, hex(32), hex(4), createdBy, o.issuedVia ?? "TENANT", o.createdAt ?? null, o.revokedReason ?? null,
    );
    return id;
  }

  type TokenState = {
    revoked_at: Date | null;
    revoked_reason: string | null;
    creator_unrecorded: boolean;
    issued_via: Issuer;
    last_used_at: Date | null;
    name: string;
  };

  async function tokenState(id: string): Promise<TokenState> {
    const [row] = await sql<TokenState>(
      `SELECT revoked_at, revoked_reason::text AS revoked_reason, creator_unrecorded, issued_via::text AS issued_via, last_used_at, name
         FROM service_account_tokens WHERE id = $1::uuid`,
      id,
    );
    if (!row) throw new Error(`token ${id} is gone`);
    return row;
  }

  /** null when live, else the reason (or "<null>" for a reasonless revocation). */
  async function revocation(id: string): Promise<string | null> {
    const s = await tokenState(id);
    if (s.revoked_at === null) return null;
    return s.revoked_reason ?? "<null>";
  }

  async function saState(id: string): Promise<{ is_active: boolean; deactivated_via: Source; name: string; team_id: string | null }> {
    const [row] = await sql<{ is_active: boolean; deactivated_via: Source; name: string; team_id: string | null }>(
      `SELECT is_active, deactivated_via::text AS deactivated_via, name, team_id FROM service_accounts WHERE id = $1::uuid`,
      id,
    );
    return row;
  }

  // ── C4: backfill ───────────────────────────────────────────────

  describe("C4: creator_unrecorded backfill", () => {
    it("the migration runs the backfill block before it creates the guard trigger", () => {
      const migration = readMigration(MIGRATION_DIR);
      const end = migration.indexOf(`-- END BACKFILL ${BACKFILL}`);
      const create = migration.indexOf(`CREATE TRIGGER ${GUARD_TRIGGER}`);
      expect(end).toBeGreaterThan(0);
      expect(create).toBeGreaterThan(0);
      expect(end).toBeLessThan(create);
    });

    it("run as passwd_app after 20261109162613's block: marks only a NULL creator minted before that migration finished", async () => {
      const [boundaryRow] = await sql<{ finished_at: Date }>(
        `SELECT finished_at FROM _prisma_migrations WHERE migration_name = $1 AND finished_at IS NOT NULL ORDER BY finished_at LIMIT 1`,
        CREATOR_MIGRATION_NAME,
      );
      expect(boundaryRow?.finished_at).toBeInstanceOf(Date);
      const boundary = boundaryRow.finished_at.getTime();
      const before = new Date(boundary - 86_400_000);
      const after = new Date(boundary + 1_000);

      const t = await tenant();
      const creator = await ctx.createUser(t);
      const approver = await ctx.createUser(t);
      const sa = await serviceAccount(t, creator);
      const nullBefore = await token(t, sa, null, { createdAt: before });
      const nullAfter = await token(t, sa, null, { createdAt: after });
      // Exactly at the boundary: not before it. created_at holds milliseconds and
      // finished_at microseconds, so the transaction below truncates the
      // boundary to the millisecond this token carries.
      const nullAtBoundary = await token(t, sa, null, { createdAt: after });
      await sql(
        `UPDATE service_account_tokens SET created_at = (
           SELECT date_trunc('milliseconds', finished_at) FROM _prisma_migrations
            WHERE migration_name = $2 AND finished_at IS NOT NULL ORDER BY finished_at LIMIT 1
         ) WHERE id = $1::uuid`,
        nullAtBoundary, CREATOR_MIGRATION_NAME,
      );
      const jit = await token(t, sa, null, { createdAt: before });
      const recorded = await token(t, sa, creator, { createdAt: before });
      await sql(
        `INSERT INTO access_requests (id, tenant_id, service_account_id, requested_scope, status, requester_user_id, approved_by_id, approved_at, granted_token_id, expires_at, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'vault:status', 'APPROVED', $4::uuid, $5::uuid, now(), $6::uuid, now() + interval '1 hour', now())`,
        randomUUID(), t, sa, creator, approver, jit,
      );
      const ids = [nullBefore, nullAfter, nullAtBoundary, jit, recorded];

      const creatorBlock = blockOf(readMigration(CREATOR_MIGRATION_DIR), CREATOR_BACKFILL);
      const block = blockOf(readMigration(MIGRATION_DIR, "TEAM_ADMIN_SA_MIGRATION_SQL"), BACKFILL);

      const client = await ctx.su.pool.connect();
      let broken: Error | undefined;
      let result: Record<string, { unrecorded: boolean; createdBy: string | null }> = {};
      let notices: string[] = [];
      try {
        await client.query("BEGIN");
        try {
          await client.query(`ALTER TABLE service_account_tokens DISABLE TRIGGER ${GUARD_TRIGGER}`);
          await client.query(
            `UPDATE _prisma_migrations SET finished_at = date_trunc('milliseconds', finished_at) WHERE migration_name = $1`,
            [CREATOR_MIGRATION_NAME],
          );
          await client.query("SET LOCAL ROLE passwd_app");
          const [principal] = (await client.query<{ bypass: boolean; superuser: boolean }>(
            `SELECT rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
          )).rows;
          expect(principal).toEqual({ bypass: false, superuser: false });
          // Without a bypass the rows are invisible to this principal.
          await client.query(`SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)`);
          expect((await client.query(`SELECT 1 FROM service_account_tokens WHERE id = ANY($1::uuid[])`, [ids])).rowCount).toBe(0);

          await client.query(creatorBlock);
          const collector = collectNotices(client);
          await client.query(block);
          collector.stop();
          notices = collector.messages;

          await setTestBypass(client, ["service_account_tokens"]);
          const { rows } = await client.query<{ id: string; creator_unrecorded: boolean; created_by_id: string | null }>(
            `SELECT id, creator_unrecorded, created_by_id FROM service_account_tokens WHERE id = ANY($1::uuid[])`,
            [ids],
          );
          result = Object.fromEntries(rows.map((r) => [r.id, { unrecorded: r.creator_unrecorded, createdBy: r.created_by_id }]));
        } finally {
          await client.query("ROLLBACK").catch((e: unknown) => {
            broken = e instanceof Error ? e : new Error(String(e));
          });
        }
      } finally {
        client.release(broken);
      }

      expect(result).toEqual({
        [nullBefore]: { unrecorded: true, createdBy: null },
        [nullAfter]: { unrecorded: false, createdBy: null },
        [nullAtBoundary]: { unrecorded: false, createdBy: null },
        [jit]: { unrecorded: false, createdBy: approver },
        [recorded]: { unrecorded: false, createdBy: creator },
      });
      expect(notices.some((m) => /^sa-token-creator-unrecorded backfill: \d+ token\(s\) marked creator_unrecorded/.test(m))).toBe(true);

      // Rolled back: the guard is enabled again and nothing was marked.
      const [trigger] = await sql<{ tgenabled: string }>(
        `SELECT tgenabled::text AS tgenabled FROM pg_trigger WHERE tgname = $1 AND tgrelid = 'public.service_account_tokens'::regclass`,
        GUARD_TRIGGER,
      );
      expect(trigger?.tgenabled).toBe("O");
      expect((await tokenState(nullBefore)).creator_unrecorded).toBe(false);
    });

    async function runBlockWithBoundary(mutation: string): Promise<unknown> {
      const block = blockOf(readMigration(MIGRATION_DIR, "TEAM_ADMIN_SA_MIGRATION_SQL"), BACKFILL);
      const client = await ctx.su.pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        try {
          await client.query(mutation, [CREATOR_MIGRATION_NAME]);
          await client.query(block);
          return null;
        } catch (error) {
          return error;
        } finally {
          await client.query("ROLLBACK").catch((e: unknown) => {
            broken = e instanceof Error ? e : new Error(String(e));
          });
        }
      } finally {
        client.release(broken);
      }
    }

    it("RAISEs when the 20261109162613 row is missing", async () => {
      const error = await runBlockWithBoundary(`DELETE FROM _prisma_migrations WHERE migration_name = $1`);
      expect(error instanceof Error ? error.message : String(error)).toMatch(/no finished 20261109162613_service_account_token_creator row/);
    });

    it("RAISEs when that row's finished_at is NULL", async () => {
      const error = await runBlockWithBoundary(`UPDATE _prisma_migrations SET finished_at = NULL WHERE migration_name = $1`);
      expect(error instanceof Error ? error.message : String(error)).toMatch(/no finished 20261109162613_service_account_token_creator row/);
    });

    it("runs when the row is present (allow pair of the RAISE cells)", async () => {
      expect(await runBlockWithBoundary(`SELECT $1::text`)).toBeNull();
    });
  });

  // ── D6: creator-authority-lost backfill ────────────────────────

  describe("D6: tenant tokens whose creator already lost authority (backfill)", () => {
    it("the migration runs the block after the role predicate it calls and before the C9 triggers", () => {
      const migration = readMigration(MIGRATION_DIR);
      const begin = migration.indexOf(`-- BEGIN BACKFILL ${AUTHORITY_BACKFILL}`);
      expect(begin).toBeGreaterThan(migration.indexOf("FUNCTION public.tenant_role_grants_sa_manage"));
      expect(begin).toBeLessThan(migration.indexOf("CREATE TRIGGER trg_tenant_members_sa_tokens_revoke"));
    });

    it("the migration locks tenant_members before the block, so no demotion commits between its snapshot and the C9 trigger", () => {
      const migration = readMigration(MIGRATION_DIR, "TEAM_ADMIN_SA_MIGRATION_SQL");
      const lock = migration.indexOf("LOCK TABLE tenant_members IN SHARE ROW EXCLUSIVE MODE;");
      expect(lock).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(migration.indexOf(`-- BEGIN BACKFILL ${AUTHORITY_BACKFILL}`));
      // Held until the migration's COMMIT, past the trigger's creation.
      expect(migration.indexOf("COMMIT;")).toBeGreaterThan(migration.indexOf("CREATE TRIGGER trg_tenant_members_sa_tokens_revoke"));
    });

    it("run as passwd_app: revokes the demoted and the departed creator's TENANT tokens only", async () => {
      const t = await tenant();
      const admin = await ctx.createUser(t);
      await setTenantRole(t, admin, "ADMIN");
      const demoted = await ctx.createUser(t);
      // Demoted before any token exists: the C9 trigger has nothing to revoke,
      // which is the state a demotion before this migration left behind.
      await setTenantRole(t, demoted, "MEMBER");
      const departed = await ctx.createUser(t);
      await setTenantRole(t, departed, "ADMIN");
      const sa = await serviceAccount(t, admin);

      const ofAdmin = await token(t, sa, admin);
      const ofDemoted = await token(t, sa, demoted);
      const teamOfDemoted = await token(t, sa, demoted, { issuedVia: "TEAM" });
      const ofDeparted = await token(t, sa, departed);
      const nullCreator = await token(t, sa, null);
      // Revoked before the migration: the block must leave its reason and time.
      const manualOfDemoted = await token(t, sa, demoted, { revokedReason: "MANUAL" });
      // A departure ends the row without a role change, so no C9 trigger fires.
      await sql(`UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, t, departed);
      // MEMBER in t, ADMIN in t2: authority elsewhere does not keep a t token.
      // One active tenant row per user (tenant_members_one_active_per_user), so
      // the t row is the departed one and the t2 ADMIN row is active.
      const t2 = await tenant();
      const elsewhereAdmin = await ctx.createUser(t);
      await setTenantRole(t, elsewhereAdmin, "MEMBER");
      const ofElsewhereAdmin = await token(t, sa, elsewhereAdmin);
      await sql(`UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, t, elsewhereAdmin);
      await sql(
        `INSERT INTO tenant_members (id, tenant_id, user_id, role, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'ADMIN', now(), now())`,
        randomUUID(), t2, elsewhereAdmin,
      );
      const ids = [ofAdmin, ofDemoted, teamOfDemoted, ofDeparted, nullCreator, ofElsewhereAdmin];
      for (const id of ids) expect(await revocation(id)).toBeNull();
      expect(await revocation(manualOfDemoted)).toBe("MANUAL");
      const [{ at: manualRevokedAt }] = await sql<{ at: string }>(
        `SELECT revoked_at::text AS at FROM service_account_tokens WHERE id = $1::uuid`, manualOfDemoted,
      );

      const block = blockOf(readMigration(MIGRATION_DIR, "TEAM_ADMIN_SA_MIGRATION_SQL"), AUTHORITY_BACKFILL);
      const client = await ctx.su.pool.connect();
      let broken: Error | undefined;
      let result: Record<string, string | null> = {};
      let manualRevokedAtAfter: string | undefined;
      let notices: string[] = [];
      try {
        await client.query("BEGIN");
        try {
          await client.query("SET LOCAL ROLE passwd_app");
          const [principal] = (await client.query<{ bypass: boolean; superuser: boolean }>(
            `SELECT rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
          )).rows;
          expect(principal).toEqual({ bypass: false, superuser: false });
          await client.query(`SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)`);
          expect((await client.query(`SELECT 1 FROM service_account_tokens WHERE id = ANY($1::uuid[])`, [ids])).rowCount).toBe(0);

          const collector = collectNotices(client);
          await client.query(block);
          collector.stop();
          notices = collector.messages;

          await setTestBypass(client, ["service_account_tokens"]);
          const { rows } = await client.query<{ id: string; revoked: boolean; reason: string | null }>(
            `SELECT id, revoked_at IS NOT NULL AS revoked, revoked_reason::text AS reason FROM service_account_tokens WHERE id = ANY($1::uuid[])`,
            [[...ids, manualOfDemoted]],
          );
          result = Object.fromEntries(rows.map((r) => [r.id, r.revoked ? r.reason ?? "<null>" : null]));
          manualRevokedAtAfter = (await client.query<{ at: string }>(
            `SELECT revoked_at::text AS at FROM service_account_tokens WHERE id = $1::uuid`,
            [manualOfDemoted],
          )).rows[0]?.at;
        } finally {
          await client.query("ROLLBACK").catch((e: unknown) => {
            broken = e instanceof Error ? e : new Error(String(e));
          });
        }
      } finally {
        client.release(broken);
      }

      expect(result).toEqual({
        [ofAdmin]: null,
        [ofDemoted]: "CREATOR_AUTHORITY_LOST",
        [teamOfDemoted]: null,
        [ofDeparted]: "CREATOR_AUTHORITY_LOST",
        [nullCreator]: null,
        [ofElsewhereAdmin]: "CREATOR_AUTHORITY_LOST",
        [manualOfDemoted]: "MANUAL",
      });
      expect(manualRevokedAtAfter).toBe(manualRevokedAt);
      expect(notices.some((m) => /^sa-token-creator-authority-lost backfill: \d+ token\(s\) revoked as CREATOR_AUTHORITY_LOST/.test(m))).toBe(true);
      // Rolled back.
      expect(await revocation(ofDemoted)).toBeNull();
    });
  });

  // ── C4: token guard ────────────────────────────────────────────

  describe("C4: service_account_token_creator_unrecorded_guard", () => {
    async function base() {
      const t = await tenant();
      const user = await ctx.createUser(t);
      const sa = await serviceAccount(t, user);
      return { t, user, sa };
    }

    /** A legacy row: NULL creator, creator_unrecorded = true (a state only the backfill writes). */
    async function legacyToken(t: string, sa: string): Promise<string> {
      const id = randomUUID();
      await writeRefusedState(
        ctx.su,
        `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at, creator_unrecorded, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'tok', 'vault:status', now() + interval '30 days', true, now() - interval '400 days')`,
        [id, sa, t, hex(32), hex(4)],
      );
      expect((await tokenState(id)).creator_unrecorded).toBe(true);
      return id;
    }

    const INSERT = `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at, created_by_id, issued_via, creator_unrecorded)
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'tok', 'vault:status', now() + interval '30 days', $6::uuid, $7::"SaTokenIssuer", $8)`;

    it("refuses an INSERT with creator_unrecorded = true; no row", async () => {
      const { t, sa } = await base();
      const id = randomUUID();
      expectRefused(await asApp(t, INSERT, [id, sa, t, hex(32), hex(4), null, "TENANT", true]), TOKEN_GUARD, "insert_unrecorded");
      expect(await sql(`SELECT 1 FROM service_account_tokens WHERE id = $1::uuid`, id)).toHaveLength(0);
    });

    it("allows an INSERT with creator_unrecorded = false, of either issuer", async () => {
      const { t, user, sa } = await base();
      for (const issuer of ["TENANT", "TEAM"] as const) {
        const id = randomUUID();
        expectAllowed(await asApp(t, INSERT, [id, sa, t, hex(32), hex(4), user, issuer, false]));
        expect(await tokenState(id)).toMatchObject({ issued_via: issuer, creator_unrecorded: false });
      }
    });

    it("refuses an UPDATE from false to true; unchanged", async () => {
      const { t, sa } = await base();
      const id = await token(t, sa, null);
      expectRefused(await asApp(t, `UPDATE service_account_tokens SET creator_unrecorded = true WHERE id = $1::uuid`, [id]), TOKEN_GUARD, "mark_unrecorded");
      expect((await tokenState(id)).creator_unrecorded).toBe(false);
    });

    it("refuses any change to issued_via, in both directions; unchanged", async () => {
      const { t, user, sa } = await base();
      const tenantToken = await token(t, sa, user, { issuedVia: "TENANT" });
      const teamToken = await token(t, sa, user, { issuedVia: "TEAM" });
      expectRefused(await asApp(t, `UPDATE service_account_tokens SET issued_via = 'TEAM' WHERE id = $1::uuid`, [tenantToken]), TOKEN_GUARD, "issued_via");
      expectRefused(await asApp(t, `UPDATE service_account_tokens SET issued_via = 'TENANT' WHERE id = $1::uuid`, [teamToken]), TOKEN_GUARD, "issued_via");
      expect((await tokenState(tenantToken)).issued_via).toBe("TENANT");
      expect((await tokenState(teamToken)).issued_via).toBe("TEAM");
    });

    it("allows on a legacy row: revocation, the last_used_at write, an UPDATE leaving the flag true, and true -> false", async () => {
      const { t, sa } = await base();
      const id = await legacyToken(t, sa);
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET last_used_at = now() WHERE id = $1::uuid`, [id]));
      expect((await tokenState(id)).last_used_at).not.toBeNull();
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET name = 'renamed', creator_unrecorded = true WHERE id = $1::uuid`, [id]));
      expect(await tokenState(id)).toMatchObject({ name: "renamed", creator_unrecorded: true });
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET revoked_at = now(), revoked_reason = 'CONTAINED' WHERE id = $1::uuid`, [id]));
      expect(await tokenState(id)).toMatchObject({ revoked_reason: "CONTAINED", creator_unrecorded: true });

      const second = await legacyToken(t, sa);
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET creator_unrecorded = false WHERE id = $1::uuid`, [second]));
      expect((await tokenState(second)).creator_unrecorded).toBe(false);
    });
  });

  // ── C4: revoked_reason fill ────────────────────────────────────

  describe("C4: revoked_reason fill", () => {
    it("an old-code revocation that names no reason is filled with MANUAL", async () => {
      const t = await tenant();
      const user = await ctx.createUser(t);
      const sa = await serviceAccount(t, user);
      const id = await token(t, sa, user);
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET revoked_at = now() WHERE id = $1::uuid`, [id]));
      expect(await revocation(id)).toBe("MANUAL");
    });

    it("a revocation that names its reason keeps it", async () => {
      const t = await tenant();
      const user = await ctx.createUser(t);
      const sa = await serviceAccount(t, user);
      const id = await token(t, sa, user);
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET revoked_at = now(), revoked_reason = 'CREATOR_DEPARTED' WHERE id = $1::uuid`, [id]));
      expect(await revocation(id)).toBe("CREATOR_DEPARTED");
    });

    it("a row revoked before the column existed keeps a NULL reason on a later update", async () => {
      const t = await tenant();
      const user = await ctx.createUser(t);
      const sa = await serviceAccount(t, user);
      const id = await token(t, sa, user);
      await writeRefusedState(ctx.su, `UPDATE service_account_tokens SET revoked_at = now() - interval '1 day' WHERE id = $1::uuid`, [id]);
      expect(await revocation(id)).toBe("<null>");
      expectAllowed(await asApp(t, `UPDATE service_account_tokens SET revoked_at = now(), last_used_at = now() WHERE id = $1::uuid`, [id]));
      expect(await revocation(id)).toBe("<null>");
    });
  });

  // ── C5 (D5): deactivated_via ───────────────────────────────────

  describe("C5: service_account_deactivated_via_guard", () => {
    async function sa(o: { active: boolean; via: Source }): Promise<{ t: string; id: string }> {
      const t = await tenant();
      const user = await ctx.createUser(t);
      return { t, id: await serviceAccount(t, user, { active: o.active, via: o.via }) };
    }

    const SET_VIA = `UPDATE service_accounts SET deactivated_via = $2::"SaDeactivationSource" WHERE id = $1::uuid`;

    const allowedMoves: [Source, Source][] = [
      ["TEAM", "CONTAINMENT"],
      ["TENANT", "CONTAINMENT"],
      [null, "CONTAINMENT"],
      ["TEAM", "TENANT"],
      [null, "TENANT"],
    ];
    for (const [from, to] of allowedMoves) {
      it(`allows ${from ?? "NULL"} -> ${to} while inactive`, async () => {
        const { t, id } = await sa({ active: false, via: from });
        expectAllowed(await asApp(t, SET_VIA, [id, to]));
        expect((await saState(id)).deactivated_via).toBe(to);
      });
    }

    const refusedMoves: [Source, Source, string][] = [
      ["CONTAINMENT", "TEAM", "to_team"],
      ["TENANT", "TEAM", "to_team"],
      [null, "TEAM", "to_team"],
      ["TEAM", null, "to_null"],
      ["TENANT", null, "to_null"],
      ["CONTAINMENT", null, "to_null"],
      ["CONTAINMENT", "TENANT", "not_stricter"],
    ];
    for (const [from, to, arm] of refusedMoves) {
      it(`refuses ${from ?? "NULL"} -> ${to ?? "NULL"} while inactive (${arm}); unchanged`, async () => {
        const { t, id } = await sa({ active: false, via: from });
        expectRefused(await asApp(t, SET_VIA, [id, to]), SOURCE_GUARD, arm);
        expect((await saState(id)).deactivated_via).toBe(from);
      });
    }

    it("laundering: a team-shaped PUT (isActive false plus a rename) on an SA inactive at TENANT, CONTAINMENT or NULL is refused; unchanged", async () => {
      for (const from of ["TENANT", "CONTAINMENT", null] as const) {
        const { t, id } = await sa({ active: false, via: from });
        const error = await asApp(t, `UPDATE service_accounts SET is_active = false, name = 'laundered', deactivated_via = 'TEAM' WHERE id = $1::uuid`, [id]);
        expectRefused(error, SOURCE_GUARD, "to_team");
        expect(await saState(id)).toMatchObject({ deactivated_via: from, is_active: false });
        expect((await saState(id)).name).not.toBe("laundered");
      }
    });

    it("clears the source on reactivation, including the old-code PUT that never names the column", async () => {
      const a = await sa({ active: false, via: "CONTAINMENT" });
      expectAllowed(await asApp(a.t, `UPDATE service_accounts SET is_active = true WHERE id = $1::uuid`, [a.id]));
      expect(await saState(a.id)).toMatchObject({ is_active: true, deactivated_via: null });
      const b = await sa({ active: false, via: "TEAM" });
      expectAllowed(await asApp(b.t, `UPDATE service_accounts SET is_active = true, deactivated_via = 'TEAM' WHERE id = $1::uuid`, [b.id]));
      expect(await saState(b.id)).toMatchObject({ is_active: true, deactivated_via: null });
    });

    it("allows an unchanged source: a rename at TEAM, an unrelated update at NULL", async () => {
      const a = await sa({ active: false, via: "TEAM" });
      expectAllowed(await asApp(a.t, `UPDATE service_accounts SET name = 'renamed', is_active = false, deactivated_via = 'TEAM' WHERE id = $1::uuid`, [a.id]));
      expect(await saState(a.id)).toMatchObject({ name: "renamed", deactivated_via: "TEAM" });
      const b = await sa({ active: false, via: null });
      expectAllowed(await asApp(b.t, `UPDATE service_accounts SET description = 'x' WHERE id = $1::uuid`, [b.id]));
      expect((await saState(b.id)).deactivated_via).toBeNull();
    });

    it("active -> inactive keeps what was written: NULL from old code, TEAM from the team PUT", async () => {
      const a = await sa({ active: true, via: null });
      expectAllowed(await asApp(a.t, `UPDATE service_accounts SET is_active = false WHERE id = $1::uuid`, [a.id]));
      expect(await saState(a.id)).toMatchObject({ is_active: false, deactivated_via: null });
      const b = await sa({ active: true, via: null });
      expectAllowed(await asApp(b.t, `UPDATE service_accounts SET is_active = false, deactivated_via = 'TEAM' WHERE id = $1::uuid`, [b.id]));
      expect(await saState(b.id)).toMatchObject({ is_active: false, deactivated_via: "TEAM" });
    });

    it("an UPDATE that sets the column on an active SA reads back NULL", async () => {
      const { t, id } = await sa({ active: true, via: null });
      expectAllowed(await asApp(t, SET_VIA, [id, "CONTAINMENT"]));
      expect(await saState(id)).toMatchObject({ is_active: true, deactivated_via: null });
    });
  });

  // ── C9: role predicates ────────────────────────────────────────

  describe("C9: the deployed role predicates match the TS maps", () => {
    it("team_role_grants_team_update(role) = hasTeamPermission(role, TEAM_UPDATE) for every team role, as passwd_app", async () => {
      expect(TEAM_ROLES.length).toBeGreaterThan(0);
      const { rows } = await appPool.query<{ role: TeamRole; grants: boolean }>(
        `SELECT r::text AS role, public.team_role_grants_team_update(r) AS grants FROM unnest(enum_range(NULL::"TeamRole")) AS r`,
      );
      expect(rows.map((r) => r.role).sort()).toEqual([...TEAM_ROLES].sort());
      expect(Object.fromEntries(rows.map((r) => [r.role, r.grants])))
        .toEqual(Object.fromEntries(TEAM_ROLES.map((r) => [r, hasTeamPermission(r, TEAM_PERMISSION.TEAM_UPDATE)])));
    });

    it("tenant_role_grants_sa_manage(role) = hasTenantPermission(role, SERVICE_ACCOUNT_MANAGE) for every tenant role, as passwd_app", async () => {
      const { rows } = await appPool.query<{ role: TenantRole; grants: boolean }>(
        `SELECT r::text AS role, public.tenant_role_grants_sa_manage(r) AS grants FROM unnest(enum_range(NULL::"TenantRole")) AS r`,
      );
      expect(rows.map((r) => r.role).sort()).toEqual([...TENANT_ROLES].sort());
      expect(Object.fromEntries(rows.map((r) => [r.role, r.grants])))
        .toEqual(Object.fromEntries(TENANT_ROLES.map((r) => [r, hasTenantPermission(r, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE)])));
    });

    it("EXECUTE on every new routine is not held by PUBLIC", async () => {
      const rows = await sql<{ name: string; public_exec: boolean }>(
        `SELECT p.oid::regprocedure::text AS name,
                COALESCE(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false) AS public_exec
           FROM pg_proc p
           LEFT JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a ON true
          WHERE p.pronamespace = 'public'::regnamespace
            AND p.proname = ANY($1::text[])
          GROUP BY p.oid`,
        [
          "service_account_token_creator_unrecorded_guard", "service_account_token_revoked_reason_fill",
          "service_account_deactivated_via_guard", "team_role_grants_team_update", "tenant_role_grants_sa_manage",
          "sa_tokens_revoke_on_team_authority_loss", "sa_tokens_revoke_on_tenant_authority_loss", "sa_tokens_revoke_on_sa_unbind",
        ],
      );
      expect(rows).toHaveLength(8);
      expect(rows.filter((r) => r.public_exec)).toEqual([]);
    });
  });

  // ── C9: team role trigger ──────────────────────────────────────

  type TeamChange = { kind: "role"; to: TeamRole } | { kind: "remove" } | { kind: "deactivate" };
  const changeLabel = (c: TeamChange) => (c.kind === "role" ? c.to : c.kind);

  /** One creator `u` in team A at `old`, ADMIN in team B; the tokens the change may and may not reach. */
  async function teamFixture(old: TeamRole) {
    const t = await tenant();
    const teamA = await team(t);
    const teamB = await team(t);
    const u = await ctx.createUser(t);
    const other = await ctx.createUser(t);
    const memberId = await teamMember(t, teamA, u, old);
    await teamMember(t, teamB, u, "ADMIN");
    await teamMember(t, teamA, other, "ADMIN");
    const saA = await serviceAccount(t, other, { teamId: teamA });
    const saB = await serviceAccount(t, other, { teamId: teamB });
    return {
      t, teamA, teamB, u, other, memberId,
      teamToken: await token(t, saA, u, { issuedVia: "TEAM" }),
      otherCreatorToken: await token(t, saA, other, { issuedVia: "TEAM" }),
      tenantToken: await token(t, saA, u, { issuedVia: "TENANT" }),
      otherTeamToken: await token(t, saB, u, { issuedVia: "TEAM" }),
    };
  }

  function teamChangeSql(c: TeamChange): { text: string; params: (id: string) => unknown[] } {
    if (c.kind === "role") return { text: `UPDATE team_members SET role = $2::"TeamRole" WHERE id = $1::uuid`, params: (id) => [id, c.to] };
    if (c.kind === "remove") return { text: `DELETE FROM team_members WHERE id = $1::uuid`, params: (id) => [id] };
    return { text: `UPDATE team_members SET deactivated_at = now() WHERE id = $1::uuid`, params: (id) => [id] };
  }

  describe("C9: team_members role trigger — behavioural matrix", () => {
    const changes: [TeamRole, TeamChange][] = [];
    for (const old of TEAM_ROLES) {
      for (const to of TEAM_ROLES) if (to !== old) changes.push([old, { kind: "role", to }]);
      changes.push([old, { kind: "remove" }], [old, { kind: "deactivate" }]);
    }
    for (const [old, change] of changes) {
      const lost = hasTeamPermission(old, TEAM_PERMISSION.TEAM_UPDATE)
        && !(change.kind === "role" && hasTeamPermission(change.to, TEAM_PERMISSION.TEAM_UPDATE));
      it(`${old} -> ${changeLabel(change)}: ${lost ? "revokes the creator's TEAM token on that team" : "revokes nothing"}`, async () => {
        const f = await teamFixture(old);
        const { text, params } = teamChangeSql(change);
        expectAllowed(await asApp(f.t, text, params(f.memberId)));
        expect({
          teamToken: await revocation(f.teamToken),
          otherCreatorToken: await revocation(f.otherCreatorToken),
          tenantToken: await revocation(f.tenantToken),
          otherTeamToken: await revocation(f.otherTeamToken),
        }).toEqual({
          teamToken: lost ? "CREATOR_AUTHORITY_LOST" : null,
          otherCreatorToken: null,
          tenantToken: null,
          otherTeamToken: null,
        });
      });
    }

    it("re-promotion does not revive a revoked token", async () => {
      const f = await teamFixture("ADMIN");
      expectAllowed(await asApp(f.t, `UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [f.memberId]));
      const revokedAt = (await tokenState(f.teamToken)).revoked_at;
      expect(revokedAt).not.toBeNull();
      expectAllowed(await asApp(f.t, `UPDATE team_members SET role = 'ADMIN' WHERE id = $1::uuid`, [f.memberId]));
      expect(await tokenState(f.teamToken)).toMatchObject({ revoked_at: revokedAt, revoked_reason: "CREATOR_AUTHORITY_LOST" });
    });

    it("a change to an already deactivated row revokes nothing", async () => {
      const f = await teamFixture("ADMIN");
      const t = f.t;
      const teamC = await team(t);
      const deactivated = await teamMember(t, teamC, f.u, "ADMIN", { deactivated: true });
      const saC = await serviceAccount(t, f.other, { teamId: teamC });
      const tok = await token(t, saC, f.u, { issuedVia: "TEAM" });
      expectAllowed(await asApp(t, `UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [deactivated]));
      expectAllowed(await asApp(t, `DELETE FROM team_members WHERE id = $1::uuid`, [deactivated]));
      expect(await revocation(tok)).toBeNull();
    });

    it("a token already revoked keeps its reason", async () => {
      const f = await teamFixture("ADMIN");
      const t = f.t;
      const [{ sa }] = await sql<{ sa: string }>(`SELECT service_account_id AS sa FROM service_account_tokens WHERE id = $1::uuid`, f.teamToken);
      const manual = await token(t, sa, f.u, { issuedVia: "TEAM", revokedReason: "MANUAL" });
      expectAllowed(await asApp(t, `UPDATE team_members SET role = 'VIEWER' WHERE id = $1::uuid`, [f.memberId]));
      expect(await revocation(manual)).toBe("MANUAL");
      expect(await revocation(f.teamToken)).toBe("CREATOR_AUTHORITY_LOST");
    });
  });

  // ── C9: tenant role trigger ────────────────────────────────────

  async function tenantFixture(old: TenantRole) {
    const t = await tenant();
    const u = await ctx.createUser(t);
    const other = await ctx.createUser(t);
    await setTenantRole(t, u, old);
    const teamA = await team(t);
    const sa = await serviceAccount(t, other);
    const teamSa = await serviceAccount(t, other, { teamId: teamA });
    return {
      t, u, other,
      tenantToken: await token(t, sa, u, { issuedVia: "TENANT" }),
      otherCreatorToken: await token(t, sa, other, { issuedVia: "TENANT" }),
      teamToken: await token(t, teamSa, u, { issuedVia: "TEAM" }),
    };
  }

  const SET_TENANT_ROLE = `UPDATE tenant_members SET role = $3::"TenantRole" WHERE tenant_id = $1::uuid AND user_id = $2::uuid`;

  describe("C9: tenant_members role trigger — behavioural matrix", () => {
    for (const old of TENANT_ROLES) {
      for (const to of TENANT_ROLES) {
        if (to === old) continue;
        const lost = hasTenantPermission(old, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE)
          && !hasTenantPermission(to, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE);
        it(`${old} -> ${to}: ${lost ? "revokes the creator's TENANT tokens in that tenant" : "revokes nothing"}`, async () => {
          const f = await tenantFixture(old);
          expectAllowed(await asApp(f.t, SET_TENANT_ROLE, [f.t, f.u, to]));
          expect({
            tenantToken: await revocation(f.tenantToken),
            otherCreatorToken: await revocation(f.otherCreatorToken),
            teamToken: await revocation(f.teamToken),
          }).toEqual({ tenantToken: lost ? "CREATOR_AUTHORITY_LOST" : null, otherCreatorToken: null, teamToken: null });
        });
      }
    }

    it("a role change on a deactivated row, or one deactivating the row in the same UPDATE, revokes nothing", async () => {
      const a = await tenantFixture("ADMIN");
      expectAllowed(await asApp(a.t, `UPDATE tenant_members SET role = 'MEMBER', deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, [a.t, a.u]));
      expect(await revocation(a.tenantToken)).toBeNull();

      const b = await tenantFixture("ADMIN");
      await sql(`UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, b.t, b.u);
      expectAllowed(await asApp(b.t, SET_TENANT_ROLE, [b.t, b.u, "MEMBER"]));
      expect(await revocation(b.tenantToken)).toBeNull();
    });

    it("a demotion in tenant A leaves the same user's tokens in tenant B untouched", async () => {
      const a = await tenantFixture("ADMIN");
      const tB = await tenant();
      // One active tenant row per user (tenant_members_one_active_per_user): the
      // user's row in B is a departed ADMIN's, whose tokens there predate it.
      await sql(
        `INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'ADMIN', now(), now(), now())`,
        randomUUID(), tB, a.u,
      );
      const ownerB = await ctx.createUser(tB);
      const saB = await serviceAccount(tB, ownerB);
      const tokenB = await token(tB, saB, a.u, { issuedVia: "TENANT" });
      expectAllowed(await asApp(a.t, SET_TENANT_ROLE, [a.t, a.u, "MEMBER"]));
      expect(await revocation(a.tenantToken)).toBe("CREATOR_AUTHORITY_LOST");
      expect(await revocation(tokenB)).toBeNull();
    });
  });

  // ── C9: departure mark ─────────────────────────────────────────

  describe("C9: the role triggers skip users named in app.member_departure_users", () => {
    const setMark = (c: pg.PoolClient, value: string) => c.query(`SELECT set_config('${MARK}', $1, true)`, [value]);

    it("per user: A marked and demoted is skipped, B demoted in the same transaction is revoked", async () => {
      const a = await teamFixture("ADMIN");
      const bUser = await ctx.createUser(a.t);
      const bMember = await teamMember(a.t, a.teamA, bUser, "ADMIN");
      const [{ sa }] = await sql<{ sa: string }>(`SELECT service_account_id AS sa FROM service_account_tokens WHERE id = $1::uuid`, a.teamToken);
      const bToken = await token(a.t, sa, bUser, { issuedVia: "TEAM" });
      expectAllowed(await appTx(a.t, async (c) => {
        await setMark(c, `${randomUUID()},${a.u.toUpperCase()}`);
        await c.query(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [a.memberId]);
        await c.query(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [bMember]);
      }));
      expect(await revocation(a.teamToken)).toBeNull();
      expect(await revocation(bToken)).toBe("CREATOR_AUTHORITY_LOST");
    });

    it("a marked user's team removal and tenant demotion are skipped", async () => {
      const f = await teamFixture("ADMIN");
      await setTenantRole(f.t, f.u, "ADMIN");
      const sa = await serviceAccount(f.t, f.other);
      const tenantTok = await token(f.t, sa, f.u, { issuedVia: "TENANT" });
      expectAllowed(await appTx(f.t, async (c) => {
        await setMark(c, f.u);
        await c.query(`DELETE FROM team_members WHERE id = $1::uuid`, [f.memberId]);
        await c.query(SET_TENANT_ROLE, [f.t, f.u, "MEMBER"]);
      }));
      expect(await revocation(f.teamToken)).toBeNull();
      expect(await revocation(tenantTok)).toBeNull();
    });

    it("an empty mark, or one restored before the change, does not skip", async () => {
      const a = await teamFixture("ADMIN");
      expectAllowed(await appTx(a.t, async (c) => {
        await setMark(c, "");
        await c.query(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [a.memberId]);
      }));
      expect(await revocation(a.teamToken)).toBe("CREATOR_AUTHORITY_LOST");

      const b = await teamFixture("ADMIN");
      expectAllowed(await appTx(b.t, async (c) => {
        await setMark(c, b.u);
        await setMark(c, "");
        await c.query(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [b.memberId]);
      }));
      expect(await revocation(b.teamToken)).toBe("CREATOR_AUTHORITY_LOST");
    });

    it("a transaction-local mark committed on a connection does not skip a later transaction on it", async () => {
      const f = await teamFixture("ADMIN");
      const single = createPool({ connectionString: appConnectionString(), max: 1, idleTimeoutMillis: 10_000 });
      try {
        const pids: number[] = [];
        expectAllowed(await appTx(f.t, async (c) => {
          pids.push((await c.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0].pid);
          await setMark(c, f.u);
        }, single));
        expectAllowed(await appTx(f.t, async (c) => {
          pids.push((await c.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0].pid);
          await c.query(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [f.memberId]);
        }, single));
        expect(pids[0]).toBe(pids[1]);
      } finally {
        await single.end();
      }
      expect(await revocation(f.teamToken)).toBe("CREATOR_AUTHORITY_LOST");
    });
  });

  // ── C9: RLS context ────────────────────────────────────────────

  describe("C9: the triggers revoke whatever RLS context the writer runs in", () => {
    /** One statement on a fresh connection (app.tenant_id never set), under a bypass naming only `tables`. */
    async function onFreshConnection(text: string, params: unknown[], tables: string, tenantId?: string): Promise<void> {
      const fresh = createPool({ connectionString: appConnectionString(), max: 1 });
      try {
        const client = await fresh.connect();
        try {
          expect((await client.query<{ v: string | null }>(`SELECT current_setting('app.tenant_id', true) AS v`)).rows[0].v).toBeNull();
          await client.query("BEGIN");
          const purpose = gucSentinels().purpose;
          await client.query(
            `SELECT set_config('app.bypass_rls', 'on', true), set_config('app.bypass_tables', $1, true),
                    set_config('app.bypass_purpose', $2, true)`,
            [tables, purpose],
          );
          if (tenantId !== undefined) await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
          await client.query(text, params);
          // The trigger restored the caller's settings.
          expect(await readGucs(client)).toEqual({ rls: "on", tables, purpose, tenant: tenantId ?? null });
          await client.query("COMMIT");
        } finally {
          client.release();
        }
      } finally {
        await fresh.end();
      }
    }

    it("team_members: no tenant id and a bypass naming only team_members", async () => {
      const f = await teamFixture("ADMIN");
      await onFreshConnection(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [f.memberId], "team_members");
      expect(await revocation(f.teamToken)).toBe("CREATOR_AUTHORITY_LOST");
    });

    it("team_members: another tenant's context with a bypass naming only team_members", async () => {
      const f = await teamFixture("ADMIN");
      const elsewhere = await tenant();
      await onFreshConnection(`UPDATE team_members SET role = 'MEMBER' WHERE id = $1::uuid`, [f.memberId], "team_members", elsewhere);
      expect(await revocation(f.teamToken)).toBe("CREATOR_AUTHORITY_LOST");
    });

    it("tenant_members: no tenant id and a bypass naming only tenant_members", async () => {
      const f = await tenantFixture("ADMIN");
      await onFreshConnection(SET_TENANT_ROLE, [f.t, f.u, "MEMBER"], "tenant_members");
      expect(await revocation(f.tenantToken)).toBe("CREATOR_AUTHORITY_LOST");
    });

    it("service_accounts: no tenant id and a bypass naming only service_accounts", async () => {
      const f = await teamFixture("ADMIN");
      const [{ sa }] = await sql<{ sa: string }>(`SELECT service_account_id AS sa FROM service_account_tokens WHERE id = $1::uuid`, f.teamToken);
      await onFreshConnection(`UPDATE service_accounts SET team_id = NULL WHERE id = $1::uuid`, [sa], "service_accounts");
      expect(await revocation(f.teamToken)).toBe("SA_UNBOUND");
    });
  });

  // ── C9: unbind ─────────────────────────────────────────────────

  describe("C9: unbind trigger", () => {
    it("unbinding an SA revokes its unrevoked TEAM tokens with SA_UNBOUND, and nothing else", async () => {
      const f = await teamFixture("ADMIN");
      const [{ sa }] = await sql<{ sa: string }>(`SELECT service_account_id AS sa FROM service_account_tokens WHERE id = $1::uuid`, f.teamToken);
      const manual = await token(f.t, sa, f.u, { issuedVia: "TEAM", revokedReason: "MANUAL" });
      const sibling = await serviceAccount(f.t, f.other, { teamId: f.teamA });
      const siblingToken = await token(f.t, sibling, f.u, { issuedVia: "TEAM" });
      expectAllowed(await asApp(f.t, `UPDATE service_accounts SET team_id = NULL WHERE id = $1::uuid`, [sa]));
      expect({
        teamToken: await revocation(f.teamToken),
        otherCreatorToken: await revocation(f.otherCreatorToken),
        tenantToken: await revocation(f.tenantToken),
        manual: await revocation(manual),
        siblingToken: await revocation(siblingToken),
        otherTeamToken: await revocation(f.otherTeamToken),
      }).toEqual({
        teamToken: "SA_UNBOUND",
        otherCreatorToken: "SA_UNBOUND",
        tenantToken: null,
        manual: "MANUAL",
        siblingToken: null,
        otherTeamToken: null,
      });
    });

    it("a team DELETE unbinds its SAs and revokes their TEAM tokens with SA_UNBOUND only", async () => {
      const f = await teamFixture("ADMIN");
      const [{ sa }] = await sql<{ sa: string }>(`SELECT service_account_id AS sa FROM service_account_tokens WHERE id = $1::uuid`, f.teamToken);
      expectAllowed(await asApp(f.t, `DELETE FROM teams WHERE id = $1::uuid`, [f.teamA]));
      expect((await saState(sa)).team_id).toBeNull();
      expect({
        teamToken: await revocation(f.teamToken),
        otherCreatorToken: await revocation(f.otherCreatorToken),
        tenantToken: await revocation(f.tenantToken),
        otherTeamToken: await revocation(f.otherTeamToken),
      }).toEqual({ teamToken: "SA_UNBOUND", otherCreatorToken: "SA_UNBOUND", tenantToken: null, otherTeamToken: null });
      const lost = await sql(
        `SELECT 1 FROM service_account_tokens WHERE tenant_id = $1::uuid AND revoked_reason = 'CREATOR_AUTHORITY_LOST'`,
        f.t,
      );
      expect(lost).toHaveLength(0);
    });

    // A team DELETE runs the team_members CASCADE and the service_accounts SET
    // NULL as two RI triggers on teams, fired in trigger-name order, which is
    // the order the two FKs were created in. Each cell re-creates both FKs in
    // a rolled-back transaction so that one fires first, and asserts the order
    // it got: the outcome must not depend on it.
    const FK = { members: "team_members_team_id_fkey", accounts: "service_accounts_team_id_fkey" } as const;
    const orders: { first: keyof typeof FK; second: keyof typeof FK }[] = [
      { first: "members", second: "accounts" },
      { first: "accounts", second: "members" },
    ];
    for (const { first, second } of orders) {
      it(`a team DELETE with the ${first === "members" ? "team_members cascade" : "SA SET NULL"} firing first records SA_UNBOUND only`, async () => {
        const f = await teamFixture("ADMIN");
        const tokens = [f.teamToken, f.otherCreatorToken, f.tenantToken];
        const client = await ctx.su.pool.connect();
        let broken: Error | undefined;
        let reasons: Record<string, string | null> = {};
        let fired: string[] = [];
        try {
          await client.query("BEGIN");
          try {
            const tableOf = { members: "team_members", accounts: "service_accounts" } as const;
            // The later-created FK gets the later trigger name, so `first` is
            // re-created first.
            for (const key of [first, second]) {
              const { rows } = await client.query<{ def: string }>(
                `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass`,
                [FK[key], `public.${tableOf[key]}`],
              );
              expect(rows).toHaveLength(1);
              await client.query(`ALTER TABLE ${tableOf[key]} DROP CONSTRAINT ${FK[key]}`);
              await client.query(`ALTER TABLE ${tableOf[key]} ADD CONSTRAINT ${FK[key]} ${rows[0].def}`);
            }
            fired = (await client.query<{ conname: string }>(
              `SELECT c.conname FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint
                WHERE t.tgrelid = 'public.teams'::regclass AND t.tgname LIKE 'RI_ConstraintTrigger_a_%'
                  AND (t.tgtype & 8) <> 0
                  AND c.conname = ANY($1::text[])
                ORDER BY t.tgname COLLATE "C"`,
              [Object.values(FK)],
            )).rows.map((r) => r.conname);

            await client.query("SET LOCAL ROLE passwd_app");
            await tenantGucs(client, f.t);
            await client.query(`DELETE FROM teams WHERE id = $1::uuid`, [f.teamA]);
            await setTestBypass(client, ["service_account_tokens"]);
            const { rows } = await client.query<{ id: string; reason: string | null }>(
              `SELECT id, revoked_reason::text AS reason FROM service_account_tokens WHERE id = ANY($1::uuid[])`,
              [tokens],
            );
            reasons = Object.fromEntries(rows.map((r) => [r.id, r.reason]));
          } finally {
            await client.query("ROLLBACK").catch((e: unknown) => {
              broken = e instanceof Error ? e : new Error(String(e));
            });
          }
        } finally {
          client.release(broken);
        }
        expect(fired).toEqual([FK[first], FK[second]]);
        expect(reasons).toEqual({ [f.teamToken]: "SA_UNBOUND", [f.otherCreatorToken]: "SA_UNBOUND", [f.tenantToken]: null });
      });
    }
  });
});
