/**
 * Service-account lifecycle for the tenant and the team surface
 * (docs/archive/review/team-admin-service-accounts-plan.md, C2/C3/C5/C8).
 *
 * Shared: the pure helpers (transition classification, footprint, caps, token
 * minting) and the reads. Not shared: the writes. Each lives in a per-scope,
 * per-operation function whose first statement is its scope's lock —
 * lockFootholdWriter (or none, for the cells C8 leaves unlocked) on the tenant
 * surface, lockTeamServiceAccountWriter on the team surface — because
 * foothold-member-set.test.ts looks for the lock in the write's own lexical
 * function chain. Every predicate comes from service-account-scope.ts (I1,
 * check-sa-scope-where.mjs).
 *
 * The routes own authentication, step-up and the response; refusals are thrown
 * as ServiceAccountRefusal and mapped by serviceAccountWriteErrorResponse.
 */
import type { NextRequest } from "next/server";
import { randomBytes } from "node:crypto";
import type { Prisma, SaDeactivationSource } from "@prisma/client";
import { hashToken } from "@/lib/crypto/crypto-server";
import { logAuditInTx, teamAuditBase, tenantAuditBase } from "@/lib/audit/audit";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { API_ERROR } from "@/lib/http/api-error-codes";
import type { ApiErrorCode } from "@/lib/http/api-error-codes";
import {
  MAX_SA_TOKENS_PER_ACCOUNT,
  MAX_SERVICE_ACCOUNTS_PER_TEAM,
  MAX_SERVICE_ACCOUNTS_PER_TENANT,
  SA_TOKEN_PREFIX,
} from "@/lib/constants/auth/service-account";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { MS_PER_DAY } from "@/lib/constants/time";
import { advisoryXactLock } from "@/lib/tenant-rls";
import { lockFootholdWriter, lockTeamServiceAccountWriter } from "@/lib/tenant/foothold-write-gate";
import { saTokenCreatorAuthorizedOf, saTokenCreatorVerdicts } from "@/lib/tenant/sa-token-creator-authority";
import { classifySaGrant, SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";
import {
  activeTokenCount,
  lockServiceAccount,
  saListWhere,
  saTokenListWhere,
  saTokenWhere,
  saTokenUnrevokedWhere,
  saWhere,
  saWhereUnique,
  teamActiveSaCount,
  tenantActiveSaCount,
} from "@/lib/services/service-account-scope";
import type { LockedServiceAccount, ServiceAccountScope } from "@/lib/services/service-account-scope";

type Tx = Prisma.TransactionClient;
type TenantScope = Extract<ServiceAccountScope, { kind: "tenant" }>;
type TeamScope = Extract<ServiceAccountScope, { kind: "team" }>;

// ─── Refusals ─────────────────────────────────────────────

/** A lifecycle refusal raised inside the write transaction; the route answers `code`. */
export class ServiceAccountRefusal extends Error {
  constructor(readonly code: ApiErrorCode) {
    super(`service-account write refused (${code})`);
    this.name = "ServiceAccountRefusal";
  }
}

// ─── Transition classification (C5) ───────────────────────

export const SA_UPDATE_KIND = {
  EDIT: "edit",
  DEACTIVATE: "deactivate",
  REACTIVATE: "reactivate",
} as const;
export type SaUpdateKind = (typeof SA_UPDATE_KIND)[keyof typeof SA_UPDATE_KIND];

export type SaUpdateInput = {
  name?: string;
  description?: string | null;
  isActive?: boolean;
};

type SaUpdateState = { isActive: boolean; name: string; description: string | null };

/**
 * The PUT's class by transition: inactive→active reactivates; active→inactive
 * with name and description unchanged deactivates; anything else (an
 * active→inactive that also renames included) is an edit.
 */
export function classifySaUpdate(current: SaUpdateState, input: SaUpdateInput): SaUpdateKind {
  if (!current.isActive && input.isActive === true) return SA_UPDATE_KIND.REACTIVATE;
  const unchanged =
    (input.name === undefined || input.name === current.name) &&
    (input.description === undefined || input.description === current.description);
  if (current.isActive && input.isActive === false && unchanged) return SA_UPDATE_KIND.DEACTIVATE;
  return SA_UPDATE_KIND.EDIT;
}

/**
 * The deactivation source a PUT writes, or undefined to leave the column alone.
 * Only an active→inactive transition stamps its surface. A tenant
 * `isActive: false` on an already-inactive SA also stamps TENANT when that is
 * a stricter move (NULL or TEAM; CONTAINMENT is stricter still and the trigger
 * refuses leaving it), so a tenant admin can stop the team surface from
 * reactivating a team-deactivated SA.
 */
export function deactivationSourceOf(
  surface: ServiceAccountScope["kind"],
  current: { isActive: boolean; deactivatedVia: SaDeactivationSource | null },
  input: SaUpdateInput,
): SaDeactivationSource | undefined {
  if (input.isActive !== false) return undefined;
  if (current.isActive) return surface === "team" ? "TEAM" : "TENANT";
  if (surface === "tenant" && (current.deactivatedVia === null || current.deactivatedVia === "TEAM")) {
    return "TENANT";
  }
  return undefined;
}

function updateDataOf(input: SaUpdateInput, deactivatedVia: SaDeactivationSource | undefined) {
  return {
    ...(input.name !== undefined && { name: input.name }),
    ...(input.description !== undefined && { description: input.description }),
    ...(input.isActive !== undefined && { isActive: input.isActive }),
    ...(deactivatedVia !== undefined && { deactivatedVia }),
  };
}

// ─── Tenant footprint (D1) ────────────────────────────────

/**
 * The rows that make an SA tenant-owned: any TENANT token (revoked or expired
 * included) and any access request, in any status. The list's
 * `hasTenantFootprint` and the team refusal both count with this select.
 */
const TENANT_FOOTPRINT_COUNT = {
  tokens: { where: { issuedVia: "TENANT" } },
  accessRequests: true,
  selfServiceAccessRequests: true,
} as const;

type FootprintCounts = { tokens: number; accessRequests: number; selfServiceAccessRequests: number };

export function hasTenantFootprint(counts: FootprintCounts): boolean {
  return counts.tokens > 0 || counts.accessRequests > 0 || counts.selfServiceAccessRequests > 0;
}

/** Read under lockServiceAccount(…, "update"): token and request inserts take FOR KEY SHARE on the SA row. */
async function lockedTenantFootprint(tx: Tx, scope: ServiceAccountScope, id: string): Promise<boolean> {
  const row = await tx.serviceAccount.findFirst({
    where: saWhere(scope, id),
    select: { _count: { select: TENANT_FOOTPRINT_COUNT } },
  });
  return row !== null && hasTenantFootprint(row._count);
}

// ─── Caps (FR5) ───────────────────────────────────────────

export function teamCapLockKey(teamId: string): string {
  return `team-sa-cap:${teamId}`;
}

/**
 * The caps on an SA becoming active (create, reactivate): the tenant key
 * first, then the team key, counted with the SA itself excluded. Runs after
 * the scope's lock (no advisory lock before it).
 */
async function assertActivationCaps(tx: Tx, tenantId: string, teamId: string | null, excludeId?: string) {
  await advisoryXactLock(tx, tenantId);
  if (teamId !== null) await advisoryXactLock(tx, teamCapLockKey(teamId));
  if ((await tenantActiveSaCount(tx, tenantId, excludeId)) >= MAX_SERVICE_ACCOUNTS_PER_TENANT) {
    throw new ServiceAccountRefusal(API_ERROR.SA_LIMIT_EXCEEDED);
  }
  if (teamId !== null && (await teamActiveSaCount(tx, tenantId, teamId, excludeId)) >= MAX_SERVICE_ACCOUNTS_PER_TEAM) {
    throw new ServiceAccountRefusal(API_ERROR.SA_LIMIT_EXCEEDED);
  }
}

/** Token slots: serialised per SA (shared with JIT approve) and counted unrevoked + unexpired. */
async function assertTokenSlot(tx: Tx, scope: ServiceAccountScope, saId: string) {
  await advisoryXactLock(tx, saId);
  if ((await activeTokenCount(tx, scope, saId)) >= MAX_SA_TOKENS_PER_ACCOUNT) {
    throw new ServiceAccountRefusal(API_ERROR.SA_TOKEN_LIMIT_EXCEEDED);
  }
}

// ─── Tokens ───────────────────────────────────────────────

export type MintedSaToken = { plaintext: string; prefix: string; digest: string };

/** A new token: the plaintext (returned once), its display prefix and the stored digest. */
export function mintSaToken(): MintedSaToken {
  const plaintext = SA_TOKEN_PREFIX + randomBytes(32).toString("hex");
  return { plaintext, prefix: plaintext.slice(0, 7), digest: hashToken(plaintext) };
}

/** The requested expiry, clamped by the tenant's saTokenMaxExpiryDays. */
export function clampTokenExpiry(requested: Date, maxExpiryDays: number | null | undefined, now = Date.now()): Date {
  if (maxExpiryDays == null) return requested;
  const max = new Date(now + maxExpiryDays * MS_PER_DAY);
  return requested > max ? max : requested;
}

export type SaTokenCreateValues = {
  name: string;
  scope: readonly string[];
  expiresAt: Date;
  minted: MintedSaToken;
};

// ─── Reads ────────────────────────────────────────────────

/** The 404 pre-read: the SA in scope, with what the routes decide on before the transaction. */
export async function findServiceAccountInScope(tx: Tx, scope: ServiceAccountScope, id: string) {
  return tx.serviceAccount.findFirst({
    where: saWhere(scope, id),
    select: {
      id: true,
      name: true,
      description: true,
      isActive: true,
      teamId: true,
      deactivatedVia: true,
      tenant: { select: { saTokenMaxExpiryDays: true } },
    },
  });
}

/** The SA's token in scope: a token of another SA answers null. */
export async function findServiceAccountTokenInScope(
  tx: Tx,
  scope: ServiceAccountScope,
  saId: string,
  tokenId: string,
) {
  return tx.serviceAccountToken.findFirst({
    where: saTokenWhere(scope, saId, tokenId),
    select: { id: true, revokedAt: true },
  });
}

/** The token list with each token's creator verdict (C4); no creator identity or hash. */
export async function listServiceAccountTokens(tx: Tx, scope: ServiceAccountScope, saId: string) {
  const rows = await tx.serviceAccountToken.findMany({
    where: saTokenListWhere(scope, saId),
    select: {
      id: true,
      name: true,
      scope: true,
      prefix: true,
      expiresAt: true,
      createdAt: true,
      revokedAt: true,
      lastUsedAt: true,
      revokedReason: true,
      issuedVia: true,
      createdById: true,
      creatorUnrecorded: true,
      serviceAccount: { select: { teamId: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  const verdicts = await saTokenCreatorVerdicts(tx, scope.tenantId, rows);
  // The creator and the adjudicator's inputs stay server-side; a legacy
  // (pre-recording) NULL creator answers null.
  return rows.map(({ createdById: _createdById, creatorUnrecorded: _creatorUnrecorded, serviceAccount: _sa, ...rest }) => ({
    ...rest,
    creatorAuthorized: saTokenCreatorAuthorizedOf(verdicts.get(rest.id)),
  }));
}

/** Each listed SA's footprint, read with the select the team refusal counts with. */
async function tenantFootprintById(tx: Tx, scope: ServiceAccountScope): Promise<Map<string, boolean>> {
  const rows = await tx.serviceAccount.findMany({
    where: saListWhere(scope),
    select: { id: true, _count: { select: TENANT_FOOTPRINT_COUNT } },
  });
  return new Map(rows.map((r) => [r.id, hasTenantFootprint(r._count)]));
}

/** The team `manage` list (C6), the creator id left for the route to hydrate. */
export async function listTeamServiceAccounts(tx: Tx, scope: TeamScope) {
  const rows = await tx.serviceAccount.findMany({
    where: saListWhere(scope),
    select: {
      id: true,
      name: true,
      description: true,
      isActive: true,
      createdAt: true,
      createdById: true,
      deactivatedVia: true,
      _count: { select: { tokens: { where: { revokedAt: null } } } },
    },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const footprint = await tenantFootprintById(tx, scope);
  return rows.map(({ _count, ...rest }) => ({
    ...rest,
    tokenCount: _count.tokens,
    hasTenantFootprint: footprint.get(rest.id) ?? false,
  }));
}

/** The team view (C6), the creator id left for the route to hydrate. Null when out of scope. */
export async function getTeamServiceAccount(tx: Tx, scope: TeamScope, id: string) {
  const account = await tx.serviceAccount.findFirst({
    where: saWhere(scope, id),
    select: {
      id: true,
      name: true,
      description: true,
      isActive: true,
      createdAt: true,
      createdById: true,
      ecdhPublicKey: true,
      ecdhPublicKeyFingerprint: true,
      ecdhPublicKeyRegisteredAt: true,
      deactivatedVia: true,
      _count: { select: TENANT_FOOTPRINT_COUNT },
    },
  });
  if (!account) return null;
  const { _count, ...rest } = account;
  return {
    ...rest,
    resumableGrantCount: await resumableGrantCount(tx, account),
    hasTenantFootprint: hasTenantFootprint(_count),
  };
}

/**
 * Grants that would be served were the account active — what the reactivation
 * confirmation tells the admin resumes.
 */
export async function resumableGrantCount(
  tx: Tx,
  account: { id: string; ecdhPublicKeyFingerprint: string | null },
): Promise<number> {
  const grants = await tx.serviceAccountEntryGrant.findMany({
    where: { serviceAccountId: account.id },
    select: {
      itemKeyId: true,
      recipientKeyFingerprint: true,
      invalidatedAt: true,
      invalidatedReason: true,
      entry: { select: { itemKeyId: true, deletedAt: true } },
    },
  });
  return grants.filter(
    (g) =>
      classifySaGrant(g, g.entry, {
        isActive: true,
        ecdhPublicKeyFingerprint: account.ecdhPublicKeyFingerprint,
      }).status === SA_GRANT_STATUS.LIVE,
  ).length;
}

// ─── Public key: shared lock and count ────────────────────

type LockedKeyRows = { account: LockedServiceAccount; liveGrants: number };

/**
 * The account row FOR UPDATE and the grants this change is about to
 * invalidate. The account lock makes a concurrent grant write (which holds it
 * FOR SHARE) either commit before this change or wait for it. The grant locks
 * do the same for a concurrent rekey, whose trigger invalidates these grants
 * without touching the account row: it either commits first (and its grant is
 * no longer counted here) or waits, so the count is what this change moved.
 */
async function lockKeyRows(tx: Tx, scope: ServiceAccountScope, id: string): Promise<LockedKeyRows> {
  const account = await lockServiceAccount(tx, scope, id, "update");
  if (!account) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  const live = await tx.$queryRaw<{ id: string }[]>`
    SELECT id
      FROM service_account_entry_grants
     WHERE service_account_id = ${id}::uuid AND invalidated_at IS NULL
     FOR UPDATE
  `;
  return { account, liveGrants: live.length };
}

/** Grants the trigger moved from not-invalidated to invalidated in this tx. */
async function movedGrantCount(tx: Tx, id: string, before: number): Promise<number> {
  const after = await tx.serviceAccountEntryGrant.count({
    where: { serviceAccountId: id, invalidatedAt: null },
  });
  return before - after;
}

export type PublicKeyValues = { canonical: string; fingerprint: string };
export type RegisteredPublicKey = { fingerprint: string; registeredAt: Date };

/** Re-registering the key already registered changes nothing. */
function alreadyRegistered(account: LockedServiceAccount, fingerprint: string): RegisteredPublicKey | null {
  return account.ecdh_public_key_fingerprint === fingerprint && account.ecdh_public_key_registered_at !== null
    ? { fingerprint, registeredAt: account.ecdh_public_key_registered_at }
    : null;
}

/** The locked row of a PUT, read again under lockServiceAccount(…, "update") for re-classification. */
async function lockedUpdateState(tx: Tx, scope: ServiceAccountScope, id: string) {
  const locked = await lockServiceAccount(tx, scope, id, "update");
  if (!locked) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  const row = await tx.serviceAccount.findFirst({
    where: saWhere(scope, id),
    select: { name: true, description: true },
  });
  if (!row) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  return { locked, state: { isActive: locked.is_active, name: row.name, description: row.description } };
}

// ═══ Tenant surface ═══════════════════════════════════════

export type TenantWriteContext = { req: NextRequest; scope: TenantScope; actorId: string };

/** C8 create: lockFootholdWriter, both caps (the team cap when bound), the team in this tenant. */
export async function tenantCreateServiceAccount(
  tx: Tx,
  ctx: TenantWriteContext,
  input: { name: string; description?: string; teamId?: string },
) {
  await lockFootholdWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    actorId: ctx.actorId,
    permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
  });
  const teamId = input.teamId ?? null;
  await assertActivationCaps(tx, ctx.scope.tenantId, teamId);
  // A team of another tenant (or none) is not a binding target: grant
  // eligibility is decided by this binding.
  if (teamId !== null) {
    const team = await tx.team.findFirst({
      where: { id: teamId, tenantId: ctx.scope.tenantId },
      select: { id: true },
    });
    if (!team) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  }
  return tx.serviceAccount.create({
    data: {
      tenantId: ctx.scope.tenantId,
      name: input.name,
      description: input.description ?? null,
      teamId,
      createdById: ctx.actorId,
    },
    select: {
      id: true,
      name: true,
      description: true,
      identityType: true,
      isActive: true,
      teamId: true,
      deactivatedVia: true,
      createdAt: true,
      updatedAt: true,
      createdById: true,
    },
  });
}

/**
 * C8 edit / deactivate / reactivate, one PUT. `expected` is the class the
 * route read before the transaction. The lock is taken when the body has
 * `isActive: true` (re-activation undoes a containment; deactivating stays
 * ungated, as before). Under the row lock the class is read again and a
 * change refuses with SA_STATE_CHANGED.
 */
export async function tenantUpdateServiceAccount(
  tx: Tx,
  ctx: TenantWriteContext,
  id: string,
  input: SaUpdateInput,
  expected: SaUpdateKind,
) {
  if (input.isActive === true) {
    await lockFootholdWriter(tx, ctx.req, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.actorId,
      permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
    });
  }
  const { locked, state } = await lockedUpdateState(tx, ctx.scope, id);
  if (classifySaUpdate(state, input) !== expected) {
    throw new ServiceAccountRefusal(API_ERROR.SA_STATE_CHANGED);
  }
  if (expected === SA_UPDATE_KIND.REACTIVATE) {
    await assertActivationCaps(tx, ctx.scope.tenantId, locked.team_id, id);
  }
  const deactivatedVia = deactivationSourceOf(
    "tenant",
    { isActive: locked.is_active, deactivatedVia: locked.deactivated_via },
    input,
  );
  return tx.serviceAccount.update({
    where: saWhereUnique(ctx.scope, id),
    data: updateDataOf(input, deactivatedVia),
    select: {
      id: true,
      name: true,
      description: true,
      identityType: true,
      isActive: true,
      teamId: true,
      deactivatedVia: true,
      createdAt: true,
      updatedAt: true,
      createdById: true,
    },
  });
}

/** C8 delete (unlocked): the cascade removes tokens and access requests. */
export async function tenantDeleteServiceAccount(tx: Tx, scope: TenantScope, id: string): Promise<void> {
  // A row deleted since the route's pre-read is a 404, not a P2025 500, and
  // writes no delete audit row.
  const { count } = await tx.serviceAccount.deleteMany({ where: saWhere(scope, id) });
  if (count === 0) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
}

/** C8 token create: lockFootholdWriter, then the token slot. */
export async function tenantCreateServiceAccountToken(
  tx: Tx,
  ctx: TenantWriteContext,
  saId: string,
  values: SaTokenCreateValues,
) {
  await lockFootholdWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    actorId: ctx.actorId,
    permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
  });
  await assertTokenSlot(tx, ctx.scope, saId);
  return tx.serviceAccountToken.create({
    data: {
      serviceAccountId: saId,
      tenantId: ctx.scope.tenantId,
      tokenHash: values.minted.digest,
      prefix: values.minted.prefix,
      name: values.name,
      scope: values.scope.join(","),
      expiresAt: values.expiresAt,
      createdById: ctx.actorId,
      issuedVia: "TENANT",
    },
    select: {
      id: true,
      name: true,
      scope: true,
      prefix: true,
      expiresAt: true,
      createdAt: true,
    },
  });
}

/**
 * C8 token revoke (unlocked): only sets revokedAt; the route audits after it.
 * A CAS on revokedAt: an earlier revocation (C9 trigger, departure,
 * containment) keeps its time and reason, and of two concurrent revokes one
 * wins. The loser, or a token that is gone, is refused as already revoked.
 */
export async function tenantRevokeServiceAccountToken(tx: Tx, scope: TenantScope, saId: string, tokenId: string) {
  const { count } = await tx.serviceAccountToken.updateMany({
    where: saTokenUnrevokedWhere(scope, saId, tokenId),
    data: { revokedAt: new Date(), revokedReason: "MANUAL" },
  });
  if (count === 0) throw new ServiceAccountRefusal(API_ERROR.SA_TOKEN_ALREADY_REVOKED);
}

/**
 * C8 key put: registering a key decides where grants get wrapped, so it is
 * serialised with the actor's departure and containment like any other
 * foothold write. Audited in the transaction.
 */
export async function tenantRegisterServiceAccountPublicKey(
  tx: Tx,
  ctx: TenantWriteContext,
  id: string,
  key: PublicKeyValues,
): Promise<RegisteredPublicKey> {
  await lockFootholdWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    actorId: ctx.actorId,
    permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
  });
  const { account, liveGrants } = await lockKeyRows(tx, ctx.scope, id);
  const unchanged = alreadyRegistered(account, key.fingerprint);
  if (unchanged) return unchanged;

  const registeredAt = new Date();
  await tx.serviceAccount.update({
    where: saWhereUnique(ctx.scope, id),
    data: { ecdhPublicKey: key.canonical, ecdhPublicKeyFingerprint: key.fingerprint, ecdhPublicKeyRegisteredAt: registeredAt },
    select: { id: true },
  });
  const invalidatedGrantCount = await movedGrantCount(tx, id, liveGrants);
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...tenantAuditBase(ctx.req, ctx.actorId, ctx.scope.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_KEY_REGISTER,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
    metadata: { fingerprint: key.fingerprint, invalidatedGrantCount },
  });
  return { fingerprint: key.fingerprint, registeredAt };
}

/** C8 key delete (unlocked): only removes the key, which invalidates its grants. Audited in the transaction. */
export async function tenantClearServiceAccountPublicKey(tx: Tx, ctx: TenantWriteContext, id: string): Promise<void> {
  const { account, liveGrants } = await lockKeyRows(tx, ctx.scope, id);
  const previous = account.ecdh_public_key_fingerprint;
  if (previous === null) return;

  await tx.serviceAccount.update({
    where: saWhereUnique(ctx.scope, id),
    data: { ecdhPublicKey: null, ecdhPublicKeyFingerprint: null, ecdhPublicKeyRegisteredAt: null },
    select: { id: true },
  });
  const invalidatedGrantCount = await movedGrantCount(tx, id, liveGrants);
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...tenantAuditBase(ctx.req, ctx.actorId, ctx.scope.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_KEY_CLEAR,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
    metadata: { fingerprint: previous, invalidatedGrantCount },
  });
}

// ═══ Team surface ═════════════════════════════════════════

export type TeamWriteContext = { req: NextRequest; scope: TeamScope; actorId: string };

function teamAudit(ctx: TeamWriteContext) {
  return teamAuditBase(ctx.req, ctx.actorId, ctx.scope.teamId);
}

/** C8 create: C3 with the policy, both caps, bound to the addressed team (I2). Audited in the transaction. */
export async function teamCreateServiceAccount(
  tx: Tx,
  ctx: TeamWriteContext,
  input: { name: string; description?: string },
) {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: true,
    requireTeamKey: false,
  });
  await assertActivationCaps(tx, ctx.scope.tenantId, ctx.scope.teamId);
  const sa = await tx.serviceAccount.create({
    data: {
      tenantId: ctx.scope.tenantId,
      teamId: ctx.scope.teamId,
      name: input.name,
      description: input.description ?? null,
      createdById: ctx.actorId,
    },
    select: {
      id: true,
      name: true,
      description: true,
      identityType: true,
      isActive: true,
      teamId: true,
      deactivatedVia: true,
      createdAt: true,
      updatedAt: true,
      createdById: true,
    },
  });
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_CREATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: sa.id,
    metadata: { name: input.name, teamId: ctx.scope.teamId },
  });
  return sa;
}

/**
 * C8 edit / deactivate / reactivate, one PUT. Only a pure deactivation runs
 * without the policy (FR6). Under the row lock the class is read again (409
 * SA_STATE_CHANGED on a change). Reactivation also needs no tenant footprint
 * (D1) and a team-surface deactivation (D5), then both caps.
 */
export async function teamUpdateServiceAccount(
  tx: Tx,
  ctx: TeamWriteContext,
  id: string,
  input: SaUpdateInput,
  expected: SaUpdateKind,
) {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: expected !== SA_UPDATE_KIND.DEACTIVATE,
    requireTeamKey: false,
  });
  const { locked, state } = await lockedUpdateState(tx, ctx.scope, id);
  if (classifySaUpdate(state, input) !== expected) {
    throw new ServiceAccountRefusal(API_ERROR.SA_STATE_CHANGED);
  }
  if (expected === SA_UPDATE_KIND.REACTIVATE) {
    if (await lockedTenantFootprint(tx, ctx.scope, id)) {
      throw new ServiceAccountRefusal(API_ERROR.SA_TENANT_FOOTPRINT);
    }
    if (locked.deactivated_via !== "TEAM") {
      throw new ServiceAccountRefusal(API_ERROR.SA_TENANT_DEACTIVATED);
    }
    await assertActivationCaps(tx, ctx.scope.tenantId, ctx.scope.teamId, id);
  }
  const deactivatedVia = deactivationSourceOf(
    "team",
    { isActive: locked.is_active, deactivatedVia: locked.deactivated_via },
    input,
  );
  const sa = await tx.serviceAccount.update({
    where: saWhereUnique(ctx.scope, id),
    data: updateDataOf(input, deactivatedVia),
    select: {
      id: true,
      name: true,
      description: true,
      identityType: true,
      isActive: true,
      teamId: true,
      deactivatedVia: true,
      createdAt: true,
      updatedAt: true,
      createdById: true,
    },
  });
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_UPDATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
    metadata: { ...input },
  });
  return sa;
}

/** C8 delete: C3 with the policy; refused while the SA has a tenant footprint (D1). */
export async function teamDeleteServiceAccount(tx: Tx, ctx: TeamWriteContext, id: string): Promise<void> {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: true,
    requireTeamKey: false,
  });
  if (!(await lockServiceAccount(tx, ctx.scope, id, "update"))) {
    throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  }
  if (await lockedTenantFootprint(tx, ctx.scope, id)) {
    throw new ServiceAccountRefusal(API_ERROR.SA_TENANT_FOOTPRINT);
  }
  await tx.serviceAccount.delete({ where: saWhereUnique(ctx.scope, id), select: { id: true } });
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_DELETE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
  });
}

/**
 * C8 token create: C3 with the policy; the SA FOR SHARE (still bound to the
 * team and active), then the token slot. Issued as TEAM (C4).
 */
export async function teamCreateServiceAccountToken(
  tx: Tx,
  ctx: TeamWriteContext,
  saId: string,
  values: SaTokenCreateValues,
) {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: true,
    requireTeamKey: false,
  });
  const account = await lockServiceAccount(tx, ctx.scope, saId, "share");
  if (!account) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  if (!account.is_active) throw new ServiceAccountRefusal(API_ERROR.SA_INACTIVE);
  await assertTokenSlot(tx, ctx.scope, saId);
  const scope = values.scope.join(",");
  const token = await tx.serviceAccountToken.create({
    data: {
      serviceAccountId: saId,
      tenantId: ctx.scope.tenantId,
      tokenHash: values.minted.digest,
      prefix: values.minted.prefix,
      name: values.name,
      scope,
      expiresAt: values.expiresAt,
      createdById: ctx.actorId,
      issuedVia: "TEAM",
    },
    select: {
      id: true,
      name: true,
      scope: true,
      prefix: true,
      expiresAt: true,
      createdAt: true,
    },
  });
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_CREATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT_TOKEN,
    targetId: token.id,
    metadata: { serviceAccountId: saId, name: values.name, scope },
  });
  return token;
}

/** C8 token revoke: C3 without the policy (containment stays open, D4). */
export async function teamRevokeServiceAccountToken(
  tx: Tx,
  ctx: TeamWriteContext,
  saId: string,
  tokenId: string,
): Promise<void> {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: false,
    requireTeamKey: false,
  });
  const token = await findServiceAccountTokenInScope(tx, ctx.scope, saId, tokenId);
  if (!token) throw new ServiceAccountRefusal(API_ERROR.NOT_FOUND);
  if (token.revokedAt) throw new ServiceAccountRefusal(API_ERROR.SA_TOKEN_ALREADY_REVOKED);
  // The same CAS as the tenant revoke: audited only when this call ended the token.
  const { count } = await tx.serviceAccountToken.updateMany({
    where: saTokenUnrevokedWhere(ctx.scope, saId, tokenId),
    data: { revokedAt: new Date(), revokedReason: "MANUAL" },
  });
  if (count === 0) throw new ServiceAccountRefusal(API_ERROR.SA_TOKEN_ALREADY_REVOKED);
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_REVOKE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT_TOKEN,
    targetId: tokenId,
    metadata: { serviceAccountId: saId },
  });
}

/** C8 key put: C3 with the policy and the current team key (D2). */
export async function teamRegisterServiceAccountPublicKey(
  tx: Tx,
  ctx: TeamWriteContext,
  id: string,
  key: PublicKeyValues,
): Promise<RegisteredPublicKey> {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: true,
    requireTeamKey: true,
  });
  const { account, liveGrants } = await lockKeyRows(tx, ctx.scope, id);
  const unchanged = alreadyRegistered(account, key.fingerprint);
  if (unchanged) return unchanged;

  const registeredAt = new Date();
  await tx.serviceAccount.update({
    where: saWhereUnique(ctx.scope, id),
    data: { ecdhPublicKey: key.canonical, ecdhPublicKeyFingerprint: key.fingerprint, ecdhPublicKeyRegisteredAt: registeredAt },
    select: { id: true },
  });
  const invalidatedGrantCount = await movedGrantCount(tx, id, liveGrants);
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_KEY_REGISTER,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
    metadata: { fingerprint: key.fingerprint, invalidatedGrantCount },
  });
  return { fingerprint: key.fingerprint, registeredAt };
}

/** C8 key delete: C3 with the policy and the current team key (D2). */
export async function teamClearServiceAccountPublicKey(tx: Tx, ctx: TeamWriteContext, id: string): Promise<void> {
  await lockTeamServiceAccountWriter(tx, ctx.req, {
    tenantId: ctx.scope.tenantId,
    teamId: ctx.scope.teamId,
    actorId: ctx.actorId,
    requirePolicy: true,
    requireTeamKey: true,
  });
  const { account, liveGrants } = await lockKeyRows(tx, ctx.scope, id);
  const previous = account.ecdh_public_key_fingerprint;
  if (previous === null) return;

  await tx.serviceAccount.update({
    where: saWhereUnique(ctx.scope, id),
    data: { ecdhPublicKey: null, ecdhPublicKeyFingerprint: null, ecdhPublicKeyRegisteredAt: null },
    select: { id: true },
  });
  const invalidatedGrantCount = await movedGrantCount(tx, id, liveGrants);
  await logAuditInTx(tx, ctx.scope.tenantId, {
    ...teamAudit(ctx),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_KEY_CLEAR,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
    metadata: { fingerprint: previous, invalidatedGrantCount },
  });
}
