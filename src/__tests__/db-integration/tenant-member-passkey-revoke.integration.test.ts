/**
 * Integration test (real DB): a tenant admin lists and revokes a member's
 * passkey (#974) — `GET /api/tenant/members/[userId]/passkeys` and
 * `DELETE .../passkeys/[credentialId]` — and contains a member (#1016): revoke-
 * all with no passkeys, and the optional body that unlinks accounts and revokes
 * the footholds the member created. The routes, the tenant RLS reads, the
 * session/token invalidation and the audit outbox are real; only `auth()`, the
 * step-up check, mail and the rate limiters are mocked.
 *
 * Run (the outbox worker must not share this database — see CLAUDE.md):
 *   docker compose stop audit-outbox-worker retention-gc-worker
 *   npm run test:integration -- tenant-member-passkey-revoke
 *   docker compose start audit-outbox-worker retention-gc-worker
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { appConnectionString, createTestContext, setBypassRlsGucs, type TestContext } from "./helpers";
import { createPool } from "@/lib/db/pool-factory";

const { mockAuth, mockSendEmail, stepUp } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockSendEmail: vi.fn(),
  // When set, the step-up check refuses with this status.
  stepUp: { refuseWith: null as number | null },
}));
vi.mock("@/auth", () => ({ auth: (...args: unknown[]) => mockAuth(...args) }));
// No real mail from a test run; the send is asserted instead.
vi.mock("@/lib/email", () => ({ sendEmail: (...args: unknown[]) => mockSendEmail(...args) }));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({
    check: async () => ({ allowed: true, retryAfterMs: 0 }),
    clear: () => {},
  }),
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", async () => {
  const { NextResponse } = await import("next/server");
  return {
    requireRecentCurrentAuthMethod: async () =>
      stepUp.refuseWith === null
        ? null
        : NextResponse.json({ error: "SESSION_STEP_UP_REQUIRED" }, { status: stepUp.refuseWith }),
  };
});

import { GET as listPasskeys } from "@/app/api/tenant/members/[userId]/passkeys/route";
import { DELETE as revokePasskey } from "@/app/api/tenant/members/[userId]/passkeys/[credentialId]/route";
import { DELETE as revokeAllPasskeys } from "@/app/api/tenant/members/[userId]/passkeys/route";
import { POST as approveAccessRequest } from "@/app/api/tenant/access-requests/[id]/approve/route";
import { POST as requestEmergencyAccess } from "@/app/api/emergency-access/[id]/request/route";
import { GET as readEmergencyVault } from "@/app/api/emergency-access/[id]/vault/route";
import { hashSessionToken } from "@/lib/auth/session/session-cache";
import { encryptServerData, getCurrentMasterKeyVersion, getMasterKeyByVersion, hashToken } from "@/lib/crypto/crypto-server";
import { validateServiceAccountToken } from "@/lib/auth/tokens/service-account-token";
import { validateMcpToken } from "@/lib/mcp/oauth-server";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { pgErrorCode } from "@/lib/prisma/prisma-error";
import { MEMBER_CONTAINMENT_MAX_IDS } from "@/lib/validations/member-containment";
import { requestWithSession, seedSession } from "./session-request";
import { prisma } from "@/lib/prisma";
import { withTenantRls } from "@/lib/tenant-rls";
import { departFromTenant } from "@/lib/team/team-departure";
import { ACTOR_TYPE } from "@/lib/constants/audit/audit";

describe("tenant admin revokes a member's passkey — real-DB integration", () => {
  let ctx: TestContext;
  let tenantId: string;
  let otherTenantId: string;

  beforeAll(async () => {
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    tenantId = await ctx.createTenant();
    otherTenantId = await ctx.createTenant();
    stepUp.refuseWith = null;
    vi.clearAllMocks();
  });

  afterEach(async () => {
    // Rows one tenant's user created under the other tenant hold RESTRICT FKs
    // to that user (service_accounts, mcp_clients, break-glass requester), so
    // they go before either tenant's users.
    for (const table of [
      "mcp_refresh_tokens", "mcp_access_tokens", "mcp_clients", "service_account_tokens", "service_accounts",
      "personal_log_access_grants", "scim_tokens", "emergency_access_key_pairs", "emergency_access_grants", "accounts",
      "password_shares", "team_password_entries", "teams",
    ]) {
      await sql(`DELETE FROM ${table} WHERE tenant_id = ANY($1::uuid[])`, [tenantId, otherTenantId]);
    }
    await ctx.deleteTestData(tenantId);
    await ctx.deleteTestData(otherTenantId);
  });

  async function sql<T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> {
    return ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<T[]>(text, ...params);
    });
  }

  /** A tenant member (createUser makes OWNERs). */
  async function memberWithRole(role: "OWNER" | "ADMIN" | "MEMBER", tenant = tenantId): Promise<string> {
    const id = await ctx.createUser(tenant);
    if (role !== "OWNER") await sql(`UPDATE tenant_members SET role = $2::"TenantRole" WHERE user_id = $1::uuid`, id, role);
    return id;
  }

  async function passkey(userId: string, tenant = tenantId): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO webauthn_credentials (id, user_id, tenant_id, credential_id, public_key, device_type, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'pk', 'singleDevice', now())`,
      id, userId, tenant, `cred-${randomUUID()}`,
    );
    return id;
  }

  /** A session signed in with the passkey, and an extension token minted from it. */
  async function signedInWith(userId: string, credentialId: string | null, tenant = tenantId): Promise<{ sessionId: string; tokenId: string }> {
    const sessionId = randomUUID();
    await sql(
      `INSERT INTO sessions (id, session_token, user_id, tenant_id, expires, created_at, last_active_at, provider, auth_credential_id)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, now() + interval '1 day', now(), now(), 'webauthn', $5::uuid)`,
      sessionId, hashSessionToken(randomUUID()), userId, tenant, credentialId,
    );
    const tokenId = randomUUID();
    await sql(
      `INSERT INTO extension_tokens (id, user_id, tenant_id, token_hash, scope, expires_at, created_at, family_id, family_created_at, cnf_jkt)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'passwords:read', now() + interval '1 day', now(), $5::uuid, now(), $6)`,
      tokenId, userId, tenant, randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""), randomUUID(), "j".repeat(43),
    );
    return { sessionId, tokenId };
  }

  async function revokeAs(actor: string, userId: string, credentialId: string) {
    mockAuth.mockResolvedValue({ user: { id: actor } });
    const res = await revokePasskey(
      new NextRequest(`http://localhost/api/tenant/members/${userId}/passkeys/${credentialId}`, { method: "DELETE" }),
      { params: Promise.resolve({ userId, credentialId }) },
    );
    return res.status;
  }

  async function listAs(actor: string, userId: string) {
    mockAuth.mockResolvedValue({ user: { id: actor } });
    const res = await listPasskeys(new NextRequest(`http://localhost/api/tenant/members/${userId}/passkeys`), {
      params: Promise.resolve({ userId }),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as { passkeys?: { id: string }[] } | null };
  }

  async function exists(table: "webauthn_credentials" | "sessions" | "tenant_webhooks", id: string): Promise<boolean> {
    const [row] = await sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1::uuid`, id);
    return row.n === 1;
  }

  async function tokenRevokedAt(id: string): Promise<boolean> {
    const [row] = await sql<{ revoked: boolean }>(`SELECT revoked_at IS NOT NULL AS revoked FROM service_account_tokens WHERE id = $1::uuid`, id);
    return row.revoked;
  }

  async function tokenRevoked(id: string): Promise<boolean> {
    const [row] = await sql<{ revoked: boolean }>(`SELECT revoked_at IS NOT NULL AS revoked FROM extension_tokens WHERE id = $1::uuid`, id);
    return row.revoked;
  }

  it.each([
    ["an OWNER revokes a MEMBER's", "OWNER", "MEMBER"],
    ["an OWNER revokes an ADMIN's", "OWNER", "ADMIN"],
    ["an ADMIN revokes a MEMBER's", "ADMIN", "MEMBER"],
    ["an OWNER revokes another OWNER's", "OWNER", "OWNER"],
  ] as const)("%s only passkey: it is deleted, the member is signed out of every tenant, and it is audited", async (_label, actorRole, targetRole) => {
    const actor = await memberWithRole(actorRole);
    const target = await memberWithRole(targetRole);
    const credential = await passkey(target);
    const signedIn = await signedInWith(target, credential);
    // Elsewhere: the passkey is user-global, so the member's session and token
    // under another tenant end too.
    await sql(`INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'MEMBER', now(), now(), now())`, randomUUID(), otherTenantId, target);
    const elsewhere = await signedInWith(target, null, otherTenantId);

    const listed = await listAs(actor, target);
    expect(listed.status).toBe(200);
    expect(listed.body?.passkeys?.map((p) => p.id)).toEqual([credential]);

    expect(await revokeAs(actor, target, credential)).toBe(200);

    expect(await exists("webauthn_credentials", credential)).toBe(false);
    expect(await exists("sessions", signedIn.sessionId)).toBe(false);
    expect(await tokenRevoked(signedIn.tokenId)).toBe(true);
    expect(await exists("sessions", elsewhere.sessionId)).toBe(false);
    expect(await tokenRevoked(elsewhere.tokenId)).toBe(true);

    const [audit] = await sql<{ payload: string }>(
      `SELECT payload::text AS payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload::text LIKE '%TENANT_MEMBER_PASSKEY_REVOKE%'`,
      tenantId,
    );
    const [{ credential_id: publicId }] = await sql<{ credential_id: string }>(
      `SELECT payload->'metadata'->>'credentialId' AS credential_id FROM audit_outbox WHERE tenant_id = $1::uuid AND payload::text LIKE '%TENANT_MEMBER_PASSKEY_REVOKE%'`,
      tenantId,
    );
    expect(publicId).toMatch(/^cred-/);
    expect(JSON.parse(audit.payload)).toMatchObject({
      action: "TENANT_MEMBER_PASSKEY_REVOKE",
      userId: actor,
      targetId: credential,
      metadata: { targetUserId: target, registeredInTenant: true, sessions: 2, extensionTokens: 2 },
    });
    // The member is told (the notification is written after the response, so
    // poll for it).
    await vi.waitFor(async () => {
      const notices = await sql<{ type: string }>(
        `SELECT type::text FROM notifications WHERE user_id = $1::uuid AND tenant_id = $2::uuid`,
        target, tenantId,
      );
      expect(notices).toEqual([{ type: "SECURITY_ALERT" }]);
    }, { timeout: 5000 });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it("revoking all of a member's passkeys deletes every one, in every tenant, signs them out everywhere, and is audited once", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("MEMBER");
    const here = await passkey(target);
    // One registered under a previous tenant: user-global, so it goes too.
    await sql(`INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'MEMBER', now(), now(), now())`, randomUUID(), otherTenantId, target);
    const there = await passkey(target, otherTenantId);
    const signedIn = await signedInWith(target, here);
    const elsewhere = await signedInWith(target, there, otherTenantId);
    // Another member's passkey is not touched.
    const bystander = await passkey(await memberWithRole("MEMBER"));

    mockAuth.mockResolvedValue({ user: { id: owner } });
    const res = await revokeAllPasskeys(
      new NextRequest(`http://localhost/api/tenant/members/${target}/passkeys`, {
        method: "DELETE",
        // The admin's request metadata, which the other tenant's row must not carry.
        headers: { "user-agent": "admin-agent/1.0" },
      }),
      { params: Promise.resolve({ userId: target }) },
    );
    expect(res.status).toBe(200);

    expect(await exists("webauthn_credentials", here)).toBe(false);
    expect(await exists("webauthn_credentials", there)).toBe(false);
    expect(await exists("webauthn_credentials", bystander)).toBe(true);
    expect(await exists("sessions", signedIn.sessionId)).toBe(false);
    expect(await exists("sessions", elsewhere.sessionId)).toBe(false);
    expect(await tokenRevoked(signedIn.tokenId)).toBe(true);
    expect(await tokenRevoked(elsewhere.tokenId)).toBe(true);

    const audits = await sql<{ payload: string }>(
      `SELECT payload::text AS payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload::text LIKE '%TENANT_MEMBER_PASSKEY_REVOKE%'`,
      tenantId,
    );
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0].payload)).toMatchObject({ userId: owner, userAgent: "admin-agent/1.0" });
    expect(JSON.parse(audits[0].payload)).toMatchObject({
      action: "TENANT_MEMBER_PASSKEY_REVOKE_ALL",
      userId: owner,
      targetId: target,
      metadata: { targetUserId: target, passkeys: 2, sessions: 2, extensionTokens: 2 },
    });
    expect(JSON.parse(audits[0].payload).metadata.credentialIds).toHaveLength(2);
    // The tenant the other passkey was registered under sees it in its own log.
    const elsewhereAudits = await sql<{ payload: string }>(
      `SELECT payload::text AS payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload::text LIKE '%TENANT_MEMBER_PASSKEY_REVOKE_ALL%'`,
      otherTenantId,
    );
    expect(elsewhereAudits).toHaveLength(1);
    // (Selected by the row's tenant_id; the payload does not repeat it.)
    const elsewhere0 = JSON.parse(elsewhereAudits[0].payload);
    expect(elsewhere0).toMatchObject({
      action: "TENANT_MEMBER_PASSKEY_REVOKE_ALL",
      userId: SYSTEM_ACTOR_ID,
      actorType: "SYSTEM",
      ip: null,
      userAgent: null,
      metadata: { targetUserId: target, passkeys: 1, revokedFromTenantId: tenantId },
    });
    // None of the revoking tenant's view: not its admin, not counts across tenants.
    expect(elsewhere0.metadata.sessions).toBeUndefined();
    expect(elsewhere0.metadata.credentialIds).toHaveLength(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it("a stale session's step-up refusal stops the revoke: the passkey and the sessions stay", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("MEMBER");
    const credential = await passkey(target);
    const signedIn = await signedInWith(target, credential);
    stepUp.refuseWith = 403;

    expect(await revokeAs(owner, target, credential)).toBe(403);

    expect(await exists("webauthn_credentials", credential)).toBe(true);
    expect(await exists("sessions", signedIn.sessionId)).toBe(true);
    expect(await tokenRevoked(signedIn.tokenId)).toBe(false);
  });

  it("a passkey the member registered under a previous tenant is listed (marked) and revocable", async () => {
    const owner = await memberWithRole("OWNER");
    const member = await memberWithRole("MEMBER");
    const here = await passkey(member);
    const previous = await passkey(member, otherTenantId);

    const listed = await listAs(owner, member);
    expect(listed.status).toBe(200);
    expect(
      Object.fromEntries((listed.body?.passkeys as { id: string; registeredInTenant: boolean }[]).map((p) => [p.id, p.registeredInTenant])),
    ).toEqual({ [here]: true, [previous]: false });

    expect(await revokeAs(owner, member, previous)).toBe(200);
    expect(await exists("webauthn_credentials", previous)).toBe(false);
    expect(await exists("webauthn_credentials", here)).toBe(true);
  });

  it.each([
    ["an ADMIN on another ADMIN", "ADMIN", "ADMIN", 403],
    ["an ADMIN on the OWNER", "ADMIN", "OWNER", 403],
    ["a MEMBER on another MEMBER", "MEMBER", "MEMBER", 403],
    ["an OWNER on themselves", "OWNER", "SELF", 403],
  ] as const)("refuses %s; the passkey and the sessions stay", async (_label, actorRole, targetRole, status) => {
    const actor = await memberWithRole(actorRole);
    const target = targetRole === "SELF" ? actor : await memberWithRole(targetRole);
    const credential = await passkey(target);
    const signedIn = await signedInWith(target, credential);

    expect(await revokeAs(actor, target, credential)).toBe(status);
    expect((await listAs(actor, target)).status).toBe(status);

    expect(await exists("webauthn_credentials", credential)).toBe(true);
    expect(await exists("sessions", signedIn.sessionId)).toBe(true);
  });

  it("an OWNER cannot reach a member of another tenant (404 on list and revoke), nor another member's passkey by id", async () => {
    const owner = await memberWithRole("OWNER");
    const foreignMember = await memberWithRole("MEMBER", otherTenantId);
    const foreignCredential = await passkey(foreignMember, otherTenantId);
    expect(await revokeAs(owner, foreignMember, foreignCredential)).toBe(404);
    expect((await listAs(owner, foreignMember)).status).toBe(404);
    expect(await exists("webauthn_credentials", foreignCredential)).toBe(true);

    const member = await memberWithRole("MEMBER");
    // Another member's credential id under this member's path: 404.
    const someoneElse = await memberWithRole("MEMBER");
    const theirs = await passkey(someoneElse);
    expect(await revokeAs(owner, member, theirs)).toBe(404);
    expect(await exists("webauthn_credentials", theirs)).toBe(true);
  });

  it("the per-credential revoke still answers its own response, with no `contained`", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("MEMBER");
    const credential = await passkey(target);
    await signedInWith(target, credential);
    mockAuth.mockResolvedValue({ user: { id: owner } });

    const res = await revokePasskey(
      new NextRequest(`http://localhost/api/tenant/members/${target}/passkeys/${credential}`, { method: "DELETE" }),
      { params: Promise.resolve({ userId: target, credentialId: credential }) },
    );
    expect(await res.json()).toEqual({ ok: true, sessionsRevoked: 1, cacheTombstoneFailures: 0 });
  });

  // ─── Containment (#1016) ──────────────────────────────────

  const hex = () => randomBytes(32).toString("hex");

  async function oidcSignIn(userId: string, tenant = tenantId): Promise<{ sessionId: string; tokenId: string }> {
    const sessionId = randomUUID();
    await sql(
      `INSERT INTO sessions (id, session_token, user_id, tenant_id, expires, created_at, last_active_at, provider)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, now() + interval '1 day', now(), now(), 'oidc')`,
      sessionId, hashSessionToken(randomUUID()), userId, tenant,
    );
    const tokenId = randomUUID();
    await sql(
      `INSERT INTO extension_tokens (id, user_id, tenant_id, token_hash, scope, expires_at, created_at, family_id, family_created_at, cnf_jkt)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'passwords:read', now() + interval '1 day', now(), $5::uuid, now(), $6)`,
      tokenId, userId, tenant, hex(), randomUUID(), "j".repeat(43),
    );
    return { sessionId, tokenId };
  }

  async function account(userId: string, tenant = tenantId, provider = "google"): Promise<{ id: string; providerAccountId: string; accessToken: string; refreshToken: string }> {
    const row = { id: randomUUID(), providerAccountId: `pai-${randomUUID()}`, accessToken: `at-${hex()}`, refreshToken: `rt-${hex()}` };
    await sql(
      `INSERT INTO accounts (id, user_id, tenant_id, type, provider, provider_account_id, access_token, refresh_token)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'oidc', $4, $5, $6, $7)`,
      row.id, userId, tenant, provider, row.providerAccountId, row.accessToken, row.refreshToken,
    );
    return row;
  }

  type Liveness = "live" | "dead";

  async function scimToken(creator: string | null, tenant = tenantId, state: Liveness | "expired" = "live"): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO scim_tokens (id, tenant_id, token_hash, created_by_id, expires_at, revoked_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid,
               CASE WHEN $5 = 'expired' THEN now() - interval '1 day' ELSE NULL END,
               CASE WHEN $5 = 'dead' THEN now() - interval '1 hour' ELSE NULL END, now())`,
      id, tenant, hex(), creator, state,
    );
    return id;
  }

  /**
   * A service account. "dead" is one already contained (inactive, deactivated_via
   * CONTAINMENT): containment takes every other state of the member's SAs, an
   * inactive one included (team-admin-service-accounts-plan.md C5).
   */
  async function serviceAccount(
    creator: string,
    tenant = tenantId,
    state: Liveness | "team-deactivated" | "tenant-deactivated" = "live",
  ): Promise<string> {
    const id = randomUUID();
    const via = { live: null, dead: "CONTAINMENT", "team-deactivated": "TEAM", "tenant-deactivated": null }[state];
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, name, created_by_id, is_active, deactivated_via, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6::"SaDeactivationSource", now(), now())`,
      id, tenant, `sa-${id.slice(0, 8)}`, creator, state === "live", via,
    );
    return id;
  }

  /**
   * A token on `sa` (in `tenant`); returns its id and plaintext. A NULL
   * `creator` is a token minted after creators began to be recorded
   * (creator_unrecorded false), not a legacy one.
   */
  async function saToken(sa: string, creator: string | null, tenant = tenantId, state: Liveness | "expired" = "live"): Promise<{ id: string; plaintext: string }> {
    const id = randomUUID();
    const plaintext = `sa_${hex()}`;
    await sql(
      `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at, revoked_at, created_by_id, creator_unrecorded, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'passwords:read',
               CASE WHEN $7 = 'expired' THEN now() - interval '1 day' ELSE now() + interval '1 day' END,
               CASE WHEN $7 = 'dead' THEN now() - interval '1 hour' ELSE NULL END, $8::uuid, false, now())`,
      id, sa, tenant, hashToken(plaintext), plaintext.slice(0, 7), `tok-${id.slice(0, 8)}`, state, creator,
    );
    return { id, plaintext };
  }

  async function mcpClient(creator: string, tenant = tenantId, state: Liveness = "live"): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO mcp_clients (id, tenant_id, client_id, client_secret_hash, name, redirect_uris, allowed_scopes, is_active, created_by_id, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, '', $4, ARRAY['http://localhost/cb']::text[], 'credentials:list', $5, $6::uuid, now(), now())`,
      id, tenant, `cli-${id.slice(0, 16)}`, `mcp-${id.slice(0, 8)}`, state === "live", creator,
    );
    return id;
  }

  /** An access token of `client`, held by `userId` (not the member being contained). */
  async function mcpAccessToken(client: string, userId: string, tenant = tenantId): Promise<{ id: string; plaintext: string }> {
    const id = randomUUID();
    const plaintext = `mcp_${hex()}`;
    await sql(
      `INSERT INTO mcp_access_tokens (id, token_hash, client_id, tenant_id, user_id, scope, expires_at, created_at)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, 'credentials:list', now() + interval '1 day', now())`,
      id, hashToken(plaintext), client, tenant, userId,
    );
    return { id, plaintext };
  }

  /** A live refresh token of `client`, paired with `accessTokenId`. */
  async function mcpRefreshToken(client: string, accessTokenId: string, userId: string, tenant = tenantId): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO mcp_refresh_tokens (id, token_hash, family_id, access_token_id, client_id, tenant_id, user_id, scope, expires_at, created_at, family_created_at)
       VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid, 'credentials:list', now() + interval '7 days', now(), now())`,
      id, hashToken(`mcpr_${hex()}`), randomUUID(), accessTokenId, client, tenant, userId,
    );
    return id;
  }

  async function breakglassGrant(
    requester: string,
    subject: string,
    tenant = tenantId,
    state: Liveness | "expired" | "future" = "live",
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO personal_log_access_grants (id, tenant_id, requester_id, target_user_id, reason, expires_at, effective_at, revoked_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'incident review',
               CASE WHEN $5 = 'expired' THEN now() - interval '1 hour' ELSE now() + interval '1 day' END,
               CASE WHEN $5 = 'future' THEN now() + interval '1 hour' ELSE NULL END,
               CASE WHEN $5 = 'dead' THEN now() - interval '1 hour' ELSE NULL END, now())`,
      id, tenant, requester, subject, state,
    );
    return id;
  }

  async function emergencyGrant(
    owner: string,
    tenant = tenantId,
    { status = "ACCEPTED", escrow = false, grantee = null }: { status?: string; escrow?: boolean; grantee?: string | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO emergency_access_grants (
         id, tenant_id, owner_id, grantee_id, grantee_email, status, wait_days, token_hash, token_expires_at,
         encrypted_secret_key, secret_key_iv, secret_key_auth_tag, hkdf_salt, owner_ephemeral_public_key,
         activated_at, revoked_at, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::"EmergencyAccessStatus", 7, $7, now() + interval '30 days',
               $8, $9, $10, $11, $12,
               CASE WHEN $6 = 'ACTIVATED' THEN now() ELSE NULL END,
               CASE WHEN $6 = 'REVOKED' THEN now() ELSE NULL END, now(), now())`,
      id, tenant, owner, grantee, `contact-${id.slice(0, 6)}@example.net`, status, hex(),
      escrow ? "esk" : null, escrow ? "a".repeat(24) : null, escrow ? "b".repeat(32) : null,
      escrow ? "c".repeat(64) : null, escrow ? "epk" : null,
    );
    if (escrow && grantee) {
      await sql(
        `INSERT INTO emergency_access_key_pairs (id, grant_id, tenant_id, encrypted_private_key, private_key_iv, private_key_auth_tag, created_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'epk', $4, $5, now())`,
        randomUUID(), id, tenant, "d".repeat(24), "e".repeat(32),
      );
    }
    return id;
  }

  async function tenantWebhook(creator: string | null, tenant = tenantId): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO tenant_webhooks (id, tenant_id, url, secret_encrypted, secret_iv, secret_auth_tag, events, created_by_id, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, ARRAY['ENTRY_CREATE']::text[], $7::uuid, now(), now())`,
      id, tenant, `https://hooks.example.com/${id}?token=secret-${id}`, `enc-${hex()}`, "a".repeat(24), "b".repeat(32), creator,
    );
    return id;
  }

  /** A reset `initiator` started against `subject`; `state` picks the one column that makes it not pending. */
  async function vaultReset(
    initiator: string,
    subject: string,
    tenant = tenantId,
    state: "pending" | "approved" | "executed" | "dead" | "expired" = "pending",
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO admin_vault_resets (id, tenant_id, target_user_id, initiated_by_id, token_hash, encrypted_token, target_email_at_initiate,
                                       expires_at, approved_at, executed_at, revoked_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, 'victim@example.net',
               CASE WHEN $7 = 'expired' THEN now() - interval '1 hour' ELSE now() + interval '1 day' END,
               CASE WHEN $7 = 'approved' THEN now() ELSE NULL END,
               CASE WHEN $7 = 'executed' THEN now() ELSE NULL END,
               CASE WHEN $7 = 'dead' THEN now() - interval '1 hour' ELSE NULL END, now())`,
      id, tenant, subject, initiator, hex(), `etok-${hex()}`, state,
    );
    return id;
  }

  // Values seeded into the columns containment must never return.
  const SENTINEL = {
    sendName: "SENTINEL-send-name-7c1f",
    encryptedData: "SENTINEL-encrypted-data-7c1f",
    tokenHash: "SENTINEL-token-hash-7c1f",
    accessPasswordHash: "SENTINEL-access-password-hash-7c1f",
    sendFilename: "SENTINEL-filename-7c1f.txt",
  };

  type ShareKind = "personal" | "team" | "text" | "file";
  type ShareState = "live" | "revoked" | "expired" | "exhausted" | "nearly-exhausted";

  /** A team entry the share's team_password_entry_id can point at. */
  async function teamEntryFor(creator: string, tenant = tenantId): Promise<string> {
    const teamId = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $3, 1, now(), now())`,
      teamId, tenant, `team-${teamId.slice(0, 8)}`,
    );
    const id = randomUUID();
    await sql(
      `INSERT INTO team_password_entries (id, team_id, tenant_id, created_by_id, updated_by_id,
         encrypted_blob, blob_iv, blob_auth_tag, encrypted_overview, overview_iv, overview_auth_tag,
         aad_version, team_key_version, item_key_version, entry_type, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, 1, 1, 0, 'LOGIN', now(), now())`,
      id, teamId, tenant, creator, hex(), "a".repeat(24), "b".repeat(32), hex(), "c".repeat(24), "d".repeat(32),
    );
    return id;
  }

  /** A share link or Send; `state` picks the one column pair that makes it not live. */
  async function share(
    creator: string,
    { kind = "personal", tenant = tenantId, state = "live", teamEntry = null }:
      { kind?: ShareKind; tenant?: string; state?: ShareState; teamEntry?: string | null } = {},
  ): Promise<string> {
    const id = randomUUID();
    const isSend = kind === "text" || kind === "file";
    await sql(
      `INSERT INTO password_shares (id, tenant_id, token_hash, share_type, entry_type, encrypted_data, data_iv, data_auth_tag,
         expires_at, max_views, view_count, revoked_at, created_by_id, team_password_entry_id, master_key_version,
         send_name, send_filename, send_content_type, send_size_bytes, access_password_hash, access_password_hash_version, created_at)
       VALUES ($1::uuid, $2::uuid, $3, $4::"ShareType", $5::"EntryType", $6, $7, $8,
               CASE WHEN $9 = 'expired' THEN now() ELSE now() + interval '1 day' END,
               CASE WHEN $9 = 'exhausted' THEN 3 WHEN $9 = 'nearly-exhausted' THEN 3 ELSE NULL END,
               CASE WHEN $9 = 'exhausted' THEN 3 WHEN $9 = 'nearly-exhausted' THEN 2 ELSE 0 END,
               CASE WHEN $9 = 'revoked' THEN now() - interval '1 hour' ELSE NULL END,
               $10::uuid, $11::uuid, CASE WHEN $11::uuid IS NULL THEN 1 ELSE 0 END, $12, $13, $14, $15, $16, 1, now())`,
      id, tenant, `${SENTINEL.tokenHash}-${id}`,
      kind === "text" ? "TEXT" : kind === "file" ? "FILE" : "ENTRY_SHARE",
      isSend ? null : "LOGIN",
      SENTINEL.encryptedData, "a".repeat(24), "b".repeat(32), state, creator, teamEntry,
      isSend ? SENTINEL.sendName : null,
      kind === "file" ? SENTINEL.sendFilename : null,
      kind === "file" ? "text/plain" : null,
      kind === "file" ? 11 : null,
      SENTINEL.accessPasswordHash,
    );
    return id;
  }

  /** An audit delivery target whose config decrypts to `url` (null: undecryptable garbage). */
  async function deliveryTarget(
    creator: string | null,
    { tenant = tenantId, active = true, url = null, kind = "WEBHOOK" }: { tenant?: string; active?: boolean; url?: string | null; kind?: string } = {},
  ): Promise<{ id: string; ciphertext: string }> {
    const id = randomUUID();
    const version = getCurrentMasterKeyVersion();
    const config = url
      ? encryptServerData(
          JSON.stringify({ url, secret: "SENTINEL-target-secret-7c1f" }),
          getMasterKeyByVersion(version),
          Buffer.concat([Buffer.from(id.replace(/-/g, ""), "hex"), Buffer.from(tenant.replace(/-/g, ""), "hex")]),
        )
      : { ciphertext: `SENTINEL-config-${hex()}`, iv: "not-an-iv", authTag: "not-a-tag" };
    await sql(
      `INSERT INTO audit_delivery_targets (id, tenant_id, kind, config_encrypted, config_iv, config_auth_tag, master_key_version, is_active, created_by_id, created_at)
       VALUES ($1::uuid, $2::uuid, $3::"AuditDeliveryTargetKind", $4, $5, $6, $7, $8, $9::uuid, now())`,
      id, tenant, kind, config.ciphertext, config.iv, config.authTag, version, active, creator,
    );
    return { id, ciphertext: config.ciphertext };
  }

  /** The row as JSON text, to show a skipped row is byte-unchanged. */
  async function rowText(table: string, id: string): Promise<string> {
    const [row] = await sql<{ r: string }>(`SELECT row_to_json(t)::text AS r FROM ${table} t WHERE id = $1::uuid`, id);
    return row.r;
  }

  async function auditRows(tenant: string): Promise<{ action: string; userId: string; actorType: string; targetId: string; metadata: Record<string, unknown> }[]> {
    const rows = await sql<{ payload: string }>(
      `SELECT payload::text AS payload FROM audit_outbox WHERE tenant_id = $1::uuid ORDER BY created_at, id`,
      tenant,
    );
    return rows.map((r) => JSON.parse(r.payload));
  }

  async function containAs(actor: string, userId: string, body?: unknown) {
    mockAuth.mockResolvedValue({ user: { id: actor } });
    return revokeAllPasskeys(
      new NextRequest(`http://localhost/api/tenant/members/${userId}/passkeys`, {
        method: "DELETE",
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
      { params: Promise.resolve({ userId }) },
    );
  }

  async function listRaw(actor: string, userId: string): Promise<{ status: number; text: string }> {
    mockAuth.mockResolvedValue({ user: { id: actor } });
    const res = await listPasskeys(new NextRequest(`http://localhost/api/tenant/members/${userId}/passkeys`), {
      params: Promise.resolve({ userId }),
    });
    return { status: res.status, text: await res.text() };
  }

  /** A member of this tenant who is also a (deactivated) member of the other. */
  async function alsoMemberElsewhere(userId: string): Promise<void> {
    await sql(`INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'MEMBER', now(), now(), now())`, randomUUID(), otherTenantId, userId);
  }

  it("cell 1: revoke-all on an SSO-only member (no passkeys) ends their session and token, audited with passkeys 0", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("MEMBER");
    const signedIn = await oidcSignIn(target);

    const res = await containAs(owner, target);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionsRevoked: 1, cacheTombstoneFailures: 0 });
    expect(await exists("sessions", signedIn.sessionId)).toBe(false);
    expect(await tokenRevoked(signedIn.tokenId)).toBe(true);

    const [revokeAll] = (await auditRows(tenantId)).filter((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(revokeAll.metadata).toMatchObject({ targetUserId: target, passkeys: 0, credentialIds: [], sessions: 1, extensionTokens: 1 });
    await vi.waitFor(async () => {
      const notices = await sql<{ title: string }>(`SELECT title FROM notifications WHERE user_id = $1::uuid`, target);
      expect(notices).toHaveLength(1);
    }, { timeout: 5000 });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it("cell 1: a member deactivated here, active and owned in another tenant, is refused 404 on GET and DELETE; nothing of theirs changes", async () => {
    const owner = await memberWithRole("OWNER");
    // Owned by the other tenant, active there; this tenant's row is deactivated.
    const departed = await ctx.createUser(otherTenantId);
    await sql(`INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
               VALUES ($1::uuid, $2::uuid, $3::uuid, 'ADMIN', now(), now(), now())`, randomUUID(), tenantId, departed);
    const credential = await passkey(departed, otherTenantId);
    const linked = await account(departed, otherTenantId);
    const grant = await emergencyGrant(departed, otherTenantId, { status: "IDLE" });
    const session = await oidcSignIn(departed, otherTenantId);
    const before = { credential: await rowText("webauthn_credentials", credential), account: await rowText("accounts", linked.id), grant: await rowText("emergency_access_grants", grant) };

    expect((await listRaw(owner, departed)).status).toBe(404);
    const res = await containAs(owner, departed, { unlinkAccountIds: [linked.id], revoke: { emergencyAccessGrantIds: [grant] } });
    expect(res.status).toBe(404);

    expect(await rowText("webauthn_credentials", credential)).toBe(before.credential);
    expect(await rowText("accounts", linked.id)).toBe(before.account);
    expect(await rowText("emergency_access_grants", grant)).toBe(before.grant);
    expect(await exists("sessions", session.sessionId)).toBe(true);
    expect((await auditRows(tenantId)).filter((r) => r.action.startsWith("TENANT_MEMBER_PASSKEY"))).toEqual([]);
  });

  it("cell 2: GET lists exactly the target's linked accounts and live footholds, never an account's provider id or tokens", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    await alsoMemberElsewhere(target);

    const here = await account(target);
    const there = await account(target, otherTenantId, "saml-jackson");
    await account(bystander);

    const scim = { live: await scimToken(target), bystander: await scimToken(bystander), elsewhere: await scimToken(target, otherTenantId),
      revoked: await scimToken(target, tenantId, "dead"), expired: await scimToken(target, tenantId, "expired"), unowned: await scimToken(null) };
    const sa = { live: await serviceAccount(target), bystander: await serviceAccount(bystander), elsewhere: await serviceAccount(target, otherTenantId),
      inactive: await serviceAccount(target, tenantId, "dead") };
    // Tokens the target minted on a bystander's service account count; the
    // bystander's on the target's do not.
    const saTok = { live: await saToken(sa.bystander, target), bystander: await saToken(sa.live, bystander),
      elsewhere: await saToken(sa.elsewhere, target, otherTenantId), revoked: await saToken(sa.bystander, target, tenantId, "dead"),
      expired: await saToken(sa.bystander, target, tenantId, "expired"), unowned: await saToken(sa.bystander, null) };
    const mcp = { live: await mcpClient(target), bystander: await mcpClient(bystander), elsewhere: await mcpClient(target, otherTenantId),
      inactive: await mcpClient(target, tenantId, "dead") };
    const bg = { live: await breakglassGrant(target, bystander), future: await breakglassGrant(target, bystander, tenantId, "future"),
      bystander: await breakglassGrant(bystander, target), elsewhere: await breakglassGrant(target, bystander, otherTenantId),
      revoked: await breakglassGrant(target, bystander, tenantId, "dead"), expired: await breakglassGrant(target, bystander, tenantId, "expired") };
    const wh = { live: await tenantWebhook(target), bystander: await tenantWebhook(bystander), elsewhere: await tenantWebhook(target, otherTenantId),
      unowned: await tenantWebhook(null) };
    const vr = { live: await vaultReset(target, bystander), bystander: await vaultReset(bystander, target), elsewhere: await vaultReset(target, bystander, otherTenantId),
      approved: await vaultReset(target, bystander, tenantId, "approved"), executed: await vaultReset(target, bystander, tenantId, "executed"),
      revoked: await vaultReset(target, bystander, tenantId, "dead"), expired: await vaultReset(target, bystander, tenantId, "expired") };
    // Emergency-access grants are the user's: one filed under the other tenant is listed too.
    const ea = { here: await emergencyGrant(target, tenantId, { status: "IDLE", escrow: true }), there: await emergencyGrant(target, otherTenantId),
      bystander: await emergencyGrant(bystander), revoked: await emergencyGrant(target, tenantId, { status: "REVOKED" }),
      rejected: await emergencyGrant(target, tenantId, { status: "REJECTED" }) };

    const { status, text } = await listRaw(owner, target);
    expect(status).toBe(200);
    const body = JSON.parse(text);
    expect(body.linkedAccounts).toEqual(
      expect.arrayContaining([
        { id: here.id, provider: "google", linkedHere: true },
        { id: there.id, provider: "saml-jackson", linkedHere: false },
      ]),
    );
    expect(body.linkedAccounts).toHaveLength(2);
    for (const secret of [here.providerAccountId, here.accessToken, here.refreshToken, there.providerAccountId, there.accessToken, there.refreshToken]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/providerAccountId|access_token|refresh_token|encryptedSecretKey|tokenHash|encryptedToken|secretEncrypted|targetEmailAtInitiate/);
    expect(text).not.toContain("victim@example.net");

    const ids = (kind: string) => (body.createdFootholds[kind] as { id: string }[]).map((r) => r.id).sort();
    expect(ids("scimTokens")).toEqual([scim.live]);
    expect(ids("serviceAccounts")).toEqual([sa.live]);
    expect(ids("serviceAccountTokens")).toEqual([saTok.live.id]);
    expect(ids("mcpClients")).toEqual([mcp.live]);
    expect(ids("breakglassGrants")).toEqual([bg.live, bg.future].sort());
    expect(ids("tenantWebhooks")).toEqual([wh.live]);
    expect(ids("vaultResets")).toEqual([vr.live]);
    expect(body.createdFootholds.vaultResets[0]).toMatchObject({ targetUserId: bystander, targetUser: { email: expect.any(String) } });
    expect(ids("emergencyAccessGrants")).toEqual([ea.here, ea.there].sort());
    expect(body.createdFootholds.emergencyAccessGrants.find((g: { id: string }) => g.id === ea.here)).toMatchObject({ hasEscrow: true, status: "IDLE" });
    expect(body.createdFootholds.serviceAccountTokens[0]).toMatchObject({ serviceAccount: { name: expect.any(String) } });
  });

  // Cell 3: one request per kind names a live row of the target's (revoked —
  // the positive control), a bystander's same-tenant row, the target's row in
  // another tenant (tenant-owned kinds), an already-revoked row and, for SCIM,
  // a token with no creator; only the first is written.
  type KindCase = {
    bodyKey: string;
    kind: string;
    table: string;
    action: string;
    // `collateral`: rows hanging off a skipped row (a skipped service account's
    // or MCP client's live tokens), which must stay byte-unchanged too.
    // `auditTargetId`: the audit row's targetId when it is not the row's id.
    seed: (ids: { target: string; bystander: string }) => Promise<{
      live: string;
      skipped: string[];
      dead: string;
      collateral?: { table: string; id: string }[];
      auditTargetId?: string;
    }>;
    deadColumn: string;
    written: (id: string) => Promise<boolean>;
  };
  const isRevoked = (table: string) => async (id: string) =>
    (await sql<{ v: boolean }>(`SELECT revoked_at IS NOT NULL AS v FROM ${table} WHERE id = $1::uuid`, id))[0].v;
  const isInactive = (table: string) => async (id: string) =>
    (await sql<{ v: boolean }>(`SELECT NOT is_active AS v FROM ${table} WHERE id = $1::uuid`, id))[0].v;
  const KIND_CASES: KindCase[] = [
    {
      bodyKey: "scimTokenIds", kind: "scimTokens", table: "scim_tokens", action: "SCIM_TOKEN_REVOKE", deadColumn: "revoked_at",
      written: isRevoked("scim_tokens"),
      seed: async ({ target, bystander }) => ({
        live: await scimToken(target),
        skipped: [await scimToken(bystander), await scimToken(target, otherTenantId), await scimToken(null)],
        dead: await scimToken(target, tenantId, "dead"),
      }),
    },
    {
      bodyKey: "serviceAccountIds", kind: "serviceAccounts", table: "service_accounts", action: "SERVICE_ACCOUNT_UPDATE", deadColumn: "is_active",
      written: isInactive("service_accounts"),
      seed: async ({ target, bystander }) => {
        const skipped = [await serviceAccount(bystander), await serviceAccount(target, otherTenantId)];
        return {
          live: await serviceAccount(target),
          skipped,
          dead: await serviceAccount(target, tenantId, "dead"),
          collateral: [
            { table: "service_account_tokens", id: (await saToken(skipped[0], bystander)).id },
            { table: "service_account_tokens", id: (await saToken(skipped[1], target, otherTenantId)).id },
          ],
        };
      },
    },
    {
      bodyKey: "serviceAccountTokenIds", kind: "serviceAccountTokens", table: "service_account_tokens", action: "SERVICE_ACCOUNT_TOKEN_REVOKE", deadColumn: "revoked_at",
      written: isRevoked("service_account_tokens"),
      seed: async ({ target, bystander }) => {
        const sa = await serviceAccount(bystander);
        const elsewhereSa = await serviceAccount(bystander, otherTenantId);
        return {
          live: (await saToken(sa, target)).id,
          skipped: [(await saToken(sa, bystander)).id, (await saToken(elsewhereSa, target, otherTenantId)).id, (await saToken(sa, null)).id],
          dead: (await saToken(sa, target, tenantId, "dead")).id,
        };
      },
    },
    {
      bodyKey: "mcpClientIds", kind: "mcpClients", table: "mcp_clients", action: "MCP_CLIENT_UPDATE", deadColumn: "is_active",
      written: isInactive("mcp_clients"),
      seed: async ({ target, bystander }) => {
        const skipped = [
          { client: await mcpClient(bystander), tenant: tenantId },
          { client: await mcpClient(target, otherTenantId), tenant: otherTenantId },
        ];
        const collateral: { table: string; id: string }[] = [];
        for (const { client, tenant } of skipped) {
          const access = await mcpAccessToken(client, bystander, tenant);
          collateral.push({ table: "mcp_access_tokens", id: access.id });
          collateral.push({ table: "mcp_refresh_tokens", id: await mcpRefreshToken(client, access.id, bystander, tenant) });
        }
        return {
          live: await mcpClient(target),
          skipped: skipped.map((s) => s.client),
          dead: await mcpClient(target, tenantId, "dead"),
          collateral,
        };
      },
    },
    {
      bodyKey: "breakglassGrantIds", kind: "breakglassGrants", table: "personal_log_access_grants", action: "PERSONAL_LOG_ACCESS_REVOKE", deadColumn: "revoked_at",
      written: isRevoked("personal_log_access_grants"),
      // The row's targetId is the break-glass target whose logs it opened.
      seed: async ({ target, bystander }) => ({
        live: await breakglassGrant(target, bystander),
        skipped: [await breakglassGrant(bystander, target), await breakglassGrant(target, bystander, otherTenantId)],
        dead: await breakglassGrant(target, bystander, tenantId, "dead"),
        auditTargetId: bystander,
      }),
    },
    {
      bodyKey: "vaultResetIds", kind: "vaultResets", table: "admin_vault_resets", action: "ADMIN_VAULT_RESET_REVOKE", deadColumn: "revoked_at",
      written: isRevoked("admin_vault_resets"),
      // The row's targetId is the member the reset was aimed at.
      seed: async ({ target, bystander }) => ({
        live: await vaultReset(target, bystander),
        skipped: [
          await vaultReset(bystander, target),
          await vaultReset(target, bystander, otherTenantId),
          await vaultReset(target, bystander, tenantId, "approved"),
          await vaultReset(target, bystander, tenantId, "executed"),
          await vaultReset(target, bystander, tenantId, "expired"),
        ],
        dead: await vaultReset(target, bystander, tenantId, "dead"),
        auditTargetId: bystander,
      }),
    },
    {
      bodyKey: "emergencyAccessGrantIds", kind: "emergencyAccessGrants", table: "emergency_access_grants", action: "EMERGENCY_ACCESS_REVOKE", deadColumn: "revoked_at",
      written: async (id) => (await sql<{ s: string }>(`SELECT status::text AS s FROM emergency_access_grants WHERE id = $1::uuid`, id))[0].s === "REVOKED",
      // The user's grants, wherever filed: no other-tenant skip row for this kind.
      seed: async ({ target, bystander }) => ({
        live: await emergencyGrant(target, tenantId, { status: "IDLE", escrow: true }),
        skipped: [await emergencyGrant(bystander, tenantId, { status: "IDLE", escrow: true })],
        dead: await emergencyGrant(target, tenantId, { status: "REVOKED" }),
      }),
    },
  ];

  it.each(KIND_CASES)("cell 3 ($kind): only the target's live row in this tenant is written; the rest are byte-unchanged and counted as skipped", async ({ bodyKey, kind, table, action, seed, deadColumn, written }) => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    await alsoMemberElsewhere(target);
    const { live, skipped, dead, collateral = [], auditTargetId = live } = await seed({ target, bystander });
    const before = Object.fromEntries(await Promise.all(skipped.map(async (id) => [id, await rowText(table, id)] as const)));
    const collateralBefore = await Promise.all(collateral.map((c) => rowText(c.table, c.id)));
    const [deadBefore] = await sql<{ v: string }>(`SELECT ${deadColumn}::text AS v FROM ${table} WHERE id = $1::uuid`, dead);

    const res = await containAs(owner, target, { revoke: { [bodyKey]: [live, ...skipped, dead] } });
    expect(res.status).toBe(200);
    // Service accounts also count how many written rows were already inactive.
    const saExtra = kind === "serviceAccounts" ? { alreadyInactive: 0 } : {};
    expect((await res.json()).contained).toEqual({ [kind]: { revoked: 1, skipped: skipped.length + 1, ...saExtra } });

    expect(await written(live)).toBe(true);
    for (const id of skipped) expect(await rowText(table, id)).toBe(before[id]);
    expect(await Promise.all(collateral.map((c) => rowText(c.table, c.id)))).toEqual(collateralBefore);
    const [deadAfter] = await sql<{ v: string }>(`SELECT ${deadColumn}::text AS v FROM ${table} WHERE id = $1::uuid`, dead);
    expect(deadAfter.v).toBe(deadBefore.v);

    const rows = (await auditRows(tenantId)).filter((r) => r.action === action);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: owner, targetId: auditTargetId });
    if (kind === "breakglassGrants") expect(rows[0].metadata.grantId).toBe(live);
    const revokeAll = (await auditRows(tenantId)).find((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(revokeAll?.metadata).toMatchObject({ [`${kind}Contained`]: 1, [`${kind}Skipped`]: skipped.length + 1 });
  });

  it("cell 3 (tenantWebhooks): only the target's webhook in this tenant is deleted, audited with the url masked; the rest are byte-unchanged and counted as skipped", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    const live = await tenantWebhook(target);
    const skipped = [await tenantWebhook(bystander), await tenantWebhook(target, otherTenantId), await tenantWebhook(null)];
    const before = await Promise.all(skipped.map((id) => rowText("tenant_webhooks", id)));

    const res = await containAs(owner, target, { revoke: { tenantWebhookIds: [live, ...skipped, randomUUID()] } });
    expect(res.status).toBe(200);
    expect((await res.json()).contained).toEqual({ tenantWebhooks: { revoked: 1, skipped: 4 } });

    expect(await exists("tenant_webhooks", live)).toBe(false);
    expect(await Promise.all(skipped.map((id) => rowText("tenant_webhooks", id)))).toEqual(before);
    const rows = (await auditRows(tenantId)).filter((r) => r.action === "TENANT_WEBHOOK_DELETE");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: owner, metadata: { webhookId: live, url: `https://hooks.example.com/${live}`, targetUserId: target } });
    expect(JSON.stringify(rows[0])).not.toContain("secret-");
  });

  it("cell 3 (vaultResets): a revoked reset's token is cleared, and the target is not notified", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const victim = await memberWithRole("MEMBER");
    const reset = await vaultReset(target, victim);

    expect((await containAs(owner, target, { revoke: { vaultResetIds: [reset] } })).status).toBe(200);

    const [row] = await sql<{ encrypted_token: string | null; revoked: boolean }>(
      `SELECT encrypted_token, revoked_at IS NOT NULL AS revoked FROM admin_vault_resets WHERE id = $1::uuid`, reset,
    );
    expect(row).toEqual({ encrypted_token: null, revoked: true });
    const [audit] = (await auditRows(tenantId)).filter((r) => r.action === "ADMIN_VAULT_RESET_REVOKE");
    expect(audit.metadata).toEqual({ resetId: reset, initiatedById: target, revokedById: owner });
    expect(await sql(`SELECT 1 FROM notifications WHERE user_id = $1::uuid`, victim)).toHaveLength(0);
  });

  it("remaining: counts the member's live footholds the request did not name, and none of those it wrote", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    const chosenWebhook = await tenantWebhook(target);
    await tenantWebhook(target);
    await tenantWebhook(target);
    await tenantWebhook(bystander);
    await scimToken(target);
    await vaultReset(target, bystander);
    await vaultReset(target, bystander, tenantId, "approved");
    await mcpClient(bystander);

    const res = await containAs(owner, target, { revoke: { tenantWebhookIds: [chosenWebhook] } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contained).toEqual({ tenantWebhooks: { revoked: 1, skipped: 0 } });
    expect(body.remaining).toEqual({
      scimTokens: 1, serviceAccounts: 0, serviceAccountTokens: 0, mcpClients: 0, breakglassGrants: 0,
      tenantWebhooks: 2, vaultResets: 1, shareLinks: 0, auditDeliveryTargets: 0, emergencyAccessGrants: 0,
    });
  });

  it("remaining: counts a foothold created after the listing, which the request could not have named", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const listed = await tenantWebhook(target);

    const listing = await listRaw(owner, target);
    expect(listing.status).toBe(200);
    expect(listing.text).toContain(listed);
    const late = await tenantWebhook(target);
    expect(listing.text).not.toContain(late);

    const res = await containAs(owner, target, { revoke: { tenantWebhookIds: [listed] } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contained).toEqual({ tenantWebhooks: { revoked: 1, skipped: 0 } });
    expect(body.remaining).toMatchObject({ tenantWebhooks: 1 });
    expect(await exists("tenant_webhooks", late)).toBe(true);
  });

  // Not an ordering proof (the foothold-write-gate cells hold a transaction for
  // that): the two writers take their locks in the order production does, so
  // neither may fail. A deadlock victim on the containment side rejects or
  // answers an error status, never a 40P01 in the body, so the containment
  // answer must be a decision: 200, or 404 when the departure committed first
  // (containment reaches active members only). Several pairs, so the
  // interleaving is exercised more than once.
  it("containment and the member's departure run concurrently with no deadlock under the real order", async () => {
    const owner = await memberWithRole("OWNER");
    for (let pair = 0; pair < 5; pair++) {
      const target = await memberWithRole("ADMIN");
      const sa = await serviceAccount(target);
      const token = await saToken(sa, target);

      const [contained, departed] = await Promise.allSettled([
        containAs(owner, target, { revoke: { serviceAccountTokenIds: [token.id] } }),
        withTenantRls(prisma, tenantId, (tx) =>
          departFromTenant(tx, tenantId, [target], { actor: { userId: SYSTEM_ACTOR_ID, actorType: ACTOR_TYPE.SYSTEM } }),
        ),
      ]);

      expect(departed.status).toBe("fulfilled");
      expect(contained.status).toBe("fulfilled");
      if (contained.status === "fulfilled") expect([200, 404]).toContain(contained.value.status);

      const [member] = await sql<{ departed: boolean }>(
        `SELECT deactivated_at IS NOT NULL AS departed FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, tenantId, target,
      );
      expect(member.departed).toBe(true);
      expect(await tokenRevokedAt(token.id)).toBe(true);
      const revokes = (await auditRows(tenantId)).filter((r) => r.action === "SERVICE_ACCOUNT_TOKEN_REVOKE" && r.targetId === token.id);
      expect(revokes).toHaveLength(1);
    }
  });

  it("remaining: an ADMIN actor's answer leaves out break-glass grants, which only an OWNER may contain", async () => {
    const actor = await memberWithRole("ADMIN");
    const target = await memberWithRole("MEMBER");
    await tenantWebhook(target);
    const res = await containAs(actor, target, { revoke: { scimTokenIds: [await scimToken(target)] } });
    expect(res.status).toBe(200);
    const { remaining } = await res.json();
    expect(remaining).not.toHaveProperty("breakglassGrants");
    expect(remaining).toMatchObject({ tenantWebhooks: 1, scimTokens: 0 });
  });

  it("cell 3: a contained service account's tokens are refused by the production validator; a contained MCP client's access token too, and its refresh token is revoked", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    const sa = await serviceAccount(target);
    // Minted by a bystander: refused only because its service account is contained.
    const token = await saToken(sa, bystander);
    const client = await mcpClient(target);
    const access = await mcpAccessToken(client, bystander);
    const refresh = await mcpRefreshToken(client, access.id, bystander);
    const bearer = (t: string) => new NextRequest("http://localhost/api/v1/passwords", { headers: { authorization: `Bearer ${t}` } });
    expect((await validateServiceAccountToken(bearer(token.plaintext))).ok).toBe(true);
    expect((await validateMcpToken(access.plaintext)).ok).toBe(true);

    const res = await containAs(owner, target, { revoke: { serviceAccountIds: [sa], mcpClientIds: [client] } });
    expect(res.status).toBe(200);

    expect(await validateServiceAccountToken(bearer(token.plaintext))).toMatchObject({ ok: false, error: "SA_TOKEN_REVOKED" });
    expect(await validateMcpToken(access.plaintext)).toMatchObject({ ok: false, error: "token_revoked" });
    expect(await isRevoked("mcp_refresh_tokens")(refresh)).toBe(true);
    const audits = await auditRows(tenantId);
    expect(audits.find((r) => r.action === "SERVICE_ACCOUNT_UPDATE")?.metadata).toMatchObject({ isActive: false, tokensRevoked: 1 });
    expect(audits.find((r) => r.action === "MCP_CLIENT_UPDATE")?.metadata).toMatchObject({ isActive: false, tokensRevoked: 2 });
  });

  it("cell 3: an SA the team already deactivated is listed, stamped CONTAINMENT, its tokens revoked CONTAINED, and audited alreadyInactive", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const teamDeactivated = await serviceAccount(target, tenantId, "team-deactivated");
    const tenantDeactivated = await serviceAccount(target, tenantId, "tenant-deactivated");
    const contained = await serviceAccount(target, tenantId, "dead");
    // A token left unrevoked by the earlier deactivation (deactivation alone revokes none).
    const token = await saToken(teamDeactivated, target);

    const listed = JSON.parse((await listRaw(owner, target)).text);
    const listedIds = (listed.createdFootholds.serviceAccounts as { id: string }[]).map((r) => r.id).sort();
    expect(listedIds).toEqual([teamDeactivated, tenantDeactivated].sort());

    const res = await containAs(owner, target, { revoke: { serviceAccountIds: [teamDeactivated, tenantDeactivated, contained] } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contained).toEqual({ serviceAccounts: { revoked: 2, skipped: 1, alreadyInactive: 2 } });
    // The preview and the result agree: nothing of the kind is left live.
    expect(body.remaining?.serviceAccounts ?? 0).toBe(0);

    const state = await sql<{ id: string; is_active: boolean; via: string | null }>(
      `SELECT id, is_active, deactivated_via::text AS via FROM service_accounts WHERE id = ANY($1::uuid[])`,
      [teamDeactivated, tenantDeactivated, contained],
    );
    expect(Object.fromEntries(state.map((r) => [r.id, [r.is_active, r.via]]))).toEqual({
      [teamDeactivated]: [false, "CONTAINMENT"],
      [tenantDeactivated]: [false, "CONTAINMENT"],
      [contained]: [false, "CONTAINMENT"],
    });
    const [tok] = await sql<{ revoked: boolean; reason: string | null }>(
      `SELECT revoked_at IS NOT NULL AS revoked, revoked_reason::text AS reason FROM service_account_tokens WHERE id = $1::uuid`,
      token.id,
    );
    expect(tok).toEqual({ revoked: true, reason: "CONTAINED" });

    const audits = (await auditRows(tenantId)).filter((r) => r.action === "SERVICE_ACCOUNT_UPDATE");
    expect(Object.fromEntries(audits.map((r) => [r.targetId, r.metadata]))).toEqual({
      [teamDeactivated]: { isActive: false, alreadyInactive: true, tokensRevoked: 1, targetUserId: target },
      [tenantDeactivated]: { isActive: false, alreadyInactive: true, tokensRevoked: 0, targetUserId: target },
    });
    const revokeAll = (await auditRows(tenantId)).find((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(revokeAll?.metadata).toMatchObject({ serviceAccountsContained: 2, serviceAccountsSkipped: 1, serviceAccountsAlreadyInactive: 2 });
    const after = JSON.parse((await listRaw(owner, target)).text);
    expect(after.createdFootholds.serviceAccounts).toEqual([]);
  });

  it("cell 3: a ticked token on a ticked service account is counted contained, not skipped, and audited once as revoked with it", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const sa = await serviceAccount(target);
    const token = await saToken(sa, target);

    const res = await containAs(owner, target, { revoke: { serviceAccountIds: [sa], serviceAccountTokenIds: [token.id] } });
    expect((await res.json()).contained).toEqual({
      serviceAccounts: { revoked: 1, skipped: 0, alreadyInactive: 0 },
      serviceAccountTokens: { revoked: 1, skipped: 0 },
    });
    expect(await isRevoked("service_account_tokens")(token.id)).toBe(true);

    const audits = await auditRows(tenantId);
    expect(audits.find((r) => r.action === "SERVICE_ACCOUNT_UPDATE")?.metadata).toMatchObject({ tokensRevoked: 1 });
    const tokenRows = audits.filter((r) => r.action === "SERVICE_ACCOUNT_TOKEN_REVOKE");
    expect(tokenRows).toHaveLength(1);
    expect(tokenRows[0]).toMatchObject({ targetId: token.id, metadata: { serviceAccountId: sa, targetUserId: target, revokedWithServiceAccount: true } });
    const revokeAll = audits.find((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(revokeAll?.metadata).toMatchObject({ serviceAccountTokensContained: 1, serviceAccountTokensSkipped: 0 });
  });

  it(`cell 3: a request naming MEMBER_CONTAINMENT_MAX_IDS (${MEMBER_CONTAINMENT_MAX_IDS}) ids of every kind is written whole, one audit row per row`, async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    const n = MEMBER_CONTAINMENT_MAX_IDS;
    const ids = async (text: string, ...params: unknown[]) => (await sql<{ id: string }>(text, ...params)).map((r) => r.id);
    const hash = `replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')`;

    const accountIds = await ids(
      `INSERT INTO accounts (id, user_id, tenant_id, type, provider, provider_account_id)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'oidc', 'google', 'pai-' || gen_random_uuid() FROM generate_series(1, $3::int) RETURNING id`,
      target, tenantId, n,
    );
    const scimIds = await ids(
      `INSERT INTO scim_tokens (id, tenant_id, token_hash, created_by_id, created_at)
       SELECT gen_random_uuid(), $1::uuid, ${hash}, $2::uuid, now() FROM generate_series(1, $3::int) RETURNING id`,
      tenantId, target, n,
    );
    const saIds = await ids(
      `INSERT INTO service_accounts (id, tenant_id, name, created_by_id, is_active, created_at, updated_at)
       SELECT gen_random_uuid(), $1::uuid, 'sa-' || g, $2::uuid, true, now(), now() FROM generate_series(1, $3::int) g RETURNING id`,
      tenantId, target, n,
    );
    // One live token on each service account (revoked with it), and the
    // member's tokens on a bystander's service account (named themselves).
    const saTokenSql = `INSERT INTO service_account_tokens (id, service_account_id, tenant_id, token_hash, prefix, name, scope, expires_at, created_by_id, creator_unrecorded, created_at)
       SELECT gen_random_uuid(), sa, $1::uuid, ${hash}, 'sa_xxxx', 'tok', 'passwords:read', now() + interval '1 day', $2::uuid, false, now()`;
    await sql(`${saTokenSql} FROM unnest($3::uuid[]) sa`, tenantId, bystander, saIds);
    const bystanderSa = await serviceAccount(bystander);
    const saTokenIds = await ids(`${saTokenSql} FROM (SELECT $3::uuid AS sa, generate_series(1, $4::int)) s RETURNING id`, tenantId, target, bystanderSa, n);
    const mcpIds = await ids(
      `INSERT INTO mcp_clients (id, tenant_id, client_id, client_secret_hash, name, redirect_uris, allowed_scopes, is_active, created_by_id, created_at, updated_at)
       SELECT gen_random_uuid(), $1::uuid, 'cli-' || gen_random_uuid(), '', 'mcp-' || g, ARRAY['http://localhost/cb']::text[], 'credentials:list', true, $2::uuid, now(), now()
         FROM generate_series(1, $3::int) g RETURNING id`,
      tenantId, target, n,
    );
    await sql(
      `INSERT INTO mcp_access_tokens (id, token_hash, client_id, tenant_id, user_id, scope, expires_at, created_at)
       SELECT gen_random_uuid(), ${hash}, c, $1::uuid, $2::uuid, 'credentials:list', now() + interval '1 day', now() FROM unnest($3::uuid[]) c`,
      tenantId, bystander, mcpIds,
    );
    await sql(
      `INSERT INTO mcp_refresh_tokens (id, token_hash, family_id, access_token_id, client_id, tenant_id, user_id, scope, expires_at, created_at, family_created_at)
       SELECT gen_random_uuid(), ${hash}, gen_random_uuid(), a.id, a.client_id, a.tenant_id, a.user_id, a.scope, now() + interval '7 days', now(), now()
         FROM mcp_access_tokens a WHERE a.client_id = ANY($1::uuid[])`,
      mcpIds,
    );
    const breakglassIds = await ids(
      `INSERT INTO personal_log_access_grants (id, tenant_id, requester_id, target_user_id, reason, expires_at, created_at)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, 'incident review', now() + interval '1 day', now() FROM generate_series(1, $4::int) RETURNING id`,
      tenantId, target, bystander, n,
    );
    const eaIds = await ids(
      `INSERT INTO emergency_access_grants (id, tenant_id, owner_id, grantee_email, status, wait_days, token_hash, token_expires_at,
         encrypted_secret_key, secret_key_iv, secret_key_auth_tag, hkdf_salt, owner_ephemeral_public_key, created_at, updated_at)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'contact-' || g || '@example.net', 'IDLE', 7, ${hash}, now() + interval '30 days',
              'esk', repeat('a', 24), repeat('b', 32), repeat('c', 64), 'epk', now(), now()
         FROM generate_series(1, $3::int) g RETURNING id`,
      tenantId, target, n,
    );

    const res = await containAs(owner, target, {
      unlinkAccountIds: accountIds,
      revoke: {
        scimTokenIds: scimIds, serviceAccountIds: saIds, serviceAccountTokenIds: saTokenIds, mcpClientIds: mcpIds,
        breakglassGrantIds: breakglassIds, emergencyAccessGrantIds: eaIds,
      },
    });
    expect(res.status).toBe(200);
    const all = { revoked: n, skipped: 0 };
    expect((await res.json()).contained).toEqual({
      accounts: all, scimTokens: all, serviceAccounts: { ...all, alreadyInactive: 0 }, serviceAccountTokens: all, mcpClients: all, breakglassGrants: all, emergencyAccessGrants: all,
    });
    const [left] = await sql<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM service_account_tokens WHERE tenant_id = $1::uuid AND revoked_at IS NULL) AS sa_tokens,
              (SELECT count(*)::int FROM mcp_access_tokens WHERE tenant_id = $1::uuid AND revoked_at IS NULL) AS mcp_access,
              (SELECT count(*)::int FROM mcp_refresh_tokens WHERE tenant_id = $1::uuid AND revoked_at IS NULL) AS mcp_refresh,
              (SELECT count(*)::int FROM emergency_access_grants WHERE owner_id = $2::uuid AND status <> 'REVOKED') AS ea,
              (SELECT count(*)::int FROM accounts WHERE user_id = $2::uuid) AS accounts`,
      tenantId, target,
    );
    expect(left).toEqual({ sa_tokens: 0, mcp_access: 0, mcp_refresh: 0, ea: 0, accounts: 0 });
    const counts = (await auditRows(tenantId)).reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.action]: (acc[r.action] ?? 0) + 1 }), {});
    expect(counts).toMatchObject({
      SCIM_TOKEN_REVOKE: n, SERVICE_ACCOUNT_UPDATE: n, SERVICE_ACCOUNT_TOKEN_REVOKE: n, MCP_CLIENT_UPDATE: n,
      PERSONAL_LOG_ACCESS_REVOKE: n, EMERGENCY_ACCESS_REVOKE: n, TENANT_MEMBER_PASSKEY_REVOKE_ALL: 1,
    });
  });

  it("cell 3: unlinking removes only the named accounts of the target; the other tenant's revoke-all row counts the one filed there", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("MEMBER");
    const bystander = await memberWithRole("MEMBER");
    await alsoMemberElsewhere(target);
    const here = await account(target);
    const there = await account(target, otherTenantId, "saml-jackson");
    const kept = await account(target, tenantId, "github");
    const theirs = await account(bystander);
    const theirsBefore = await rowText("accounts", theirs.id);

    const res = await containAs(owner, target, { unlinkAccountIds: [here.id, there.id, theirs.id] });
    expect((await res.json()).contained).toEqual({ accounts: { revoked: 2, skipped: 1 } });
    const remaining = await sql<{ id: string }>(`SELECT id FROM accounts WHERE user_id = $1::uuid`, target);
    expect(remaining.map((r) => r.id)).toEqual([kept.id]);
    expect(await rowText("accounts", theirs.id)).toBe(theirsBefore);

    const revokeAll = (await auditRows(tenantId)).find((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(revokeAll?.metadata).toMatchObject({ accountsContained: 2, accountsSkipped: 1, unlinkedAccountIdsOmitted: 0 });
    expect((revokeAll?.metadata.unlinkedAccountIds as string[]).sort()).toEqual([here.id, there.id].sort());
    // The other tenant, reached only through the account: one SYSTEM row, its own count.
    const elsewhere = (await auditRows(otherTenantId)).filter((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(elsewhere).toHaveLength(1);
    expect(elsewhere[0]).toMatchObject({
      userId: SYSTEM_ACTOR_ID,
      actorType: "SYSTEM",
      metadata: { targetUserId: target, passkeys: 0, accountsUnlinked: 1, revokedFromTenantId: tenantId },
    });
  });

  it("cell 4: a containment write that fails rolls back everything — passkeys, sessions, tokens, accounts and footholds stay; no audit, no notice, no mail", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const credential = await passkey(target);
    const signedIn = await signedInWith(target, credential);
    const linked = await account(target);
    const scim = await scimToken(target);
    const sa = await serviceAccount(target);
    const saTok = await saToken(sa, target);
    const client = await mcpClient(target);
    const bg = await breakglassGrant(target, owner);
    const grant = await emergencyGrant(target, tenantId, { status: "IDLE", escrow: true });
    const snapshot = async () => ({
      scim: await rowText("scim_tokens", scim),
      sa: await rowText("service_accounts", sa),
      saTok: await rowText("service_account_tokens", saTok.id),
      client: await rowText("mcp_clients", client),
      bg: await rowText("personal_log_access_grants", bg),
      grant: await rowText("emergency_access_grants", grant),
      account: await rowText("accounts", linked.id),
    });
    const before = await snapshot();
    // The last write (the emergency-access grant's UPDATE) fails. NOT VALID
    // skips the existing row at ADD time; the UPDATE re-checks it. No function
    // is created.
    await sql(`ALTER TABLE emergency_access_grants ADD CONSTRAINT containment_atomicity_probe CHECK (id <> '${grant}'::uuid) NOT VALID`);
    let rejection: unknown = null;
    try {
      rejection = await containAs(owner, target, {
        unlinkAccountIds: [linked.id],
        revoke: {
          scimTokenIds: [scim], serviceAccountIds: [sa], serviceAccountTokenIds: [saTok.id], mcpClientIds: [client],
          breakglassGrantIds: [bg], emergencyAccessGrantIds: [grant],
        },
      }).then(() => null, (e: unknown) => e);
    } finally {
      await sql(`ALTER TABLE emergency_access_grants DROP CONSTRAINT IF EXISTS containment_atomicity_probe`);
    }
    // The probe's violation, not some other failure on the way.
    expect(pgErrorCode(rejection)).toBe("23514");

    expect(await exists("webauthn_credentials", credential)).toBe(true);
    expect(await exists("sessions", signedIn.sessionId)).toBe(true);
    expect(await tokenRevoked(signedIn.tokenId)).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(await auditRows(tenantId)).toEqual([]);
    const notices = await sql(`SELECT id FROM notifications WHERE user_id = $1::uuid`, target);
    expect(notices).toEqual([]);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("cell 5: an ADMIN may not revoke a demoted member's break-glass grant (403, unchanged); an OWNER revokes it", async () => {
    const owner = await memberWithRole("OWNER");
    const admin = await memberWithRole("ADMIN");
    // A MEMBER still holding a grant requested before a demotion.
    const target = await memberWithRole("MEMBER");
    const grant = await breakglassGrant(target, owner);
    const before = await rowText("personal_log_access_grants", grant);

    expect((await containAs(admin, target, { revoke: { breakglassGrantIds: [grant] } })).status).toBe(403);
    expect(await rowText("personal_log_access_grants", grant)).toBe(before);

    const res = await containAs(owner, target, { revoke: { breakglassGrantIds: [grant] } });
    expect((await res.json()).contained).toEqual({ breakglassGrants: { revoked: 1, skipped: 0 } });
    expect(await isRevoked("personal_log_access_grants")(grant)).toBe(true);
    const [row] = (await auditRows(tenantId)).filter((r) => r.action === "PERSONAL_LOG_ACCESS_REVOKE");
    expect(row).toMatchObject({ userId: owner, targetId: owner, metadata: { grantId: grant, requesterId: target, revokedById: owner } });
  });

  it("cell 5: emergency access — a not-escrowed and an ACTIVATED grant are revoked, the grantee's request and vault read refused, the other tenant's grant audited there, no grantee mail", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("MEMBER");
    const grantee = await memberWithRole("MEMBER");
    await alsoMemberElsewhere(target);
    const notEscrowed = await emergencyGrant(target, tenantId, { status: "ACCEPTED", grantee });
    const idle = await emergencyGrant(target, tenantId, { status: "IDLE", escrow: true, grantee });
    const activated = await emergencyGrant(target, tenantId, { status: "ACTIVATED", escrow: true, grantee });
    const filedElsewhere = await emergencyGrant(target, otherTenantId, { status: "IDLE", escrow: true, grantee });
    // Another owner's IDLE grant to the same grantee, never contained.
    const control = await emergencyGrant(owner, tenantId, { status: "IDLE", escrow: true, grantee });

    const requestAccess = (id: string) =>
      requestEmergencyAccess(new NextRequest(`http://localhost/api/emergency-access/${id}/request`, { method: "POST" }), { params: Promise.resolve({ id }) });
    // Positive controls: the grantee can request an IDLE grant through this
    // route, and reads the activated grant's vault data.
    mockAuth.mockResolvedValue({ user: { id: grantee } });
    expect((await requestAccess(control)).status).toBe(200);
    const vaultBefore = await readEmergencyVault(new NextRequest(`http://localhost/api/emergency-access/${activated}/vault`), { params: Promise.resolve({ id: activated }) });
    expect(vaultBefore.status).toBe(200);

    const res = await containAs(owner, target, { revoke: { emergencyAccessGrantIds: [notEscrowed, idle, activated, filedElsewhere] } });
    expect((await res.json()).contained).toEqual({ emergencyAccessGrants: { revoked: 4, skipped: 0 } });

    const rows = await sql<{ id: string; status: string; esk: string | null; iv: string | null; tag: string | null; epk: string | null; salt: string | null; revoked: boolean }>(
      `SELECT id, status::text AS status, encrypted_secret_key AS esk, secret_key_iv AS iv, secret_key_auth_tag AS tag,
              owner_ephemeral_public_key AS epk, hkdf_salt AS salt, revoked_at IS NOT NULL AS revoked
         FROM emergency_access_grants WHERE owner_id = $1::uuid`,
      target,
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row).toMatchObject({ status: "REVOKED", esk: null, iv: null, tag: null, epk: null, salt: null, revoked: true });
    }

    mockAuth.mockResolvedValue({ user: { id: grantee } });
    // Found and the grantee's, so refused by the status compare-and-set alone.
    const request = await requestAccess(idle);
    expect(request.status).toBe(400);
    expect(await request.json()).toMatchObject({ error: "INVALID_STATUS" });
    const vaultAfter = await readEmergencyVault(new NextRequest(`http://localhost/api/emergency-access/${activated}/vault`), { params: Promise.resolve({ id: activated }) });
    expect(vaultAfter.status).toBeGreaterThanOrEqual(400);

    const here = (await auditRows(tenantId)).filter((r) => r.action === "EMERGENCY_ACCESS_REVOKE");
    expect(here).toHaveLength(4);
    for (const row of here) expect(row).toMatchObject({ userId: owner, metadata: { ownerId: target, permanent: true } });
    const elsewhere = (await auditRows(otherTenantId)).filter((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(elsewhere).toHaveLength(1);
    expect(elsewhere[0]).toMatchObject({ userId: SYSTEM_ACTOR_ID, metadata: { emergencyAccessGrantsRevoked: 1, revokedFromTenantId: tenantId } });
    // Only the member is mailed (the revoke-all notice), never the grantee.
    const [granteeEmail] = await sql<{ email: string }>(`SELECT email FROM users WHERE id = $1::uuid`, grantee);
    expect(mockSendEmail.mock.calls.map((c) => (c[0] as { to: string }).to)).not.toContain(granteeEmail.email);
  });

  it("cell 5: a JIT approval mints its token with the approver as creator", async () => {
    const creator = await memberWithRole("OWNER");
    const approver = await memberWithRole("OWNER");
    const sa = await serviceAccount(creator);
    const requestId = randomUUID();
    await sql(
      `INSERT INTO access_requests (id, tenant_id, service_account_id, requested_scope, status, requester_user_id, expires_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'vault:status', 'PENDING', $4::uuid, now() + interval '1 hour', now())`,
      requestId, tenantId, sa, creator,
    );
    mockAuth.mockResolvedValue({ user: { id: approver } });
    const res = await approveAccessRequest(
      requestWithSession(await seedSession(ctx, approver, tenantId), `http://localhost/api/tenant/access-requests/${requestId}/approve`),
      { params: Promise.resolve({ id: requestId }) },
    );
    expect(res.status).toBe(200);
    const [row] = await sql<{ created_by_id: string }>(
      `SELECT t.created_by_id FROM service_account_tokens t JOIN access_requests r ON r.granted_token_id = t.id WHERE r.id = $1::uuid`,
      requestId,
    );
    expect(row.created_by_id).toBe(approver);
  });

  // ─── Share links, Sends and audit delivery targets ────────

  it("cell 2 (shares, targets): GET lists the member's live links, Sends and active targets, not the rest, and returns none of the forbidden columns", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    await alsoMemberElsewhere(target);
    const teamEntry = await teamEntryFor(target);

    const live = {
      personal: await share(target),
      team: await share(target, { kind: "team", teamEntry }),
      text: await share(target, { kind: "text" }),
      file: await share(target, { kind: "file" }),
      // Views remain: a limit is not exhaustion.
      nearly: await share(target, { kind: "text", state: "nearly-exhausted" }),
    };
    const excluded = [
      await share(bystander),
      await share(target, { tenant: otherTenantId }),
      await share(target, { state: "revoked" }),
      await share(target, { state: "expired" }),
      await share(target, { kind: "text", state: "exhausted" }),
    ];
    const liveTarget = await deliveryTarget(target, { url: "https://siem.example.com/hec?token=SENTINEL-url-query-7c1f" });
    const undecryptable = await deliveryTarget(target);
    const excludedTargets = [
      await deliveryTarget(target, { active: false }),
      await deliveryTarget(null),
      await deliveryTarget(bystander),
      await deliveryTarget(target, { tenant: otherTenantId }),
    ];

    const { status, text } = await listRaw(owner, target);
    expect(status).toBe(200);
    const body = JSON.parse(text);
    const shares = body.createdFootholds.shareLinks as { id: string; shareType: string; isTeam: boolean; expiresAt: string; createdAt: string }[];
    expect(shares.map((r) => r.id).sort()).toEqual(Object.values(live).sort());
    expect(Object.fromEntries(shares.map((r) => [r.id, [r.shareType, r.isTeam]]))).toEqual({
      [live.personal]: ["ENTRY_SHARE", false],
      [live.team]: ["ENTRY_SHARE", true],
      [live.text]: ["TEXT", false],
      [live.file]: ["FILE", false],
      [live.nearly]: ["TEXT", false],
    });
    for (const id of excluded) expect(text).not.toContain(id);

    const targets = body.createdFootholds.auditDeliveryTargets as { id: string; kind: string; endpoint: string | null }[];
    expect(targets.map((r) => r.id).sort()).toEqual([liveTarget.id, undecryptable.id].sort());
    // The masked destination only; null when the config cannot be decrypted.
    expect(targets.find((r) => r.id === liveTarget.id)).toMatchObject({ kind: "WEBHOOK", endpoint: "https://siem.example.com/hec" });
    expect(targets.find((r) => r.id === undecryptable.id)?.endpoint).toBeNull();
    for (const { id } of excludedTargets) expect(text).not.toContain(id);

    // Nothing of the shares' or targets' content or credentials leaves the server.
    for (const value of [
      SENTINEL.sendName, SENTINEL.encryptedData, SENTINEL.tokenHash, SENTINEL.accessPasswordHash, SENTINEL.sendFilename,
      "SENTINEL-target-secret", "SENTINEL-url-query", "SENTINEL-config", liveTarget.ciphertext,
    ]) {
      expect(text, value).not.toContain(value);
    }
    expect(body.moreFootholds).toEqual({});
  });

  it("cell 3 (shares): only the member's live links in this tenant are revoked, each audited by type; an unselected one stays live and is counted remaining", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    const teamEntry = await teamEntryFor(target);
    const selected = {
      personal: await share(target),
      team: await share(target, { kind: "team", teamEntry }),
      text: await share(target, { kind: "text" }),
      file: await share(target, { kind: "file" }),
    };
    const unselected = await share(target);
    const notLive = {
      bystander: await share(bystander),
      otherTenant: await share(target, { tenant: otherTenantId }),
      revoked: await share(target, { state: "revoked" }),
      expired: await share(target, { state: "expired" }),
      exhausted: await share(target, { state: "exhausted" }),
    };
    const skipped = Object.values(notLive);
    const before = Object.fromEntries(await Promise.all([...skipped, unselected].map(async (id) => [id, await rowText("password_shares", id)] as const)));

    const res = await containAs(owner, target, { revoke: { shareLinkIds: [...Object.values(selected), ...skipped] } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contained).toEqual({ shareLinks: { revoked: 4, skipped: skipped.length } });
    expect(body.remaining.shareLinks).toBe(1);

    for (const id of Object.values(selected)) {
      const [row] = await sql<{ revoked: boolean }>(`SELECT revoked_at IS NOT NULL AS revoked FROM password_shares WHERE id = $1::uuid`, id);
      expect(row.revoked).toBe(true);
    }
    for (const id of [...skipped, unselected]) expect(await rowText("password_shares", id)).toBe(before[id]);

    const rows = (await auditRows(tenantId)).filter((r) => r.action === "SHARE_REVOKE" || r.action === "SEND_REVOKE");
    expect(Object.fromEntries(rows.map((r) => [r.targetId, r.action]))).toEqual({
      [selected.personal]: "SHARE_REVOKE",
      [selected.team]: "SHARE_REVOKE",
      [selected.text]: "SEND_REVOKE",
      [selected.file]: "SEND_REVOKE",
    });
    for (const row of rows) {
      expect(row).toMatchObject({ userId: owner, targetType: "PasswordShare", metadata: { targetUserId: target, revokedById: owner } });
    }
    // The skipped ids have no row at all.
    expect(JSON.stringify(await auditRows(tenantId))).not.toContain(notLive.exhausted);
    const revokeAll = (await auditRows(tenantId)).find((r) => r.action === "TENANT_MEMBER_PASSKEY_REVOKE_ALL");
    expect(revokeAll?.metadata).toMatchObject({ shareLinksContained: 4, shareLinksSkipped: skipped.length });
  });

  it("cell 3 (auditDeliveryTargets): only the member's active targets in this tenant are deactivated and audited; the rest are byte-unchanged", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const bystander = await memberWithRole("ADMIN");
    const live = await deliveryTarget(target, { url: "https://siem.example.com/hec", kind: "SIEM_HEC" });
    const unselected = await deliveryTarget(target);
    const skipped = [
      (await deliveryTarget(bystander)).id,
      (await deliveryTarget(target, { tenant: otherTenantId })).id,
      (await deliveryTarget(target, { active: false })).id,
      (await deliveryTarget(null)).id,
    ];
    const before = Object.fromEntries(await Promise.all([...skipped, unselected.id].map(async (id) => [id, await rowText("audit_delivery_targets", id)] as const)));
    // Two queued deliveries the deactivation parks, one already sent (not counted).
    await sql(
      `INSERT INTO audit_deliveries (id, outbox_id, target_id, tenant_id, status)
       SELECT gen_random_uuid(), gen_random_uuid(), $1::uuid, $2::uuid, s::"AuditDeliveryStatus"
         FROM unnest(ARRAY['PENDING', 'PENDING', 'SENT']) AS s`,
      live.id, tenantId,
    );

    const res = await containAs(owner, target, { revoke: { auditDeliveryTargetIds: [live.id, ...skipped] } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contained).toEqual({ auditDeliveryTargets: { revoked: 1, skipped: skipped.length } });
    expect(body.remaining.auditDeliveryTargets).toBe(1);

    expect((await sql<{ is_active: boolean }>(`SELECT is_active FROM audit_delivery_targets WHERE id = $1::uuid`, live.id))[0].is_active).toBe(false);
    for (const id of [...skipped, unselected.id]) expect(await rowText("audit_delivery_targets", id)).toBe(before[id]);

    const rows = (await auditRows(tenantId)).filter((r) => r.action === "AUDIT_DELIVERY_TARGET_DEACTIVATE");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: owner, metadata: { targetId: live.id, kind: "SIEM_HEC", targetUserId: target, pendingDeliveries: 2 } });
    expect(JSON.stringify(rows[0])).not.toContain("siem.example.com");
  });

  it("cell 3 (cap): 100 live links list whole with no moreFootholds; the 101st is counted in moreFootholds.shareLinks only", async () => {
    const owner = await memberWithRole("OWNER");
    const target = await memberWithRole("ADMIN");
    const n = MEMBER_CONTAINMENT_MAX_IDS;
    const insertLinks = (count: number) =>
      sql(
        `INSERT INTO password_shares (id, tenant_id, token_hash, share_type, entry_type, encrypted_data, data_iv, data_auth_tag, expires_at, created_by_id, master_key_version, created_at)
         SELECT gen_random_uuid(), $1::uuid, 'cap-' || gen_random_uuid(), 'ENTRY_SHARE', 'LOGIN', 'x', repeat('a', 24), repeat('b', 32), now() + interval '1 day', $2::uuid, 1, now()
           FROM generate_series(1, $3::int)`,
        tenantId, target, count,
      );
    await insertLinks(n);

    const exact = JSON.parse((await listRaw(owner, target)).text);
    expect(exact.createdFootholds.shareLinks).toHaveLength(n);
    expect(exact.moreFootholds).toEqual({});

    await insertLinks(1);
    const over = JSON.parse((await listRaw(owner, target)).text);
    expect(over.createdFootholds.shareLinks).toHaveLength(n);
    // The uncapped kinds in the same response carry no key.
    expect(over.moreFootholds).toEqual({ shareLinks: 1 });
  });

  it("migration backfill: run as the NOBYPASSRLS application role, it attributes a JIT token to its approver and leaves a direct mint NULL", async () => {
    const creator = await memberWithRole("OWNER");
    const approver = await memberWithRole("OWNER");
    const sa = await serviceAccount(creator);
    const jit = await saToken(sa, null);
    const direct = await saToken(sa, null);
    await sql(
      `INSERT INTO access_requests (id, tenant_id, service_account_id, requested_scope, status, requester_user_id, approved_by_id, approved_at, granted_token_id, expires_at, created_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'passwords:read', 'APPROVED', $4::uuid, $5::uuid, now(), $6::uuid, now() + interval '1 hour', now())`,
      randomUUID(), tenantId, sa, creator, approver, jit.id,
    );
    const migration = readFileSync(
      join(process.cwd(), "prisma/migrations/20261109162613_service_account_token_creator/migration.sql"),
      "utf8",
    );
    const block = /-- BEGIN BACKFILL service-account-token-creator\n([\s\S]*?)-- END BACKFILL service-account-token-creator/.exec(migration)?.[1];
    expect(block).toBeDefined();

    const pool = createPool({ connectionString: appConnectionString(), max: 1 });
    try {
      const client = await pool.connect();
      try {
        // The subject is an RLS-bound principal: the rows are invisible to it
        // without a bypass, as they are to the RDS migrate role.
        const [principal] = (await client.query<{ bypass: boolean; superuser: boolean }>(
          `SELECT rolbypassrls AS bypass, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
        )).rows;
        expect(principal).toEqual({ bypass: false, superuser: false });
        // Rolled back at the end: the block's table-wide UPDATE never commits
        // to the shared database.
        await client.query("BEGIN");
        try {
          const visible = async () => (await client.query(`SELECT id FROM service_account_tokens WHERE id = $1::uuid`, [jit.id])).rows;
          expect(await visible()).toEqual([]);
          await client.query(block!);

          // The block restored the settings it found (none): no bypass is left
          // behind, and the rows are invisible again. (It restores
          // app.tenant_id to '', which the policies cannot cast, so the read
          // names a tenant — not the token's — the way a tenant context would.)
          const [gucs] = (await client.query<{ rls: string | null; tables: string | null }>(
            `SELECT current_setting('app.bypass_rls', true) AS rls, current_setting('app.bypass_tables', true) AS tables`,
          )).rows;
          expect(gucs).toEqual({ rls: "", tables: "" });
          await client.query(`SELECT set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)`);
          expect(await visible()).toEqual([]);

          // Read the result on the same connection, inside the transaction,
          // under a bypass set here as the block sets its own.
          await client.query(
            `SELECT set_config('app.bypass_rls', 'on', true), set_config('app.bypass_tables', 'service_account_tokens', true),
                    set_config('app.bypass_purpose', 'system_maintenance', true),
                    set_config('app.tenant_id', '00000000-0000-0000-0000-000000000000', true)`,
          );
          const rows = (await client.query<{ id: string; created_by_id: string | null }>(
            `SELECT id, created_by_id FROM service_account_tokens WHERE id = ANY($1::uuid[])`,
            [[jit.id, direct.id]],
          )).rows;
          expect(Object.fromEntries(rows.map((r) => [r.id, r.created_by_id]))).toEqual({ [jit.id]: approver, [direct.id]: null });
        } finally {
          await client.query("ROLLBACK");
        }
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }

    // Nothing committed.
    const [after] = await sql<{ created_by_id: string | null }>(`SELECT created_by_id FROM service_account_tokens WHERE id = $1::uuid`, jit.id);
    expect(after.created_by_id).toBeNull();
  });
});
