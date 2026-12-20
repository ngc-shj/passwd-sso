import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse, handleAuthError, notFound, unauthorized } from "@/lib/http/api-response";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { resolveTeamServiceAccountScope } from "@/lib/team/team-service-account-scope";
import {
  findServiceAccountInScope,
  findServiceAccountTokenInScope,
  teamRevokeServiceAccountToken,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

type RouteContext = { params: Promise<{ teamId: string; saId: string; tokenId: string }> };

export const runtime = "nodejs";

// DELETE /api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId] — Revoke a token
// Open while the policy is off: containment stays with the team (D4).
async function handleDELETE(req: NextRequest, { params }: RouteContext) {
  const { teamId, saId, tokenId } = await params;
  const session = await auth();
  if (!session?.user?.id) return unauthorized();
  try {
    await requireTeamPermission(session.user.id, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }
  const resolved = await resolveTeamServiceAccountScope(session.user.id, teamId);
  if (resolved instanceof NextResponse) return resolved;
  const { actorUserId, scope } = resolved;

  if (!z.string().uuid().safeParse(saId).success || !z.string().uuid().safeParse(tokenId).success) {
    return notFound();
  }

  // A token of another SA answers as missing (FR3).
  const token = await withTenantRls(prisma, scope.tenantId, async (tx) =>
    (await findServiceAccountInScope(tx, scope, saId))
      ? findServiceAccountTokenInScope(tx, scope, saId, tokenId)
      : null,
  );
  if (!token) return notFound();

  // @stepup id:team-sa-token-id-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  if (token.revokedAt) {
    return errorResponse(API_ERROR.SA_TOKEN_ALREADY_REVOKED);
  }

  try {
    await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamRevokeServiceAccountToken(tx, { req, scope, actorId: actorUserId }, saId, tokenId),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

  return NextResponse.json({ success: true });
}

export const DELETE = withRequestLog(handleDELETE);
