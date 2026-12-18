import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import {
  activeTeamRole,
  hasTeamPermission,
  requireTeamPermission,
} from "@/lib/auth/access/team-auth";
import { logAuditInTx, teamAuditBase } from "@/lib/audit/audit";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { withRequestLog } from "@/lib/http/with-request-log";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE, TEAM_PERMISSION } from "@/lib/constants";
import { withTeamTenantRls } from "@/lib/tenant-context";
import {
  errorResponse,
  handleAuthError,
  notFound,
  rateLimited,
  unauthorized,
} from "@/lib/http/api-response";
import { saGrantWriteLimiter } from "@/lib/security/rate-limiters";

type RouteContext = { params: Promise<{ teamId: string; id: string; grantId: string }> };

const uuidSchema = z.string().uuid();

// DELETE /api/teams/[teamId]/passwords/[id]/sa-grants/[grantId]
// Revoking stops the server serving the grant; an SA that already unwrapped the
// ItemKey keeps it (see the plan's revocation scope).
async function handleDELETE(req: NextRequest, { params }: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }
  const userId = session.user.id;
  const { teamId, id: entryId, grantId } = await params;

  try {
    await requireTeamPermission(userId, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }

  // @stepup id:team-entry-sa-grant-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, userId);
  if (stepUpError) return stepUpError;

  const rl = await saGrantWriteLimiter.check(`rl:team_sa_grant_write:${teamId}:${userId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  if (!uuidSchema.safeParse(entryId).success || !uuidSchema.safeParse(grantId).success) {
    return notFound();
  }

  const result = await withTeamTenantRls(teamId, async (tenantId, tx) => {
    // The actor's authority at the time of the write, not only at the gate.
    const role = await activeTeamRole(tx, teamId, userId);
    if (!role || !hasTeamPermission(role, TEAM_PERMISSION.TEAM_UPDATE)) {
      return { refused: API_ERROR.ACTOR_NOT_PERMITTED } as const;
    }
    // The entry lock first, the order the grant POST takes it: a revoke and a
    // refresh of the same grant serialise instead of one failing mid-write.
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id
        FROM team_password_entries
       WHERE id = ${entryId}::uuid AND team_id = ${teamId}::uuid
       FOR UPDATE
    `;
    if (!locked) return { refused: API_ERROR.NOT_FOUND } as const;

    // Scoped by the entry and the team, not by the grant id alone.
    const grant = await tx.serviceAccountEntryGrant.findFirst({
      where: { id: grantId, entryId, teamId, tenantId },
      select: { id: true, serviceAccountId: true, recipientKeyFingerprint: true },
    });
    if (!grant) return { refused: API_ERROR.NOT_FOUND } as const;

    await tx.serviceAccountEntryGrant.delete({ where: { id: grant.id }, select: { id: true } });
    await logAuditInTx(tx, tenantId, {
      ...teamAuditBase(req, userId, teamId),
      action: AUDIT_ACTION.SA_ENTRY_GRANT_REVOKE,
      targetType: AUDIT_TARGET_TYPE.TEAM_PASSWORD_ENTRY,
      targetId: entryId,
      metadata: {
        grantId: grant.id,
        serviceAccountId: grant.serviceAccountId,
        fingerprint: grant.recipientKeyFingerprint,
      },
    });
    return { refused: null } as const;
  });

  if (result.refused === API_ERROR.NOT_FOUND) return notFound();
  if (result.refused) return errorResponse(result.refused);
  return new NextResponse(null, { status: 204 });
}

export const DELETE = withRequestLog(handleDELETE);
