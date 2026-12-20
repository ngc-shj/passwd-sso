import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { withRequestLog } from "@/lib/http/with-request-log";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTeamTenantRls } from "@/lib/tenant-context";
import { handleAuthError, rateLimited, unauthorized } from "@/lib/http/api-response";
import { saGrantReadLimiter } from "@/lib/security/rate-limiters";
import { saListWhere } from "@/lib/services/service-account-scope";

type RouteContext = { params: Promise<{ teamId: string }> };

// GET /api/teams/[teamId]/service-accounts
// The service accounts bound to this team and their ECDH public keys: how a
// team admin, who usually lacks SERVICE_ACCOUNT_MANAGE, finds who a grant can
// be wrapped to. No creator identity is returned.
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

  const serviceAccounts = await withTeamTenantRls(teamId, async (tenantId, tx) =>
    tx.serviceAccount.findMany({
      // Both predicates: the team and that team's own tenant.
      where: saListWhere({ kind: "team", tenantId, teamId }),
      select: {
        id: true,
        name: true,
        isActive: true,
        ecdhPublicKey: true,
        ecdhPublicKeyFingerprint: true,
        ecdhPublicKeyRegisteredAt: true,
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
  );

  return NextResponse.json({ serviceAccounts });
}

export const GET = withRequestLog(handleGET);
