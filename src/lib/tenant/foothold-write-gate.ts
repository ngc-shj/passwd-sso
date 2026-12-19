import type { NextRequest } from "next/server";
import type { Prisma, TeamRole } from "@prisma/client";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import type { TenantPermission } from "@/lib/auth/access/tenant-permissions";
import { holdsTenantAuthority } from "@/lib/tenant/creator-authority";
import { API_ERROR } from "@/lib/http/api-error-codes";
import {
  UserAuthRevokedError,
  isSessionRowLive,
  lockUsersAuthArtifacts,
} from "@/lib/auth/session/user-auth-serialization";
import { hasTeamPermission } from "@/lib/auth/access/team-permissions";
import { TEAM_PERMISSION } from "@/lib/constants/team/team-permission";
import {
  createLockBudget,
  lockTeamsAgainstRotation,
  withBoundedLockWait,
} from "@/lib/team/team-key-rotation-lock";
import type { LockBudget } from "@/lib/team/team-key-rotation-lock";
import { actorDepartedSinceAdmission, lockTenantRows } from "@/lib/team/tenant-row-lock";
import type { LockedTenantRow } from "@/lib/team/tenant-row-lock";

/**
 * The first statement of a transaction that writes a member foothold (a row
 * carrying a stored creator): serialises the write with the actor's
 * departure, demotion and containment.
 *
 * The actor's tenant row (and every `alsoLock` user's) is locked FOR SHARE in
 * ONE call — a departure or demotion holds FOR UPDATE, so the write either
 * commits first or reads the committed state. The credential lock then orders
 * the write against containment revoking the session, and the session row is
 * re-read under it. `permission: null` requires only a present, active row.
 *
 * Callers take every other user's active state and role from the returned map.
 * MUST run inside an open transaction under the tenant's RLS context, before
 * the route's own advisoryXactLock (docs/archive/review/member-foothold-containment-plan.md C5).
 */
export async function lockFootholdWriter(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw" | "session">,
  req: NextRequest,
  params: {
    tenantId: string;
    actorId: string;
    permission: TenantPermission | null;
    alsoLock?: readonly string[];
    budget?: LockBudget;
  },
): Promise<Map<string, LockedTenantRow>> {
  const rows = await lockFootholdRows(tx, params);
  await lockFootholdCredentials(tx, req, params.actorId);
  return rows;
}

/**
 * The first half of lockFootholdWriter: the actor's (and every `alsoLock`
 * user's) tenant row FOR SHARE in one call, refusing an actor without the
 * authority. Not a gate on its own (foothold-member-set.test.ts): a write it
 * alone precedes holds no credential lock.
 */
export async function lockFootholdRows(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">,
  params: {
    tenantId: string;
    actorId: string;
    permission: TenantPermission | null;
    alsoLock?: readonly string[];
    budget?: LockBudget;
  },
): Promise<Map<string, LockedTenantRow>> {
  const { tenantId, actorId, permission, alsoLock = [], budget } = params;
  const rows = await lockTenantRows(tx, tenantId, [actorId, ...alsoLock], "share", budget);
  const actor = rows.get(actorId);
  if (!holdsTenantAuthority(actor, permission)) {
    throw new TenantAuthError(API_ERROR.FORBIDDEN, 403);
  }
  return rows;
}

/**
 * The second half of lockFootholdWriter: the actor's credential lock, then the
 * session row re-read under it. Takes no row lock, so it runs after every row
 * lock of the transaction (user-auth-serialization.ts). Not a gate on its own.
 */
export async function lockFootholdCredentials(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw" | "session">,
  req: NextRequest,
  actorId: string,
): Promise<void> {
  await lockUsersAuthArtifacts(tx, [actorId], { bounded: true });
  if (!(await isSessionRowLive(tx, req, actorId))) {
    throw new UserAuthRevokedError("session");
  }
}

export const TEAM_SA_WRITER_REFUSAL = {
  TENANT_AUTHORITY: "tenant_authority",
  TEAM_ROLE: "team_role",
  TEAM_KEY: "team_key",
  POLICY_DISABLED: "policy_disabled",
} as const;
export type TeamSaWriterRefusal = (typeof TEAM_SA_WRITER_REFUSAL)[keyof typeof TEAM_SA_WRITER_REFUSAL];

/** lockTeamServiceAccountWriter refused the actor; the route answers 403. */
export class TeamSaWriterRefused extends Error {
  constructor(readonly reason: TeamSaWriterRefusal) {
    super(`team service-account write refused (${reason})`);
    this.name = "TeamSaWriterRefused";
  }
}

/**
 * The first statement of a team-surface service-account write
 * (docs/archive/review/team-admin-service-accounts-plan.md C3). Every row lock
 * comes before the credential lock, so no row read waits while it is held:
 *
 * 1. the actor's tenant row FOR SHARE: present and active (D3);
 * 2. with `requireTeamKey`, the team row against rotation;
 * 3. the actor's active team_members row FOR SHARE: a role holding
 *    TEAM_UPDATE, not a leftover (departed since admission), and with
 *    `requireTeamKey` the current team key (`key_distributed`, as
 *    approveScimPending reads it after the same rotation lock);
 * 4. with `requirePolicy`, the tenant's allow_team_service_account_management
 *    FOR SHARE (a separate row from step 1's tenant_members);
 * 5. lockFootholdCredentials.
 *
 * MUST run inside an open transaction under the team's tenant RLS context,
 * before any advisoryXactLock.
 */
export async function lockTeamServiceAccountWriter(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw" | "session">,
  req: NextRequest,
  params: {
    tenantId: string;
    teamId: string;
    actorId: string;
    requirePolicy: boolean;
    requireTeamKey: boolean;
  },
): Promise<void> {
  const { tenantId, teamId, actorId, requirePolicy, requireTeamKey } = params;
  const budget = createLockBudget();
  const rows = await lockTenantRows(tx, tenantId, [actorId], "share", budget);
  const actor = rows.get(actorId);
  if (!holdsTenantAuthority(actor, null)) {
    throw new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.TENANT_AUTHORITY);
  }

  if (requireTeamKey) await lockTeamsAgainstRotation(tx, [teamId], budget);

  const [member] = await withBoundedLockWait(
    tx,
    () => tx.$queryRaw<{ role: TeamRole; admitted_at: Date | null; created_at: Date; key_distributed: boolean }[]>`
      SELECT role, admitted_at, created_at, key_distributed FROM team_members
       WHERE team_id = ${teamId}::uuid AND user_id = ${actorId}::uuid AND deactivated_at IS NULL
       FOR SHARE`,
    { budget },
  );
  if (
    !member ||
    !hasTeamPermission(member.role, TEAM_PERMISSION.TEAM_UPDATE) ||
    actorDepartedSinceAdmission(actor, member.admitted_at ?? member.created_at)
  ) {
    throw new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.TEAM_ROLE);
  }
  if (requireTeamKey && !member.key_distributed) {
    throw new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.TEAM_KEY);
  }

  if (requirePolicy) {
    const [tenant] = await withBoundedLockWait(
      tx,
      () => tx.$queryRaw<{ allow_team_service_account_management: boolean }[]>`
        SELECT allow_team_service_account_management FROM tenants WHERE id = ${tenantId}::uuid FOR SHARE`,
      { budget },
    );
    if (tenant?.allow_team_service_account_management !== true) {
      throw new TeamSaWriterRefused(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED);
    }
  }

  await lockFootholdCredentials(tx, req, actorId);
}
