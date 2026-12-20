/**
 * Integration test (real DB): the service-account grant routes and the item_key_id
 * writers they depend on (docs/archive/review/service-account-entry-grants-plan.md
 * C3-C6; the cells batch 1 deferred, deviation D5).
 *
 * - I4 through production code: the rekey route, the history restore route, the
 *   legacy v0 -> v1 upgrade (PUT) invalidate a live grant with ITEM_KEY_CHANGED;
 *   a restore back to the original ItemKey leaves it invalidated (FR5); a
 *   same-value write leaves it live; create and bulk-import mint a grantable
 *   ItemKey and touch no other entry's grant.
 * - C5: the entry-lock race (grant POST parked behind a rekey holding the entry,
 *   then 409 SA_GRANT_STALE_INPUT, no row) with its uncontended control.
 * - C3: the public-key PUT's invalidatedGrantCount against the real trigger (T15).
 * - I1 (team-admin-service-accounts-plan.md): an SA bound to another team of
 *   the tenant cannot be granted an entry, and a grant is neither listed nor
 *   revoked under another team's URL; each with its own-team allow pair.
 * - C6: a failing audit insert makes the SA fetch answer 5xx with no ciphertext,
 *   for the live (SA_ENTRY_GRANT_ACCESS) and refused (SA_ENTRY_GRANT_ACCESS_REFUSED)
 *   arms, each with a successful-fetch control that leaves exactly one row.
 *
 * Production routes run on the app role under FORCE RLS; only auth, step-up,
 * rate limits, the v1 token check and the tenant network policy are mocked.
 * Ciphertext in the entries is opaque hex (the server never opens it); the grant
 * wraps are real (the shared web crypto). Audit rows are read from audit_outbox,
 * so the outbox worker must be stopped.
 *
 * Run: npm run test:integration -- service-account-grant-routes
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { assertRlsApplies, createTestContext, recipientKey, setBypassRlsGucs, type TestContext } from "./helpers";
import { createRaceHelpers } from "./race-helpers";
import { requestWithSession, seedSession } from "./session-request";
import { FAILING_AUDIT_MARKER, withFailingAudit } from "./failing-audit";
import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
  wrapItemKeyForServiceAccount,
} from "@/lib/crypto/crypto-sa-grant";

const mockAuth = vi.fn();
const mockV1Auth = vi.fn();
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
vi.mock("@/lib/auth/session/v1-auth", () => ({ validateV1Auth: (...args: unknown[]) => mockV1Auth(...args) }));
vi.mock("@/lib/auth/policy/access-restriction", () => ({ enforceAccessRestriction: async () => null }));

import { POST as grantPost, GET as entryGrantsGet } from "@/app/api/teams/[teamId]/passwords/[id]/sa-grants/route";
import { DELETE as grantDelete } from "@/app/api/teams/[teamId]/passwords/[id]/sa-grants/[grantId]/route";
import { GET as teamGrantsGet } from "@/app/api/teams/[teamId]/sa-grants/route";
import { POST as rekeyPost } from "@/app/api/teams/[teamId]/passwords/[id]/rekey/route";
import { POST as restorePost } from "@/app/api/teams/[teamId]/passwords/[id]/history/[historyId]/restore/route";
import { PUT as entryPut } from "@/app/api/teams/[teamId]/passwords/[id]/route";
import { POST as createPost } from "@/app/api/teams/[teamId]/passwords/route";
import { POST as bulkImportPost } from "@/app/api/teams/[teamId]/passwords/bulk-import/route";
import { PUT as keyPut } from "@/app/api/tenant/service-accounts/[id]/public-key/route";
import { GET as fetchGrant } from "@/app/api/v1/sa/grants/[entryId]/route";
import { prisma } from "@/lib/prisma";
import { AUDIT_ACTION } from "@/lib/constants/audit/audit";

const hex = (n: number) => randomBytes(n).toString("hex");
const field = () => ({ ciphertext: hex(40), iv: hex(12), authTag: hex(16) });

function jsonRequest(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

type Fx = {
  t: string;
  teamId: string;
  admin: string;
  saId: string;
  fp: string;
  publicJwk: string;
};

describe("service-account grant routes — real-DB integration", () => {
  let ctx: TestContext;
  let race: ReturnType<typeof createRaceHelpers>;
  const cellTenants: string[] = [];

  beforeAll(async () => {
    ctx = await createTestContext();
    await assertRlsApplies(prisma);
    race = createRaceHelpers(ctx.su.pool);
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

  async function seedKey(f: { t: string; teamId: string }, userId: string, version: number) {
    const { fingerprint } = await recipientKey(ctx.su, userId);
    await sql(
      `INSERT INTO team_member_keys (id, team_id, tenant_id, user_id, encrypted_team_key, team_key_iv,
         team_key_auth_tag, ephemeral_public_key, hkdf_salt, key_version, wrap_version, recipient_key_fingerprint, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, 1, $11, now(), now())`,
      randomUUID(), f.teamId, f.t, userId, hex(32), hex(12), hex(16), hex(32), hex(32), version, fingerprint,
    );
  }

  /**
   * A tenant, a team at team key version 2 (OWNER admin holding keys 1 and 2) and an
   * active SA bound to it, registered with a real P-256 key.
   */
  async function fixture(): Promise<Fx> {
    const t = await ctx.createTenant();
    cellTenants.push(t);
    const admin = await ctx.createUser(t);
    const teamId = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 2, now(), now())`,
      teamId, t, `team-${teamId.slice(0, 8)}`,
    );
    await sql(
      `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, scim_managed, scim_approval_pending, key_distributed, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'OWNER'::"TeamRole", false, false, true, now() - interval '2 hours', now())`,
      randomUUID(), teamId, admin, t,
    );
    await seedKey({ t, teamId }, admin, 1);
    await seedKey({ t, teamId }, admin, 2);

    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const publicJwk = await canonicalEcPublicJwk(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }));
    const fp = await saPublicKeyFingerprint(publicJwk);
    const saId = await serviceAccount(t, admin, teamId, publicJwk, fp);
    return { t, teamId, admin, saId, fp, publicJwk };
  }

  async function serviceAccount(t: string, creator: string, teamId: string, key: string | null, fp: string | null): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, is_active,
         ecdh_public_key, ecdh_public_key_fingerprint, ecdh_public_key_registered_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, true, $6::text, $7::text, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END, now(), now())`,
      id, t, teamId, `sa-${id.slice(0, 8)}`, creator, key, fp,
    );
    return id;
  }

  /** An ItemKey v1 entry created under team key 1 (rekey pending at team key 2), or a v0 entry when `itemKeyId` is null. */
  async function entry(f: Fx, itemKeyId: string | null = randomUUID()): Promise<string> {
    const id = randomUUID();
    const v1 = itemKeyId !== null;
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
      id, f.teamId, f.t, f.admin, hex(32), hex(12), hex(16), hex(12),
      v1 ? 1 : 0, v1 ? hex(48) : null, v1 ? hex(12) : null, v1 ? hex(16) : null, itemKeyId,
    );
    return id;
  }

  async function historyRow(f: Fx, entryId: string, o: { itemKeyId: string | null; v1: boolean }): Promise<{ id: string; blobIv: string }> {
    const id = randomUUID();
    const blobIv = hex(12);
    await sql(
      `INSERT INTO team_password_entry_histories (id, entry_id, tenant_id, encrypted_blob, blob_iv, blob_auth_tag,
         aad_version, team_key_version, item_key_version, encrypted_item_key, item_key_iv, item_key_auth_tag, item_key_id,
         changed_by_id, changed_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 1, 1, $7, $8, $9, $10, $11::uuid, $12::uuid, now() - interval '1 hour')`,
      id, entryId, f.t, hex(32), blobIv, hex(16),
      o.v1 ? 1 : 0, o.v1 ? hex(48) : null, o.v1 ? hex(12) : null, o.v1 ? hex(16) : null, o.itemKeyId, f.admin,
    );
    return { id, blobIv };
  }

  async function entryRow(entryId: string) {
    const [row] = await sql<{ item_key_id: string | null; item_key_version: number; blob_iv: string; overview_iv: string; item_key_iv: string | null; item_key_version_high_water: number }>(
      `SELECT item_key_id, item_key_version, blob_iv, overview_iv, item_key_iv, item_key_version_high_water FROM team_password_entries WHERE id = $1::uuid`,
      entryId,
    );
    return row;
  }

  async function grantRows(entryId: string) {
    return sql<{ id: string; item_key_id: string; invalidated_at: Date | null; invalidated_reason: string | null }>(
      `SELECT id, item_key_id, invalidated_at, invalidated_reason FROM service_account_entry_grants WHERE entry_id = $1::uuid ORDER BY created_at`,
      entryId,
    );
  }

  async function auditCount(t: string, action: string): Promise<number> {
    const [{ n }] = await sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' = $2`,
      t, action,
    );
    return n;
  }

  // ── Entry points ──────────────────────────────────────────────

  const as = (userId: string) => mockAuth.mockResolvedValue({ user: { id: userId } });

  /** POST /sa-grants with a real wrap of a random ItemKey for `itemKeyId`. */
  async function grant(f: Fx, entryId: string, itemKeyId: string, o: { fp?: string; publicJwk?: string; saId?: string } = {}) {
    as(f.admin);
    const saId = o.saId ?? f.saId;
    const wrap = await wrapItemKeyForServiceAccount(randomBytes(32), o.publicJwk ?? f.publicJwk, {
      teamId: f.teamId, entryId, serviceAccountId: saId, itemKeyId, wrapVersion: 1,
    });
    return grantPost(
      jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${entryId}/sa-grants`, "POST", {
        serviceAccountId: saId,
        itemKeyId,
        recipientKeyFingerprint: o.fp ?? f.fp,
        ...wrap,
      }),
      { params: Promise.resolve({ teamId: f.teamId, id: entryId }) },
    );
  }

  async function liveGrant(f: Fx, entryId: string): Promise<string> {
    const row = await entryRow(entryId);
    const res = await grant(f, entryId, row.item_key_id!);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function listStatus(f: Fx, entryId: string): Promise<{ status: string; reason: string | null }> {
    as(f.admin);
    const res = await entryGrantsGet(
      jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${entryId}/sa-grants`, "GET"),
      { params: Promise.resolve({ teamId: f.teamId, id: entryId }) },
    );
    expect(res.status).toBe(200);
    const [g] = ((await res.json()) as { grants: { status: string; reason: string | null }[] }).grants;
    return { status: g.status, reason: g.reason };
  }

  function rekey(f: Fx, entryId: string, row: Awaited<ReturnType<typeof entryRow>>, retain: string[] = []) {
    as(f.admin);
    return rekeyPost(
      jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${entryId}/rekey`, "POST", {
        teamKeyVersion: 2,
        snapshot: { blobIv: row.blob_iv, overviewIv: row.overview_iv, itemKeyIv: row.item_key_iv, itemKeyVersion: row.item_key_version },
        newItemKeyVersion: Math.max(row.item_key_version_high_water, row.item_key_version) + 1,
        encryptedItemKey: field(),
        encryptedBlob: field(),
        encryptedOverview: field(),
        aadVersion: 1,
        history: [],
        retainHistoryIds: retain,
        attachmentCekRewraps: [],
      }),
      { params: Promise.resolve({ teamId: f.teamId, id: entryId }) },
    );
  }

  function restore(f: Fx, entryId: string, h: { id: string; blobIv: string }) {
    as(f.admin);
    return restorePost(
      jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${entryId}/history/${h.id}/restore`, "POST", {
        encryptedBlob: field(),
        encryptedOverview: field(),
        snapshotBlobIv: h.blobIv,
      }),
      { params: Promise.resolve({ teamId: f.teamId, id: entryId, historyId: h.id }) },
    );
  }

  function fetchAs(f: Fx, entryId: string) {
    mockV1Auth.mockResolvedValue({
      ok: true,
      data: { userId: null, tenantId: f.t, rateLimitKey: f.saId, actorType: "service_account", serviceAccountId: f.saId, tokenId: randomUUID() },
    });
    return fetchGrant(jsonRequest(`http://localhost/api/v1/sa/grants/${entryId}`, "GET"), {
      params: Promise.resolve({ entryId }),
    });
  }

  /** What the rekey / restore writers do to the ItemKey column, as the SQL they issue. */
  async function invalidateByRekeySql(entryId: string) {
    await sql(`UPDATE team_password_entries SET item_key_id = $2::uuid WHERE id = $1::uuid`, entryId, randomUUID());
  }

  // ── C5 / C4 / C6 baseline ───────────────────────────────────────

  describe("create, list and fetch", () => {
    it("a grant POST creates a live grant that the list reports and the SA can fetch, with one ACCESS row in the same transaction", async () => {
      const f = await fixture();
      const e = await entry(f);
      await liveGrant(f, e);
      expect(await listStatus(f, e)).toEqual({ status: "live", reason: null });
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_CREATE)).toBe(1);

      const res = await fetchAs(f, e);
      const body = (await res.json()) as { entry: { encryptedBlob: string }; grant: { encryptedItemKey: string } };
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(body.entry.encryptedBlob).toBeTruthy();
      expect(body.grant.encryptedItemKey).toBeTruthy();
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS)).toBe(1);
    });

    it("a revoke deletes the grant and audits it; the team list no longer shows it", async () => {
      const f = await fixture();
      const e = await entry(f);
      const id = await liveGrant(f, e);
      as(f.admin);
      const res = await grantDelete(
        jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${e}/sa-grants/${id}`, "DELETE"),
        { params: Promise.resolve({ teamId: f.teamId, id: e, grantId: id }) },
      );
      expect(res.status).toBe(204);
      expect(await grantRows(e)).toEqual([]);
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_REVOKE)).toBe(1);
      const list = await teamGrantsGet(jsonRequest(`http://localhost/api/teams/${f.teamId}/sa-grants`, "GET"), {
        params: Promise.resolve({ teamId: f.teamId }),
      });
      expect(((await list.json()) as { grants: unknown[] }).grants).toEqual([]);
    });
  });

  describe("I1: the grant routes stay within the addressed team", () => {
    /** A second team of the same tenant, the admin its OWNER holding key 2, with an SA bound to it. */
    async function otherTeam(f: Fx): Promise<{ teamId: string; saId: string }> {
      const teamId = randomUUID();
      await sql(
        `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3, $3, 2, now(), now())`,
        teamId, f.t, `team-${teamId.slice(0, 8)}`,
      );
      await sql(
        `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, scim_managed, scim_approval_pending, key_distributed, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'OWNER'::"TeamRole", false, false, true, now() - interval '2 hours', now())`,
        randomUUID(), teamId, f.admin, f.t,
      );
      await seedKey({ t: f.t, teamId }, f.admin, 2);
      return { teamId, saId: await serviceAccount(f.t, f.admin, teamId, f.publicJwk, f.fp) };
    }

    it("a grant POST naming another team's SA is refused with no row; the own team's SA is granted", async () => {
      const f = await fixture();
      const other = await otherTeam(f);
      const e = await entry(f);
      const row = await entryRow(e);

      const res = await grant(f, e, row.item_key_id!, { saId: other.saId });
      expect(res.status).toBe(404);
      expect(await grantRows(e)).toEqual([]);

      expect((await grant(f, e, row.item_key_id!)).status).toBe(201);
    });

    it("another team's URL neither lists nor revokes a grant; the own team's URL does both", async () => {
      const f = await fixture();
      const other = await otherTeam(f);
      const e = await entry(f);
      const id = await liveGrant(f, e);
      as(f.admin);

      const listOf = async (teamId: string) =>
        ((await (await teamGrantsGet(jsonRequest(`http://localhost/api/teams/${teamId}/sa-grants`, "GET"), {
          params: Promise.resolve({ teamId }),
        })).json()) as { grants: { id: string }[] }).grants.map((g) => g.id);
      expect(await listOf(other.teamId)).toEqual([]);
      expect(await listOf(f.teamId)).toEqual([id]);

      const revoke = (teamId: string) =>
        grantDelete(jsonRequest(`http://localhost/api/teams/${teamId}/passwords/${e}/sa-grants/${id}`, "DELETE"), {
          params: Promise.resolve({ teamId, id: e, grantId: id }),
        });
      expect((await revoke(other.teamId)).status).toBe(404);
      expect(await grantRows(e)).toHaveLength(1);
      expect((await revoke(f.teamId)).status).toBe(204);
      expect(await grantRows(e)).toEqual([]);
    });
  });

  describe("C6 audit failure: nothing is served when the access cannot be audited", () => {
    const suSql = (text: string, ...params: unknown[]) => sql(text, ...params);

    it("SA_ENTRY_GRANT_ACCESS: 5xx, no ciphertext, no outbox row; control: the unfailed fetch leaves exactly one row", async () => {
      const f = await fixture();
      const e = await entry(f);
      await liveGrant(f, e);

      const failed = await withFailingAudit(suSql, f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS, async () => {
        const res = await fetchAs(f, e);
        return { status: res.status, text: await res.text() };
      });
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(failed.text).not.toContain("encryptedBlob");
      expect(failed.text).not.toContain("encryptedItemKey");
      expect(failed.text).not.toContain(FAILING_AUDIT_MARKER);
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS)).toBe(0);

      const ok = await fetchAs(f, e);
      expect(ok.status).toBe(200);
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS)).toBe(1);
    });

    it("SA_ENTRY_GRANT_ACCESS_REFUSED: 5xx with no status detail and no ciphertext, no outbox row; control: the unfailed fetch is a 409 with exactly one row", async () => {
      const f = await fixture();
      const e = await entry(f);
      await liveGrant(f, e);
      await invalidateByRekeySql(e);

      const failed = await withFailingAudit(suSql, f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS_REFUSED, async () => {
        const res = await fetchAs(f, e);
        return { status: res.status, text: await res.text() };
      });
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(failed.text).not.toContain("encryptedBlob");
      expect(failed.text).not.toContain("encryptedItemKey");
      expect(failed.text).not.toContain("item_key_changed");
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS_REFUSED)).toBe(0);

      const refused = await fetchAs(f, e);
      expect(refused.status).toBe(409);
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS_REFUSED)).toBe(1);
      expect(await auditCount(f.t, AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS)).toBe(0);
    });
  });

  // ── I4 through the production item_key_id writers ───────────────

  describe("item_key_id writers (production routes and services)", () => {
    it("rekey route: the live grant is invalidated ITEM_KEY_CHANGED, the list and the fetch agree, and a refresh against the new ItemKey revives it", async () => {
      const f = await fixture();
      const e = await entry(f);
      const before = await entryRow(e);
      await liveGrant(f, e);

      const res = await rekey(f, e, before);
      expect(res.status).toBe(200);

      const [g] = await grantRows(e);
      expect(g.invalidated_at).not.toBeNull();
      expect(g.invalidated_reason).toBe("ITEM_KEY_CHANGED");
      expect(await listStatus(f, e)).toEqual({ status: "invalidated", reason: "item_key_changed" });
      expect((await fetchAs(f, e)).status).toBe(409);

      const after = await entryRow(e);
      expect(after.item_key_id).not.toBe(before.item_key_id);
      const refresh = await grant(f, e, after.item_key_id!);
      expect(refresh.status).toBe(200);
      expect(await listStatus(f, e)).toEqual({ status: "live", reason: null });
    });

    it("history restore to another ItemKey invalidates the grant", async () => {
      const f = await fixture();
      const e = await entry(f);
      await liveGrant(f, e);
      const other = await historyRow(f, e, { itemKeyId: randomUUID(), v1: true });

      expect((await restore(f, e, other)).status).toBe(200);

      const [g] = await grantRows(e);
      expect(g.invalidated_reason).toBe("ITEM_KEY_CHANGED");
      expect(await listStatus(f, e)).toEqual({ status: "invalidated", reason: "item_key_changed" });
    });

    it("FR5: a rekey followed by a restore of the row that kept the original ItemKey does not revive the grant", async () => {
      const f = await fixture();
      const e = await entry(f);
      const original = (await entryRow(e)).item_key_id!;
      await liveGrant(f, e);
      const kept = await historyRow(f, e, { itemKeyId: original, v1: true });

      expect((await rekey(f, e, await entryRow(e), [kept.id])).status).toBe(200);
      expect((await grantRows(e))[0].invalidated_reason).toBe("ITEM_KEY_CHANGED");

      expect((await restore(f, e, kept)).status).toBe(200);
      expect((await entryRow(e)).item_key_id).toBe(original);

      const [g] = await grantRows(e);
      expect(g.item_key_id).toBe(original);
      expect(g.invalidated_at).not.toBeNull();
      expect(await listStatus(f, e)).toEqual({ status: "invalidated", reason: "item_key_changed" });
      expect((await fetchAs(f, e)).status).toBe(409);
    });

    it("legacy upgrade: a grant invalidated when the entry went back to v0 stays invalidated across the v0 -> v1 upgrade, until refreshed", async () => {
      const f = await fixture();
      const e = await entry(f);
      await liveGrant(f, e);
      const v0 = await historyRow(f, e, { itemKeyId: null, v1: false });
      expect((await restore(f, e, v0)).status).toBe(200);
      expect((await entryRow(e)).item_key_version).toBe(0);
      expect((await grantRows(e))[0].invalidated_reason).toBe("ITEM_KEY_CHANGED");

      const cur = await entryRow(e);
      as(f.admin);
      const up = await entryPut(
        jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${e}`, "PUT", {
          encryptedBlob: field(),
          encryptedOverview: field(),
          aadVersion: 1,
          teamKeyVersion: 2,
          itemKeyVersion: Math.max(cur.item_key_version_high_water, cur.item_key_version) + 1,
          encryptedItemKey: field(),
          snapshotBlobIv: cur.blob_iv,
        }),
        { params: Promise.resolve({ teamId: f.teamId, id: e }) },
      );
      expect(up.status).toBe(200);
      const upgraded = await entryRow(e);
      expect(upgraded.item_key_id).not.toBeNull();

      expect((await grantRows(e))[0].invalidated_reason).toBe("ITEM_KEY_CHANGED");
      expect(await listStatus(f, e)).toEqual({ status: "invalidated", reason: "item_key_changed" });
      expect((await grant(f, e, upgraded.item_key_id!)).status).toBe(200);
      expect(await listStatus(f, e)).toEqual({ status: "live", reason: null });
    });

    it("a metadata-only edit (same ItemKey) leaves the grant live", async () => {
      const f = await fixture();
      const e = await entry(f);
      await liveGrant(f, e);
      as(f.admin);
      const res = await entryPut(
        jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${e}`, "PUT", { isArchived: true }),
        { params: Promise.resolve({ teamId: f.teamId, id: e }) },
      );
      expect(res.status).toBe(200);
      expect(await listStatus(f, e)).toEqual({ status: "live", reason: null });
    });

    it("create and bulk-import mint a grantable ItemKey and leave another entry's grant live", async () => {
      const f = await fixture();
      const existing = await entry(f);
      await liveGrant(f, existing);
      as(f.admin);

      const createdId = randomUUID();
      const created = await createPost(
        jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords`, "POST", {
          id: createdId, encryptedBlob: field(), encryptedOverview: field(), aadVersion: 1, teamKeyVersion: 2,
          itemKeyVersion: 1, encryptedItemKey: field(),
        }),
        { params: Promise.resolve({ teamId: f.teamId }) },
      );
      expect(created.status).toBe(201);

      const bulkId = randomUUID();
      const bulk = await bulkImportPost(
        jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/bulk-import`, "POST", {
          entries: [{ id: bulkId, encryptedBlob: field(), encryptedOverview: field(), aadVersion: 1, teamKeyVersion: 2, itemKeyVersion: 1, encryptedItemKey: field() }],
        }),
        { params: Promise.resolve({ teamId: f.teamId }) },
      );
      expect(bulk.status).toBe(201);

      for (const id of [createdId, bulkId]) {
        const row = await entryRow(id);
        expect(row.item_key_id).not.toBeNull();
        expect((await grant(f, id, row.item_key_id!)).status).toBe(201);
      }
      expect(await listStatus(f, existing)).toEqual({ status: "live", reason: null });
    });
  });

  // ── C5: the entry-lock race ────────────────────────────────────

  describe("C5 entry lock", () => {
    it("a grant POST parks behind a rekey holding the entry, then answers 409 SA_GRANT_STALE_INPUT and leaves no row", async () => {
      const f = await fixture();
      const e = await entry(f);
      const stale = (await entryRow(e)).item_key_id!;

      const res = await race.parkBehind(
        `UPDATE team_password_entries SET item_key_id = '${randomUUID()}'::uuid WHERE id = $1::uuid`,
        [e],
        () => grant(f, e, stale),
      );

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("SA_GRANT_STALE_INPUT");
      expect(await grantRows(e)).toEqual([]);
    });

    it("a revoke parks behind a writer holding the entry, then deletes the grant", async () => {
      const f = await fixture();
      const e = await entry(f);
      const id = await liveGrant(f, e);
      as(f.admin);

      // Without the revoke's entry lock it never waits, and a refresh holding
      // the entry would find its grant deleted mid-write.
      const res = await race.parkBehind(
        `SELECT 1 FROM team_password_entries WHERE id = $1::uuid FOR UPDATE`,
        [e],
        () =>
          grantDelete(
            jsonRequest(`http://localhost/api/teams/${f.teamId}/passwords/${e}/sa-grants/${id}`, "DELETE"),
            { params: Promise.resolve({ teamId: f.teamId, id: e, grantId: id }) },
          ),
      );

      expect(res.status).toBe(204);
      expect(await grantRows(e)).toEqual([]);
    });

    it("control: without contention the same POST returns 201", async () => {
      const f = await fixture();
      const e = await entry(f);
      const res = await grant(f, e, (await entryRow(e)).item_key_id!);
      expect(res.status).toBe(201);
      expect(await grantRows(e)).toHaveLength(1);
    });
  });

  // ── C5: the SA-lock race ───────────────────────────────────────

  describe("C5 SA lock", () => {
    it("a grant POST parks behind an uncommitted SA key change, then answers 409 SA_GRANT_STALE_INPUT and leaves no grant naming the old key", async () => {
      const f = await fixture();
      const e = await entry(f);
      const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
      const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const nextJwk = await canonicalEcPublicJwk(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }));
      const nextFp = await saPublicKeyFingerprint(nextJwk);

      // Without the route's FOR SHARE the POST never waits: it reads the old
      // fingerprint, inserts, and commits a live grant the key change's trigger
      // (fired before the grant existed) never saw.
      const res = await race.parkBehind(
        `UPDATE service_accounts SET ecdh_public_key = $2, ecdh_public_key_fingerprint = $3 WHERE id = $1::uuid`,
        [f.saId, nextJwk, nextFp],
        async () => grant(f, e, (await entryRow(e)).item_key_id!),
      );

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe("SA_GRANT_STALE_INPUT");
      expect(await grantRows(e)).toEqual([]);
    });
  });

  // ── C3: invalidatedGrantCount against the real trigger (T15) ───

  describe("public-key PUT", () => {
    async function newKey(): Promise<{ publicJwk: string; fp: string }> {
      const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
      const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const publicJwk = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
      return { publicJwk, fp: await saPublicKeyFingerprint(await canonicalEcPublicJwk(publicJwk)) };
    }
    // The PUT takes the foothold write gate, which re-reads the request's own
    // session row: the cell sends a seeded session's cookie.
    const put = async (f: Fx, publicKeyJwk: string) => {
      as(f.admin);
      const cookie = await seedSession(ctx, f.admin, f.t);
      const url = `http://localhost/api/tenant/service-accounts/${f.saId}/public-key`;
      return keyPut(requestWithSession(cookie, url, { method: "PUT", body: { publicKeyJwk } }), {
        params: Promise.resolve({ id: f.saId }),
      });
    };

    it("does not count a grant a concurrent rekey invalidates as moved by the key change", async () => {
      const f = await fixture();
      const rekeyed = await entry(f);
      const untouched = await entry(f);
      await liveGrant(f, rekeyed);
      await liveGrant(f, untouched);
      const next = await newKey();

      // The rekey's trigger has invalidated (and holds) the first grant when the
      // PUT starts; it commits while the PUT waits on that grant.
      const res = await race.parkBehind(
        `UPDATE team_password_entries SET item_key_id = '${randomUUID()}'::uuid WHERE id = $1::uuid`,
        [rekeyed],
        () => put(f, next.publicJwk),
      );
      expect(res.status).toBe(200);

      const [row] = await sql<{ payload: { metadata: { invalidatedGrantCount: number } } }>(
        `SELECT payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' = 'SERVICE_ACCOUNT_KEY_REGISTER'`,
        f.t,
      );
      expect(row.payload.metadata.invalidatedGrantCount).toBe(1);
    });

    it("counts the live grants the registration invalidated, not the already invalidated ones; a same-key PUT writes no audit row", async () => {
      const f = await fixture();
      const live = [await entry(f), await entry(f), await entry(f)];
      const stale = [await entry(f), await entry(f)];
      for (const e of [...live, ...stale]) await liveGrant(f, e);
      for (const e of stale) await invalidateByRekeySql(e);

      const next = await newKey();
      const res = await put(f, next.publicJwk);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { fingerprint: string }).fingerprint).toBe(next.fp);

      const [row] = await sql<{ payload: { metadata: { fingerprint: string; invalidatedGrantCount: number } } }>(
        `SELECT payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' = 'SERVICE_ACCOUNT_KEY_REGISTER'`,
        f.t,
      );
      expect(row.payload.metadata).toEqual({ fingerprint: next.fp, invalidatedGrantCount: live.length });
      for (const e of [...live, ...stale]) expect((await grantRows(e))[0].invalidated_reason).toBe("SA_KEY_CHANGED");

      const again = await put(f, next.publicJwk);
      expect(again.status).toBe(200);
      expect(await auditCount(f.t, AUDIT_ACTION.SERVICE_ACCOUNT_KEY_REGISTER)).toBe(1);
    });
  });
});
