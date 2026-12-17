import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { withRequestLog } from "@/lib/http/with-request-log";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTeamTenantRls } from "@/lib/tenant-context";
import { handleAuthError, rateLimited, unauthorized } from "@/lib/http/api-response";
import { saGrantReadLimiter } from "@/lib/security/rate-limiters";
import { teamGrantView } from "@/lib/team/sa-grant-status";

type RouteContext = { params: Promise<{ teamId: string }> };

// GET /api/teams/[teamId]/sa-grants
// Every grant in the team with its status: the team settings list and the
// bulk-refresh selector read it. Same rows and order as the per-entry list,
// plus the entry id.
async function handleGET(req: NextRequest, { params }: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }
  const userId = session.user.id;
  const { teamId } = await params;

  try {
    await requireTeamPermission(userId, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }

  const rl = await saGrantReadLimiter.check(`rl:team_sa_grant_read:${teamId}:${userId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  // No creator relation: it is not part of the response, and a required User
  // relation reads null under a departed member's RLS.
  const grants = await withTeamTenantRls(teamId, async (tenantId, tx) =>
    tx.serviceAccountEntryGrant.findMany({
      where: { teamId, tenantId },
      select: {
        id: true,
        entryId: true,
        serviceAccountId: true,
        itemKeyId: true,
        recipientKeyFingerprint: true,
        invalidatedAt: true,
        invalidatedReason: true,
        createdAt: true,
        refreshedAt: true,
        entry: { select: { itemKeyId: true, deletedAt: true } },
        serviceAccount: {
          select: { name: true, isActive: true, ecdhPublicKeyFingerprint: true },
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
  );

  return NextResponse.json({
    grants: grants.map((g) => ({ ...teamGrantView(g, g.entry), entryId: g.entryId })),
  });
}

export const GET = withRequestLog(handleGET);
