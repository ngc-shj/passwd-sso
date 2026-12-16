/**
 * Integration test (real DB): the service-account entry grant schema
 * (docs/archive/review/service-account-entry-grants-plan.md C1).
 *
 * - I3: sa_entry_grant_guard() on service_account_entry_grants — seven arms on
 *   INSERT and on UPDATE (a refresh), each with a paired allow, the N6 early
 *   return and what it does not exempt.
 * - I1/I2/I5: unique pair, CHECKs, cascades, tenant isolation.
 * - I4: the two invalidation triggers (an ItemKey change on the entry, a key
 *   change or clear on the SA), FR5 persistence, paused grants, a writer whose
 *   tenant context hides the grants.
 * - T13: the SA-key race and its mirror, as raw SQL (the C5 route issues the same
 *   statements).
 * - T12: the migration's repair block, read from the migration file.
 *
 * Raw writes run on passwd_app under tenant context. Every refusal asserts
 * SQLSTATE 23514 with its `SA_ENTRY_GRANT_GUARD:<arm>` token and that nothing
 * changed; every guard arm has a paired allow cell. States the guard refuses
 * are reached by writes the guard allows (an SA deactivated, a key re-registered,
 * an entry re-keyed) so the cells show the arm, not a seed trick. One tenant per
 * cell (two where the subject spans tenants), deleted after the cell and swept
 * by ctx.cleanup().
 *
 * The "without the trigger" cells drop one trigger inside a transaction on the
 * per-run scratch database and roll back: the positive assertion above each is
 * shown to be able to fail.
 *
 * Writers of item_key_id are exercised here by the SQL they issue; driving the
 * production routes and services (create, legacy upgrade, rekey, history
 * restore, bulk-import) is the route batch's.
 *
 * Run: npm run test:integration -- service-account-entry-grants
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import type { Prisma } from "@prisma/client";
import {
  appConnectionString,
  assertRlsApplies,
  createTestContext,
  guardArmOf,
  gucSentinels,
  parseNoticeCounts,
  readGucs,
  redProofOverride,
  setBypassRlsGucs,
  setGucs,
  setTestBypass,
  sqlStateOf,
  type TestContext,
} from "./helpers";
import { createRaceHelpers } from "./race-helpers";
import { createPool } from "@/lib/db/pool-factory";
import { prisma } from "@/lib/prisma";
import { SQLSTATE_CHECK_VIOLATION } from "@/lib/prisma/prisma-error";

const hex = (n: number) => randomBytes(n).toString("hex");
const GUARD = "SA_ENTRY_GRANT_GUARD";
const MIGRATION_DIR = "20261217000000_service_account_entry_grants";
const REPAIR_BLOCK = "sa-team-tenant-repair";
const SQLSTATE_UNIQUE_VIOLATION = "23505";
const SQLSTATE_INSUFFICIENT_PRIVILEGE = "42501";

const ARM = {
  ENTRY_TEAM: "entry_team",
  TEAM_TENANT: "team_tenant",
  ITEM_KEY_VERSION: "item_key_version",
  ITEM_KEY_ID: "item_key_id",
  SA_TEAM: "sa_team",
  SA_ACTIVE: "sa_active",
  SA_FINGERPRINT: "sa_fingerprint",
} as const;
type Arm = (typeof ARM)[keyof typeof ARM];

/** What a write ended as: the refusing arm, else its SQLSTATE. */
function outcomeOf(error: unknown): string {
  return guardArmOf(error, GUARD) ?? sqlStateOf(error) ?? "none";
}

// Failures name the actual outcome (`actual=`), so a red-proof can tell a
// refusal that went away from one that changed arms.
function expectGuardError(error: unknown, arm: Arm): void {
  const actual = error === null ? "committed" : outcomeOf(error);
  expect({ code: sqlStateOf(error), arm: guardArmOf(error, GUARD) }, `actual=${actual}`)
    .toEqual({ code: SQLSTATE_CHECK_VIOLATION, arm });
}

/** A write that must have committed: names what refused it otherwise. */
function expectAllowed(error: unknown): void {
  if (error === null) return;
  throw new Error(
    `expected the write to commit (actual=${outcomeOf(error)}): ` +
      `${error instanceof Error ? error.message : String(error)}`,
  );
}

const keyOf = (label: string) => JSON.stringify({ crv: "P-256", kty: "EC", x: label, y: "fixture" });
const fingerprintOf = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

const GRANT_COLUMNS = `id, tenant_id, team_id, service_account_id, entry_id, item_key_id, recipient_key_fingerprint,
  ephemeral_public_key, hkdf_salt, encrypted_item_key, item_key_iv, item_key_auth_tag, wrap_version, created_by_id, updated_at`;

/** INSERT of a grant: $1 id, $2 tenant, $3 team, $4 SA, $5 entry, $6 item key id, $7 fingerprint, $8 creator. */
const INSERT_GRANT = `INSERT INTO service_account_entry_grants (${GRANT_COLUMNS})
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, '${hex(32)}', '${hex(32)}', '${hex(48)}',
          '${hex(12)}', '${hex(16)}', 1, $8::uuid, now())`;

/** A refresh: $1 id, $2 item key id, $3 fingerprint, $4 refresher. Clears the invalidation. */
const REFRESH = `UPDATE service_account_entry_grants
  SET item_key_id = $2::uuid, recipient_key_fingerprint = $3, encrypted_item_key = '${hex(48)}',
      invalidated_at = NULL, invalidated_reason = NULL, refreshed_at = now(), refreshed_by_id = $4::uuid, updated_at = now()
  WHERE id = $1::uuid`;

/** What the guard arms, the I4 triggers and the refresh all share: one tenant, one team, one entry, one SA. */
type Fx = {
  t: string;
  teamId: string;
  owner: string;
  entryId: string;
  itemKeyId: string;
  saId: string;
  key: string;
  fp: string;
};

describe("service-account entry grants — real-DB integration", () => {
  let ctx: TestContext;
  let appPool: pg.Pool;
  let race: ReturnType<typeof createRaceHelpers>;
  const cellTenants: string[] = [];

  beforeAll(async () => {
    ctx = await createTestContext();
    await assertRlsApplies(prisma);
    await assertRlsApplies(ctx.app.prisma);
    appPool = createPool({ connectionString: appConnectionString(), max: 6, idleTimeoutMillis: 10_000 });
    const { rows } = await appPool.query<{ super: boolean; bypass: boolean }>(
      `SELECT rolsuper AS super, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]).toEqual({ super: false, bypass: false });
    // Observation only (pg_locks, pg_stat_activity of every role): the superuser.
    race = createRaceHelpers(ctx.su.pool);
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

  /** `fn` in a passwd_app transaction under `t`'s context, always rolled back. */
  async function withAppTx<T>(t: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await appPool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      await tenantGucs(client, t);
      return await fn(client);
    } finally {
      await client.query("ROLLBACK").catch((e: unknown) => {
        broken = e instanceof Error ? e : new Error(String(e));
      });
      client.release(broken);
    }
  }

  /**
   * One statement as passwd_app under `t`'s context (with a bypass over
   * `bypassTables` when given), committed when it succeeds; the error, or null.
   */
  async function asApp(
    t: string,
    text: string,
    params: readonly unknown[] = [],
    bypassTables: readonly string[] = [],
  ): Promise<unknown> {
    const client = await appPool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      await tenantGucs(client, t, bypassTables);
      try {
        await client.query(text, [...params]);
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

  // ── Fixtures (superuser; every write goes through the guards) ────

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

  /** A team entry; ItemKey v1 under `itemKeyId`, or v0 (no ItemKey) when null. */
  async function entry(t: string, teamId: string, owner: string, itemKeyId: string | null): Promise<string> {
    const id = randomUUID();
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
         1, 1, $9, $10, $11, $12, $13::uuid, 1, $9, 'LOGIN', now(), now()
       )`,
      id, teamId, t, owner, hex(32), hex(12), hex(16), hex(12),
      itemKeyId === null ? 0 : 1,
      itemKeyId === null ? null : hex(48), itemKeyId === null ? null : hex(12), itemKeyId === null ? null : hex(16),
      itemKeyId,
    );
    return id;
  }

  /** An SA of `t`, bound to `teamId` when given, holding `key` when given. */
  async function serviceAccount(
    t: string,
    creator: string,
    o: { teamId?: string | null; key?: string | null; active?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    const key = o.key ?? null;
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, is_active,
         ecdh_public_key, ecdh_public_key_fingerprint, ecdh_public_key_registered_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7::text, $8::text, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END, now(), now())`,
      id, t, o.teamId ?? null, `sa-${id.slice(0, 8)}`, creator, o.active ?? true, key, key === null ? null : fingerprintOf(key),
    );
    return id;
  }

  /** A tenant, a team, an ItemKey v1 entry and a bound, active SA holding a key. */
  async function fixture(): Promise<Fx> {
    const t = await tenant();
    const teamId = await team(t);
    const owner = await ctx.createUser(t);
    const itemKeyId = randomUUID();
    const entryId = await entry(t, teamId, owner, itemKeyId);
    const key = keyOf(randomUUID());
    const saId = await serviceAccount(t, owner, { teamId, key });
    return { t, teamId, owner, entryId, itemKeyId, saId, key, fp: fingerprintOf(key) };
  }

  const grantParams = (f: Fx, o: { id?: string; tenant?: string; team?: string; sa?: string; entry?: string; itemKeyId?: string; fp?: string; creator?: string } = {}) =>
    [o.id ?? randomUUID(), o.tenant ?? f.t, o.team ?? f.teamId, o.sa ?? f.saId, o.entry ?? f.entryId,
      o.itemKeyId ?? f.itemKeyId, o.fp ?? f.fp, o.creator ?? f.owner] as const;

  /** A committed grant through the guard; returns its id. */
  async function addGrant(f: Fx, o: { sa?: string; entry?: string; itemKeyId?: string; fp?: string } = {}): Promise<string> {
    const params = grantParams(f, o);
    await sql(INSERT_GRANT, ...params);
    return params[0];
  }

  async function grantRow(id: string): Promise<Record<string, unknown> | null> {
    const [row] = await sql<{ row: Record<string, unknown> }>(`SELECT to_jsonb(g) AS row FROM service_account_entry_grants g WHERE id = $1::uuid`, id);
    return row?.row ?? null;
  }

  async function invalidation(id: string): Promise<{ at: unknown; reason: unknown }> {
    const row = await grantRow(id);
    if (row === null) throw new Error(`grant ${id} is gone`);
    return { at: row.invalidated_at, reason: row.invalidated_reason };
  }

  const isLive = async (id: string) => (await invalidation(id)).at === null;

  /** A writer of item_key_id: the rekey / restore path's SQL. */
  async function setItemKeyId(entryId: string, itemKeyId: string): Promise<void> {
    const rows = await sql(`UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid RETURNING 1`, entryId, itemKeyId);
    expect(rows).toHaveLength(1);
  }

  /** A writer of the SA's key: register a key (or clear with null), as the PUT / DELETE route does. */
  async function setSaKey(saId: string, key: string | null): Promise<void> {
    const rows = await sql(
      `UPDATE service_accounts SET ecdh_public_key = $2::text, ecdh_public_key_fingerprint = $3::text,
              ecdh_public_key_registered_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END
        WHERE id = $1::uuid RETURNING 1`,
      saId, key, key === null ? null : fingerprintOf(key),
    );
    expect(rows).toHaveLength(1);
  }

  async function setActive(saId: string, active: boolean): Promise<void> {
    expect(await sql(`UPDATE service_accounts SET is_active = $2 WHERE id = $1::uuid RETURNING 1`, saId, active)).toHaveLength(1);
  }

  // ── I3: the guard, INSERT ───────────────────────────────────────

  describe("I3: sa_entry_grant_guard arms on INSERT", () => {
    async function refused(f: Fx, params: readonly unknown[], arm: Arm, as: string = f.t): Promise<void> {
      const id = params[0] as string;
      expectGuardError(await asApp(as, INSERT_GRANT, params), arm);
      expect(await grantRow(id)).toBeNull();
    }

    it("allows an INSERT for an ItemKey v1 entry of the SA's own team under the SA's current key, and stores it", async () => {
      const f = await fixture();
      const params = grantParams(f);
      expectAllowed(await asApp(f.t, INSERT_GRANT, params));
      expect(await grantRow(params[0])).toMatchObject({
        tenant_id: f.t, team_id: f.teamId, service_account_id: f.saId, entry_id: f.entryId,
        item_key_id: f.itemKeyId, recipient_key_fingerprint: f.fp, invalidated_at: null, invalidated_reason: null,
      });
    });

    it("entry_team: a grant naming another team than its entry's is refused; no row", async () => {
      const f = await fixture();
      const other = await team(f.t);
      await refused(f, grantParams(f, { team: other }), ARM.ENTRY_TEAM);
    });

    it("entry_team: a grant naming no entry is refused; no row", async () => {
      const f = await fixture();
      await refused(f, grantParams(f, { entry: randomUUID() }), ARM.ENTRY_TEAM);
    });

    it("team_tenant: a grant whose tenant is not its team's tenant is refused; no row", async () => {
      const f = await fixture();
      const home = await tenant();
      const guest = await ctx.createUser(home);
      const sa = await serviceAccount(home, guest, { key: f.key });
      await refused(f, grantParams(f, { tenant: home, sa, creator: guest }), ARM.TEAM_TENANT, home);
    });

    it("item_key_version: a grant for a legacy v0 entry is refused; no row", async () => {
      const f = await fixture();
      const legacy = await entry(f.t, f.teamId, f.owner, null);
      await refused(f, grantParams(f, { entry: legacy }), ARM.ITEM_KEY_VERSION);
    });

    it("item_key_id: a grant naming another ItemKey than the entry's is refused; no row", async () => {
      const f = await fixture();
      await refused(f, grantParams(f, { itemKeyId: randomUUID() }), ARM.ITEM_KEY_ID);
    });

    it("sa_team: a grant for an SA bound to another team is refused; no row", async () => {
      const f = await fixture();
      const other = await team(f.t);
      const sa = await serviceAccount(f.t, f.owner, { teamId: other, key: f.key });
      await refused(f, grantParams(f, { sa, fp: f.fp }), ARM.SA_TEAM);
    });

    it("sa_team: a grant for an unbound SA is refused; no row", async () => {
      const f = await fixture();
      const sa = await serviceAccount(f.t, f.owner, { teamId: null, key: f.key });
      await refused(f, grantParams(f, { sa }), ARM.SA_TEAM);
    });

    it("sa_team: a grant naming no SA is refused; no row", async () => {
      const f = await fixture();
      await refused(f, grantParams(f, { sa: randomUUID() }), ARM.SA_TEAM);
    });

    it("sa_active: a grant for a deactivated SA is refused; no row", async () => {
      const f = await fixture();
      await setActive(f.saId, false);
      await refused(f, grantParams(f), ARM.SA_ACTIVE);
    });

    it("sa_fingerprint: a grant naming another key than the SA's is refused; no row", async () => {
      const f = await fixture();
      await refused(f, grantParams(f, { fp: fingerprintOf(keyOf("stranger")) }), ARM.SA_FINGERPRINT);
    });

    it("sa_fingerprint: a grant for an SA with no key is refused; no row", async () => {
      const f = await fixture();
      await setSaKey(f.saId, null);
      await refused(f, grantParams(f), ARM.SA_FINGERPRINT);
    });

    it("allows a grant for a trashed entry: trashed is a transient state the read side handles", async () => {
      const f = await fixture();
      await sql(`UPDATE team_password_entries SET deleted_at = now() WHERE id = $1::uuid`, f.entryId);
      const params = grantParams(f);
      expectAllowed(await asApp(f.t, INSERT_GRANT, params));
      expect(await grantRow(params[0])).not.toBeNull();
    });

    it("I1: a second grant for the same (SA, entry) is refused with a unique violation; one row stays", async () => {
      const f = await fixture();
      await addGrant(f);
      const params = grantParams(f);
      const error = await asApp(f.t, INSERT_GRANT, params);
      expect(sqlStateOf(error)).toBe(SQLSTATE_UNIQUE_VIOLATION);
      expect(await grantRow(params[0])).toBeNull();
      expect(await sql(`SELECT 1 FROM service_account_entry_grants WHERE service_account_id = $1::uuid`, f.saId)).toHaveLength(1);
    });
  });

  // ── I3: the guard, UPDATE (a refresh) ────────────────────────────

  describe("I3: sa_entry_grant_guard arms on UPDATE", () => {
    /** A grant, then `drift` moves the world under it; the refresh is attempted afterwards. */
    async function drifted(drift: (f: Fx) => Promise<void>) {
      const f = await fixture();
      const id = await addGrant(f);
      await drift(f);
      return { f, id, before: await grantRow(id) };
    }

    async function refreshRefused(arm: Arm, drift: (f: Fx) => Promise<void>, args: (f: Fx) => [string, string]): Promise<void> {
      const { f, id, before } = await drifted(drift);
      const [itemKeyId, fp] = args(f);
      expectGuardError(await asApp(f.t, REFRESH, [id, itemKeyId, fp, f.owner]), arm);
      expect(await grantRow(id)).toEqual(before);
    }

    it("allows a refresh to the current ItemKey and key, clears the invalidation and records the refresher", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const next = randomUUID();
      await setItemKeyId(f.entryId, next);
      expect((await invalidation(id)).reason).toBe("ITEM_KEY_CHANGED");
      expectAllowed(await asApp(f.t, REFRESH, [id, next, f.fp, f.owner]));
      expect(await grantRow(id)).toMatchObject({
        item_key_id: next, invalidated_at: null, invalidated_reason: null, refreshed_by_id: f.owner,
      });
    });

    it("entry_team: re-pointing a grant at another team than its entry's is refused; the row is unchanged", async () => {
      const { f, id, before } = await drifted(async () => {});
      const other = await team(f.t);
      expectGuardError(await asApp(f.t, `UPDATE service_account_entry_grants SET team_id = $2::uuid WHERE id = $1::uuid`, [id, other]), ARM.ENTRY_TEAM);
      expect(await grantRow(id)).toEqual(before);
    });

    it("team_tenant: re-pointing a grant at a tenant that is not its team's is refused; the row is unchanged", async () => {
      const { f, id, before } = await drifted(async () => {});
      const home = await tenant();
      // The write is admitted by a bypass over the grants table alone, so only the guard can refuse it.
      const error = await asApp(
        f.t,
        `UPDATE service_account_entry_grants SET tenant_id = $2::uuid WHERE id = $1::uuid`,
        [id, home],
        ["service_account_entry_grants"],
      );
      expectGuardError(error, ARM.TEAM_TENANT);
      expect(await grantRow(id)).toEqual(before);
    });

    it("item_key_version: a refresh once the entry is a legacy v0 entry is refused; the row is unchanged", async () => {
      await refreshRefused(
        ARM.ITEM_KEY_VERSION,
        async (f) => {
          const rows = await sql(
            `UPDATE team_password_entries SET item_key_version = 0, item_key_id = NULL, encrypted_item_key = NULL,
                    item_key_iv = NULL, item_key_auth_tag = NULL WHERE id = $1::uuid RETURNING 1`,
            f.entryId,
          );
          expect(rows).toHaveLength(1);
        },
        (f) => [f.itemKeyId, f.fp],
      );
    });

    it("item_key_id: a refresh naming the ItemKey the entry no longer has is refused; the row is unchanged", async () => {
      await refreshRefused(ARM.ITEM_KEY_ID, (f) => setItemKeyId(f.entryId, randomUUID()), (f) => [f.itemKeyId, f.fp]);
    });

    it("sa_team: a refresh once the SA is bound to another team is refused; the row is unchanged", async () => {
      await refreshRefused(
        ARM.SA_TEAM,
        async (f) => {
          const other = await team(f.t);
          expect(await sql(`UPDATE service_accounts SET team_id = $2::uuid WHERE id = $1::uuid RETURNING 1`, f.saId, other)).toHaveLength(1);
        },
        (f) => [f.itemKeyId, f.fp],
      );
    });

    it("sa_active: a refresh once the SA is deactivated is refused; the row is unchanged", async () => {
      await refreshRefused(ARM.SA_ACTIVE, (f) => setActive(f.saId, false), (f) => [f.itemKeyId, f.fp]);
    });

    it("sa_fingerprint: a refresh naming the SA's old key is refused; the row is unchanged", async () => {
      await refreshRefused(ARM.SA_FINGERPRINT, (f) => setSaKey(f.saId, keyOf("replacement")), (f) => [f.itemKeyId, f.fp]);
    });

    it("sa_fingerprint: a refresh to the SA's new key is allowed (the paired allow)", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const replacement = keyOf("replacement");
      await setSaKey(f.saId, replacement);
      expectAllowed(await asApp(f.t, REFRESH, [id, f.itemKeyId, fingerprintOf(replacement), f.owner]));
      expect(await grantRow(id)).toMatchObject({ recipient_key_fingerprint: fingerprintOf(replacement), invalidated_at: null });
    });
  });

  describe("I3: the early return (N6) and what it does not exempt", () => {
    it("allows an invalidation-only UPDATE on a paused grant (SA inactive): the trigger's own write is not refused", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setActive(f.saId, false);
      expectAllowed(await asApp(
        f.t,
        `UPDATE service_account_entry_grants SET invalidated_at = now(), invalidated_reason = 'ITEM_KEY_CHANGED', updated_at = now() WHERE id = $1::uuid`,
        [id],
      ));
      expect(await invalidation(id)).toMatchObject({ reason: "ITEM_KEY_CHANGED" });
    });

    it("allows an updated_at-only UPDATE on a paused grant", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setActive(f.saId, false);
      expectAllowed(await asApp(f.t, `UPDATE service_account_entry_grants SET updated_at = now() + interval '1 minute' WHERE id = $1::uuid`, [id]));
    });

    it("judges a change of any other column on the same paused grant (sa_active); the row is unchanged", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setActive(f.saId, false);
      const before = await grantRow(id);
      expectGuardError(await asApp(f.t, `UPDATE service_account_entry_grants SET encrypted_item_key = '${hex(48)}' WHERE id = $1::uuid`, [id]), ARM.SA_ACTIVE);
      expect(await grantRow(id)).toEqual(before);
    });

    it("judges a raw SET invalidated_at = NULL on a stale grant (item_key_id); the row stays invalidated", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setItemKeyId(f.entryId, randomUUID());
      const before = await grantRow(id);
      expect(before).toMatchObject({ invalidated_reason: "ITEM_KEY_CHANGED" });
      const error = await asApp(f.t, `UPDATE service_account_entry_grants SET invalidated_at = NULL, invalidated_reason = NULL WHERE id = $1::uuid`, [id]);
      expectGuardError(error, ARM.ITEM_KEY_ID);
      expect(await grantRow(id)).toEqual(before);
    });

    it("judges a raw SET invalidated_at = NULL on a grant whose SA key changed (sa_fingerprint); the row stays invalidated", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setSaKey(f.saId, keyOf("replacement"));
      const before = await grantRow(id);
      const error = await asApp(f.t, `UPDATE service_account_entry_grants SET invalidated_at = NULL, invalidated_reason = NULL WHERE id = $1::uuid`, [id]);
      expectGuardError(error, ARM.SA_FINGERPRINT);
      expect(await grantRow(id)).toEqual(before);
    });

    it("judges a change of service_account_id to an inactive SA (sa_active); the row is unchanged", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const other = await serviceAccount(f.t, f.owner, { teamId: f.teamId, key: f.key, active: false });
      const before = await grantRow(id);
      const error = await asApp(f.t, `UPDATE service_account_entry_grants SET service_account_id = $2::uuid WHERE id = $1::uuid`, [id, other]);
      expectGuardError(error, ARM.SA_ACTIVE);
      expect(await grantRow(id)).toEqual(before);
    });

    it("allows the same identity change to an active, bound SA holding the grant's key (the paired allow)", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const other = await serviceAccount(f.t, f.owner, { teamId: f.teamId, key: f.key });
      expectAllowed(await asApp(f.t, `UPDATE service_account_entry_grants SET service_account_id = $2::uuid WHERE id = $1::uuid`, [id, other]));
      expect(await grantRow(id)).toMatchObject({ service_account_id: other });
    });
  });

  // ── I1 / I2 / I5 ─────────────────────────────────────────────────

  describe("schema: CHECKs, cascades, RLS", () => {
    it("refuses invalidated_at set with no reason (CHECK), by the CHECK and not the guard", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const bad = await asApp(f.t, `UPDATE service_account_entry_grants SET invalidated_at = now() WHERE id = $1::uuid`, [id]);
      expect({ code: sqlStateOf(bad), arm: guardArmOf(bad, GUARD) }).toEqual({ code: SQLSTATE_CHECK_VIOLATION, arm: null });
      expect(await invalidation(id)).toEqual({ at: null, reason: null });
    });

    it("refuses a half-registered SA key (CHECK service_accounts_ecdh_key_columns_together)", async () => {
      const f = await fixture();
      const error = await asApp(f.t, `UPDATE service_accounts SET ecdh_public_key = NULL WHERE id = $1::uuid`, [f.saId]);
      expect(sqlStateOf(error)).toBe(SQLSTATE_CHECK_VIOLATION);
      expect((await sql<{ k: string }>(`SELECT ecdh_public_key AS k FROM service_accounts WHERE id = $1::uuid`, f.saId))[0].k).toBe(f.key);
    });

    it("cascades: deleting the SA, the entry or the team deletes its grants", async () => {
      const bySa = await fixture();
      const grantSa = await addGrant(bySa);
      await sql(`DELETE FROM service_accounts WHERE id = $1::uuid`, bySa.saId);
      expect(await grantRow(grantSa)).toBeNull();

      const byEntry = await fixture();
      const grantEntry = await addGrant(byEntry);
      await sql(`DELETE FROM team_password_entries WHERE id = $1::uuid`, byEntry.entryId);
      expect(await grantRow(grantEntry)).toBeNull();

      const byTeam = await fixture();
      const grantTeam = await addGrant(byTeam);
      await sql(`DELETE FROM teams WHERE id = $1::uuid`, byTeam.teamId);
      expect(await grantRow(grantTeam)).toBeNull();
    });

    it("RLS: another tenant's context sees no grant and can neither update nor delete it; its own context sees it", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const other = await tenant();
      const seen = (t: string) => withAppTx(t, async (c) =>
        (await c.query(`SELECT 1 FROM service_account_entry_grants WHERE id = $1::uuid`, [id])).rowCount);
      expect(await seen(other)).toBe(0);
      expect(await seen(f.t)).toBe(1);

      const touched = await withAppTx(other, async (c) => [
        (await c.query(`UPDATE service_account_entry_grants SET updated_at = now() WHERE id = $1::uuid`, [id])).rowCount,
        (await c.query(`DELETE FROM service_account_entry_grants WHERE id = $1::uuid`, [id])).rowCount,
      ]);
      expect(touched).toEqual([0, 0]);
      expect(await grantRow(id)).not.toBeNull();
    });

    it("RLS: an INSERT filed under another tenant than the context is refused (42501); no row", async () => {
      const f = await fixture();
      const other = await tenant();
      const params = grantParams(f);
      const error = await asApp(other, INSERT_GRANT, params);
      expect(sqlStateOf(error)).toBe(SQLSTATE_INSUFFICIENT_PRIVILEGE);
      expect(await grantRow(params[0])).toBeNull();
    });
  });

  // ── I4: invalidation ─────────────────────────────────────────────

  describe("I4: an ItemKey change on the entry", () => {
    it("invalidates the grant with ITEM_KEY_CHANGED, and a grant for another entry of the team stays live", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const otherEntryId = await entry(f.t, f.teamId, f.owner, randomUUID());
      const otherEntry = await sql<{ item_key_id: string }>(`SELECT item_key_id FROM team_password_entries WHERE id = $1::uuid`, otherEntryId);
      const keepId = await addGrant(f, { entry: otherEntryId, itemKeyId: otherEntry[0].item_key_id });
      await setItemKeyId(f.entryId, randomUUID());
      expect(await invalidation(id)).toMatchObject({ reason: "ITEM_KEY_CHANGED" });
      expect((await invalidation(id)).at).not.toBeNull();
      expect(await isLive(keepId)).toBe(true);
    });

    it("FR5: restoring the original ItemKey leaves the grant invalidated, with its first stamp", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setItemKeyId(f.entryId, randomUUID());
      const first = await invalidation(id);
      await setItemKeyId(f.entryId, f.itemKeyId);
      expect(await invalidation(id)).toEqual(first);
    });

    it("leaves the grant live when the write keeps the ItemKey (same value, and an edit of the blob)", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setItemKeyId(f.entryId, f.itemKeyId);
      await sql(`UPDATE team_password_entries SET encrypted_blob = $2, blob_iv = $3, updated_at = now() WHERE id = $1::uuid`, f.entryId, hex(32), hex(12));
      expect(await isLive(id)).toBe(true);
    });

    it("leaves the grant live across a team-key rotation's re-wrap (item_key_id untouched)", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await sql(
        `UPDATE team_password_entries SET encrypted_item_key = $2, item_key_iv = $3, item_key_auth_tag = $4, team_key_version = 2 WHERE id = $1::uuid`,
        f.entryId, hex(48), hex(12), hex(16),
      );
      expect(await isLive(id)).toBe(true);
    });

    it("invalidates a paused grant (trashed entry), and the trigger's UPDATE is not refused by the guard", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await sql(`UPDATE team_password_entries SET deleted_at = now() WHERE id = $1::uuid`, f.entryId);
      await setItemKeyId(f.entryId, randomUUID());
      expect(await invalidation(id)).toMatchObject({ reason: "ITEM_KEY_CHANGED" });
    });

    it("invalidates a grant of a deactivated SA, and the trigger's UPDATE is not refused by the guard", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setActive(f.saId, false);
      await setItemKeyId(f.entryId, randomUUID());
      expect(await invalidation(id)).toMatchObject({ reason: "ITEM_KEY_CHANGED" });
    });

    it("invalidates the grant when the writer's tenant context hides it (bypass over the entries table only)", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const elsewhere = await tenant();
      // Precondition: from the writer's context the grant row is invisible.
      const visible = await withAppTx(elsewhere, async (c) =>
        (await c.query(`SELECT 1 FROM service_account_entry_grants WHERE id = $1::uuid`, [id])).rowCount);
      expect(visible).toBe(0);
      const next = randomUUID();
      expectAllowed(await asApp(elsewhere, `UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid`, [f.entryId, next], ["team_password_entries"]));
      expect((await sql<{ item_key_id: string }>(`SELECT item_key_id FROM team_password_entries WHERE id = $1::uuid`, f.entryId))[0].item_key_id).toBe(next);
      expect(await invalidation(id)).toMatchObject({ reason: "ITEM_KEY_CHANGED" });
    });

    it("leaves the caller's bypass settings as it found them", async () => {
      const f = await fixture();
      await addGrant(f);
      const client = await appPool.connect();
      try {
        await client.query("BEGIN");
        await tenantGucs(client, f.t, ["team_password_entries"]);
        const before = gucSentinels();
        await setGucs(client, { ...before, rls: "on", tables: "team_password_entries" });
        await client.query(`UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid`, [f.entryId, randomUUID()]);
        expect(await readGucs(client)).toEqual({ ...before, rls: "on", tables: "team_password_entries" });
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });

  describe("I4: a key change on the SA", () => {
    it("a different key invalidates every grant of the SA with SA_KEY_CHANGED, and another SA's grants stay live", async () => {
      const f = await fixture();
      const second = await entry(f.t, f.teamId, f.owner, randomUUID());
      const secondKeyId = (await sql<{ item_key_id: string }>(`SELECT item_key_id FROM team_password_entries WHERE id = $1::uuid`, second))[0].item_key_id;
      const a = await addGrant(f);
      const b = await addGrant(f, { entry: second, itemKeyId: secondKeyId });
      const bystander = await serviceAccount(f.t, f.owner, { teamId: f.teamId, key: keyOf("bystander") });
      const c = await addGrant(f, { sa: bystander, fp: fingerprintOf(keyOf("bystander")) });
      await setSaKey(f.saId, keyOf("replacement"));
      expect(await invalidation(a)).toMatchObject({ reason: "SA_KEY_CHANGED" });
      expect(await invalidation(b)).toMatchObject({ reason: "SA_KEY_CHANGED" });
      expect(await isLive(c)).toBe(true);
    });

    it("clearing the key invalidates with SA_KEY_CHANGED", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setSaKey(f.saId, null);
      expect(await invalidation(id)).toMatchObject({ reason: "SA_KEY_CHANGED" });
    });

    it("overwrites an earlier ITEM_KEY_CHANGED reason and keeps the first stamp", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setItemKeyId(f.entryId, randomUUID());
      const first = await invalidation(id);
      expect(first.reason).toBe("ITEM_KEY_CHANGED");
      await setSaKey(f.saId, keyOf("replacement"));
      expect(await invalidation(id)).toEqual({ at: first.at, reason: "SA_KEY_CHANGED" });
    });

    it("an ItemKey change after an SA key change does not take the reason back", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setSaKey(f.saId, keyOf("replacement"));
      await setItemKeyId(f.entryId, randomUUID());
      expect(await invalidation(id)).toMatchObject({ reason: "SA_KEY_CHANGED" });
    });

    it("re-registering the same key leaves a live grant live and an invalidated one as it was", async () => {
      const f = await fixture();
      const live = await addGrant(f);
      const second = await entry(f.t, f.teamId, f.owner, randomUUID());
      const secondKeyId = (await sql<{ item_key_id: string }>(`SELECT item_key_id FROM team_password_entries WHERE id = $1::uuid`, second))[0].item_key_id;
      const stale = await addGrant(f, { entry: second, itemKeyId: secondKeyId });
      await setItemKeyId(second, randomUUID());
      const staleBefore = await invalidation(stale);
      expect(staleBefore.reason).toBe("ITEM_KEY_CHANGED");
      await setSaKey(f.saId, f.key);
      expect(await isLive(live)).toBe(true);
      expect(await invalidation(stale)).toEqual(staleBefore);
    });

    it("counts only grants moved from live to invalidated: N live and M invalidated before, N afterwards", async () => {
      const f = await fixture();
      const entries = [f.entryId];
      const keyIds = [f.itemKeyId];
      for (let i = 0; i < 3; i++) {
        const id = randomUUID();
        entries.push(await entry(f.t, f.teamId, f.owner, id));
        keyIds.push(id);
      }
      const grants: string[] = [];
      for (let i = 0; i < entries.length; i++) grants.push(await addGrant(f, { entry: entries[i], itemKeyId: keyIds[i] }));
      await setItemKeyId(entries[0], randomUUID());
      const count = async () => (await sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM service_account_entry_grants WHERE service_account_id = $1::uuid AND invalidated_at IS NULL`, f.saId,
      ))[0].n;
      const live = await count();
      expect(live).toBe(3);
      await setSaKey(f.saId, keyOf("replacement"));
      expect(live - (await count())).toBe(3);
      expect(await Promise.all(grants.map((g) => invalidation(g).then((v) => v.reason)))).toEqual(
        Array(4).fill("SA_KEY_CHANGED"),
      );
    });

    it("invalidates when the writer's tenant context hides the grant (bypass over the SA table only)", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const elsewhere = await tenant();
      const replacement = keyOf("replacement");
      expectAllowed(await asApp(
        elsewhere,
        `UPDATE service_accounts SET ecdh_public_key = $2, ecdh_public_key_fingerprint = $3 WHERE id = $1::uuid`,
        [f.saId, replacement, fingerprintOf(replacement)],
        ["service_accounts"],
      ));
      expect(await invalidation(id)).toMatchObject({ reason: "SA_KEY_CHANGED" });
    });

    it("invalidates a grant of a deactivated SA, and the trigger's UPDATE is not refused by the guard", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setActive(f.saId, false);
      await setSaKey(f.saId, keyOf("replacement"));
      expect(await invalidation(id)).toMatchObject({ reason: "SA_KEY_CHANGED" });
    });

    it("a refresh revives an invalidated grant only to the current ItemKey and key", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      await setItemKeyId(f.entryId, randomUUID());
      await setSaKey(f.saId, keyOf("replacement"));
      expect((await invalidation(id)).reason).toBe("SA_KEY_CHANGED");
      expectGuardError(await asApp(f.t, REFRESH, [id, f.itemKeyId, f.fp, f.owner]), ARM.ITEM_KEY_ID);
      const current = (await sql<{ item_key_id: string; fp: string }>(
        `SELECT e.item_key_id, s.ecdh_public_key_fingerprint AS fp FROM team_password_entries e, service_accounts s WHERE e.id = $1::uuid AND s.id = $2::uuid`,
        f.entryId, f.saId,
      ))[0];
      expectAllowed(await asApp(f.t, REFRESH, [id, current.item_key_id, current.fp, f.owner]));
      expect(await isLive(id)).toBe(true);
    });
  });

  // ── The invalidation cells would fail without their trigger ─────────

  describe("I4: each positive cell can fail (trigger dropped inside a rolled-back transaction)", () => {
    /** Run `write` with `trigger` dropped from `table`; the transaction is always rolled back. Returns the grant's state afterwards. */
    async function withoutTrigger(f: Fx, id: string, table: string, trigger: string, write: (c: pg.PoolClient) => Promise<void>) {
      const client = await ctx.su.pool.connect();
      let broken: Error | undefined;
      try {
        await client.query("BEGIN");
        try {
          await client.query(`SELECT set_config('app.bypass_rls', 'on', true), set_config('app.bypass_tables', 'service_account_entry_grants,team_password_entries,service_accounts', true)`);
          await client.query(`DROP TRIGGER ${trigger} ON ${table}`);
          await write(client);
          const { rows } = await client.query<{ invalidated_at: unknown; invalidated_reason: unknown }>(
            `SELECT invalidated_at, invalidated_reason FROM service_account_entry_grants WHERE id = $1::uuid`, [id],
          );
          return rows[0];
        } finally {
          await client.query("ROLLBACK").catch((e: unknown) => {
            broken = e instanceof Error ? e : new Error(String(e));
          });
        }
      } finally {
        client.release(broken);
      }
    }

    it("without the entry trigger an ItemKey change leaves the grant live", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const state = await withoutTrigger(f, id, "team_password_entries", "trg_team_password_entries_sa_grants_invalidate", async (c) => {
        await c.query(`UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid`, [f.entryId, randomUUID()]);
      });
      expect(state).toEqual({ invalidated_at: null, invalidated_reason: null });
      expect(await isLive(id)).toBe(true);
    });

    it("without the entry trigger a restore of the original ItemKey is the revival FR5 forbids: a grant live again", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const state = await withoutTrigger(f, id, "team_password_entries", "trg_team_password_entries_sa_grants_invalidate", async (c) => {
        await c.query(`UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid`, [f.entryId, randomUUID()]);
        await c.query(`UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid`, [f.entryId, f.itemKeyId]);
      });
      expect(state).toEqual({ invalidated_at: null, invalidated_reason: null });
    });

    it("without the SA trigger a key change leaves the grant naming the old key live", async () => {
      const f = await fixture();
      const id = await addGrant(f);
      const replacement = keyOf("replacement");
      const state = await withoutTrigger(f, id, "service_accounts", "trg_service_accounts_sa_grants_invalidate", async (c) => {
        await c.query(
          `UPDATE service_accounts SET ecdh_public_key = $2, ecdh_public_key_fingerprint = $3 WHERE id = $1::uuid`,
          [f.saId, replacement, fingerprintOf(replacement)],
        );
      });
      expect(state).toEqual({ invalidated_at: null, invalidated_reason: null });
    });
  });

  // ── T13: the SA-key race and its mirror ──────────────────────────

  describe("races between the SA's key and a grant write", () => {
    const putKey = (f: Fx, key: string) => asApp(
      f.t,
      `UPDATE service_accounts SET ecdh_public_key = $2, ecdh_public_key_fingerprint = $3, ecdh_public_key_registered_at = now() WHERE id = $1::uuid`,
      [f.saId, key, fingerprintOf(key)],
    );

    it("a key PUT parks behind a grant writer's FOR SHARE on the SA; after the writer commits the trigger invalidates its grant", async () => {
      const f = await fixture();
      const params = grantParams(f);
      const replacement = keyOf("replacement");
      const put = await race.parkBehind(
        `SELECT 1 FROM service_accounts WHERE id = $1::uuid FOR SHARE`,
        [f.saId],
        () => putKey(f, replacement),
        async (blocker) => {
          // The writer, still holding its SA lock, writes the grant under the old key: the guard allows it.
          await blocker.query(INSERT_GRANT, [...params]);
        },
      );
      expect(put).toBeNull();
      expect(await invalidation(params[0])).toMatchObject({ reason: "SA_KEY_CHANGED" });
      const live = await sql(
        `SELECT 1 FROM service_account_entry_grants WHERE service_account_id = $1::uuid AND invalidated_at IS NULL AND recipient_key_fingerprint = $2`,
        f.saId, f.fp,
      );
      expect(live).toEqual([]);
    });

    it("mirror: a grant write parks behind a committed-later key PUT, and is then refused (sa_fingerprint); no row", async () => {
      const f = await fixture();
      const params = grantParams(f);
      const replacement = keyOf("replacement");
      const write = await race.parkBehind(
        `UPDATE service_accounts SET ecdh_public_key = '${replacement}', ecdh_public_key_fingerprint = '${fingerprintOf(replacement)}' WHERE id = $1::uuid`,
        [f.saId],
        () => asApp(f.t, INSERT_GRANT, params),
      );
      expectGuardError(write, ARM.SA_FINGERPRINT);
      expect(await grantRow(params[0])).toBeNull();
    });

    it("a grant write parks behind a rekey holding the entry and is then refused (item_key_id); no row", async () => {
      const f = await fixture();
      const params = grantParams(f);
      const next = randomUUID();
      const write = await race.parkBehind(
        `UPDATE team_password_entries SET item_key_id = '${next}'::uuid WHERE id = $1::uuid`,
        [f.entryId],
        () => asApp(f.t, INSERT_GRANT, params),
      );
      expectGuardError(write, ARM.ITEM_KEY_ID);
      expect(await grantRow(params[0])).toBeNull();
    });

    it("control: without contention the same grant write commits", async () => {
      const f = await fixture();
      const params = grantParams(f);
      expectAllowed(await asApp(f.t, INSERT_GRANT, params));
      expect(await grantRow(params[0])).not.toBeNull();
    });
  });

  // ── T12: the migration's repair ──────────────────────────────────

  describe("migration repair of cross-tenant service_accounts.team_id", () => {
    function repairBlock(): string {
      const sqlText = readFileSync(
        redProofOverride("SA_GRANTS_MIGRATION_SQL") ?? join(process.cwd(), "prisma/migrations", MIGRATION_DIR, "migration.sql"),
        "utf8",
      );
      const found = [...sqlText.matchAll(new RegExp(`-- BEGIN BACKFILL ${REPAIR_BLOCK}\\n([\\s\\S]*?)-- END BACKFILL ${REPAIR_BLOCK}\\n`, "g"))];
      if (found.length !== 1) throw new Error(`expected exactly one BACKFILL block "${REPAIR_BLOCK}", found ${found.length}`);
      return found[0][1];
    }

    /** Run `work` as the application role in a transaction that is rolled back. */
    async function rolledBack(work: (client: pg.PoolClient) => Promise<void>): Promise<void> {
      const client = await appPool.connect();
      try {
        await client.query("BEGIN");
        try {
          await work(client);
        } finally {
          await client.query("ROLLBACK");
        }
      } finally {
        client.release();
      }
    }

    it("clears only the team_id that names another tenant's team, and names exactly its id", async () => {
      const a = await tenant();
      const b = await tenant();
      const creator = await ctx.createUser(a);
      const teamA = randomUUID();
      const teamB = randomUUID();
      const crossSa = randomUUID();
      const sameSa = randomUUID();
      const unboundSa = randomUUID();

      await rolledBack(async (client) => {
        await setTestBypass(client, ["teams", "service_accounts"]);
        for (const [id, tenantId] of [[teamA, a], [teamB, b]] as const) {
          await client.query(
            `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
            [id, tenantId, `team-${id.slice(0, 8)}`],
          );
        }
        for (const [id, teamId] of [[crossSa, teamB], [sameSa, teamA], [unboundSa, null]] as const) {
          await client.query(
            `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, now(), now())`,
            [id, a, teamId, `sa-${id.slice(0, 8)}`, creator],
          );
        }

        const sentinels = gucSentinels();
        await setGucs(client, { ...sentinels, tables: "service_accounts,teams" });
        const notices: string[] = [];
        const onNotice = (n: { message?: string }) => {
          if (n.message?.startsWith(`${REPAIR_BLOCK}:`)) notices.push(n.message);
        };
        client.on("notice", onNotice);
        try {
          await client.query(repairBlock());
        } finally {
          client.removeListener("notice", onNotice);
        }

        expect(notices).toHaveLength(1);
        expect(parseNoticeCounts(notices[0])).toEqual({ service_accounts: 1 });
        const ids = /ids=\{([^}]*)\}/.exec(notices[0])?.[1].split(",").filter(Boolean);
        expect(ids).toEqual([crossSa]);
        expect(await readGucs(client)).toEqual({ ...sentinels, tables: "service_accounts,teams" });

        await setTestBypass(client, ["service_accounts"]);
        const { rows } = await client.query<{ id: string; team_id: string | null }>(
          `SELECT id, team_id FROM service_accounts WHERE id = ANY($1::uuid[])`, [[crossSa, sameSa, unboundSa]],
        );
        expect(Object.fromEntries(rows.map((r) => [r.id, r.team_id]))).toEqual({
          [crossSa]: null, [sameSa]: teamA, [unboundSa]: null,
        });
      });
    });
  });
});
