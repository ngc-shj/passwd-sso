import type { Prisma, SaDeactivationSource } from "@prisma/client";

/**
 * Which service accounts a request may address
 * (docs/archive/review/team-admin-service-accounts-plan.md C2). The team
 * scope's `tenantId` is always the team row's own tenant (D3), never the
 * session's.
 */
export type ServiceAccountScope =
  | { readonly kind: "tenant"; readonly tenantId: string }
  | { readonly kind: "team"; readonly tenantId: string; readonly teamId: string };

/**
 * The predicates below are the only spelling of "this SA, in this scope" in
 * the service layer and under src/app/api/teams/** (I1). The team scope adds
 * `teamId`, so an SA bound to another team or to none matches nothing and the
 * caller answers 404 (FR3). check-sa-scope-where.mjs keeps every covered call
 * on these helpers.
 */
export function saWhere(scope: ServiceAccountScope, id: string): Prisma.ServiceAccountWhereInput {
  return scope.kind === "team"
    ? { id, tenantId: scope.tenantId, teamId: scope.teamId }
    : { id, tenantId: scope.tenantId };
}

export function saWhereUnique(scope: ServiceAccountScope, id: string): Prisma.ServiceAccountWhereUniqueInput {
  return scope.kind === "team"
    ? { id, tenantId: scope.tenantId, teamId: scope.teamId }
    : { id, tenantId: scope.tenantId };
}

export function saListWhere(scope: ServiceAccountScope): Prisma.ServiceAccountWhereInput {
  return scope.kind === "team"
    ? { tenantId: scope.tenantId, teamId: scope.teamId }
    : { tenantId: scope.tenantId };
}

/** A token on the addressed SA only: a token of another SA answers as missing. */
export function saTokenWhere(
  scope: ServiceAccountScope,
  saId: string,
  tokenId: string,
): Prisma.ServiceAccountTokenWhereInput {
  return { id: tokenId, serviceAccountId: saId, serviceAccount: saWhere(scope, saId) };
}

/**
 * The addressed token while it is still unrevoked: the manual revokers' CAS, so
 * a token another revoker already ended (C9 trigger, departure, containment)
 * keeps its revokedAt and revokedReason and its revocation is not audited twice.
 */
export function saTokenUnrevokedWhere(
  scope: ServiceAccountScope,
  saId: string,
  tokenId: string,
): Prisma.ServiceAccountTokenWhereInput {
  return { ...saTokenWhere(scope, saId, tokenId), revokedAt: null };
}

export function saTokenListWhere(scope: ServiceAccountScope, saId: string): Prisma.ServiceAccountTokenWhereInput {
  return { serviceAccountId: saId, serviceAccount: saWhere(scope, saId) };
}

/** Active SAs of the tenant, the SA being activated excluded (the tenant cap). */
export async function tenantActiveSaCount(
  tx: Pick<Prisma.TransactionClient, "serviceAccount">,
  tenantId: string,
  excludeId?: string,
): Promise<number> {
  return tx.serviceAccount.count({
    where: {
      tenantId,
      isActive: true,
      ...(excludeId === undefined ? {} : { id: { not: excludeId } }),
    },
  });
}

/** Active SAs bound to the team, the SA being activated excluded (the team cap). */
export async function teamActiveSaCount(
  tx: Pick<Prisma.TransactionClient, "serviceAccount">,
  tenantId: string,
  teamId: string,
  excludeId?: string,
): Promise<number> {
  return tx.serviceAccount.count({
    where: {
      tenantId,
      teamId,
      isActive: true,
      ...(excludeId === undefined ? {} : { id: { not: excludeId } }),
    },
  });
}

/**
 * The SA's token slots in use: unrevoked and unexpired, matching the other
 * token caps (an expired token is unusable and holds no slot).
 */
export async function activeTokenCount(
  tx: Pick<Prisma.TransactionClient, "serviceAccountToken">,
  scope: ServiceAccountScope,
  saId: string,
): Promise<number> {
  return tx.serviceAccountToken.count({
    where: { serviceAccountId: saId, serviceAccount: saWhere(scope, saId), revokedAt: null, expiresAt: { gt: new Date() } },
  });
}

export type LockedServiceAccount = {
  id: string;
  is_active: boolean;
  team_id: string | null;
  deactivated_via: SaDeactivationSource | null;
  ecdh_public_key_fingerprint: string | null;
  ecdh_public_key_registered_at: Date | null;
};

const LOCK_MODE = { update: "update", share: "share" } as const;
export type ServiceAccountLockMode = (typeof LOCK_MODE)[keyof typeof LOCK_MODE];

/**
 * The SA row in scope, locked until the transaction ends: FOR UPDATE for a
 * change of the SA itself, FOR SHARE for a write that only depends on it (a
 * grant). Null when the row is missing or out of scope (404).
 */
export async function lockServiceAccount(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  scope: ServiceAccountScope,
  id: string,
  mode: ServiceAccountLockMode,
): Promise<LockedServiceAccount | null> {
  const teamId = scope.kind === "team" ? scope.teamId : null;
  // `teamId IS NULL` only for the tenant scope: the team scope always binds it.
  const rows =
    mode === LOCK_MODE.update
      ? await tx.$queryRaw<LockedServiceAccount[]>`
          SELECT id, is_active, team_id, deactivated_via, ecdh_public_key_fingerprint, ecdh_public_key_registered_at
            FROM service_accounts
           WHERE id = ${id}::uuid AND tenant_id = ${scope.tenantId}::uuid
             AND (${teamId}::uuid IS NULL OR team_id = ${teamId}::uuid)
           FOR UPDATE`
      : await tx.$queryRaw<LockedServiceAccount[]>`
          SELECT id, is_active, team_id, deactivated_via, ecdh_public_key_fingerprint, ecdh_public_key_registered_at
            FROM service_accounts
           WHERE id = ${id}::uuid AND tenant_id = ${scope.tenantId}::uuid
             AND (${teamId}::uuid IS NULL OR team_id = ${teamId}::uuid)
           FOR SHARE`;
  return rows[0] ?? null;
}
