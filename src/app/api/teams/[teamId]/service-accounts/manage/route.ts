import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { parseBody } from "@/lib/http/parse-body";
import { handleAuthError, rateLimited, unauthorized } from "@/lib/http/api-response";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { MS_PER_HOUR, MS_PER_MINUTE } from "@/lib/constants/time";
import { teamServiceAccountCreateSchema } from "@/lib/validations/service-account";
import { resolveTeamServiceAccountScope } from "@/lib/team/team-service-account-scope";
import { listTeamServiceAccounts, teamCreateServiceAccount } from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";
import { fetchUserDisplayMap } from "@/lib/audit/audit-user-lookup";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";

type RouteContext = { params: Promise<{ teamId: string }> };

export const runtime = "nodejs";

const teamSaCreateLimiter = createRateLimiter({
  windowMs: MS_PER_HOUR,
  max: 10,
  failClosedOnRedisError: true,
});

const teamSaManageReadLimiter = createRateLimiter({
  windowMs: MS_PER_MINUTE,
  max: 60,
});

// GET /api/teams/[teamId]/service-accounts/manage
// The team's service accounts for its admins (team-admin-service-accounts
// plan C6), with whether the tenant policy lets the team manage them. Listing
// stays open while the policy is off (FR6).
async function handleGET(req: NextRequest, { params }: RouteContext) {
  const { teamId } = await params;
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

  const rl = await teamSaManageReadLimiter.check(`rl:team_sa_manage_read:${teamId}:${actorUserId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  const { managementEnabled, rows } = await withTenantRls(prisma, scope.tenantId, async (tx) => {
    const tenant = await tx.tenant.findUnique({
      where: { id: scope.tenantId },
      select: { allowTeamServiceAccountManagement: true },
    });
    return {
      managementEnabled: tenant?.allowTeamServiceAccountManagement === true,
      rows: await listTeamServiceAccounts(tx, scope),
    };
  });

  // Creators are hydrated outside the tenant context (a creator who has left
  // has a users row RLS hides there); only the name is returned.
  const users = await fetchUserDisplayMap(
    rows.map((r) => r.createdById),
    BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP,
  );
  const serviceAccounts = rows.map(({ createdById, ...account }) => {
    const creator = users.get(createdById);
    return { ...account, createdBy: creator ? { name: creator.name } : null };
  });

  return NextResponse.json({ managementEnabled, serviceAccounts });
}

// POST /api/teams/[teamId]/service-accounts/manage — Create a service account bound to this team
async function handlePOST(req: NextRequest, { params }: RouteContext) {
  const { teamId } = await params;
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

  // @stepup id:team-sa-create-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  const blocked = await checkRateLimitOrFail({
    req,
    limiter: teamSaCreateLimiter,
    key: `rl:team_sa_create:${teamId}:${actorUserId}`,
    scope: "team.service_account_create",
    userId: actorUserId,
    tenantId: scope.tenantId,
  });
  if (blocked) return blocked;

  // Strict: a supplied teamId is refused (I2); the service binds the SA here.
  const result = await parseBody(req, teamServiceAccountCreateSchema);
  if (!result.ok) return result.response;

  let sa;
  try {
    sa = await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamCreateServiceAccount(tx, { req, scope, actorId: actorUserId }, result.data),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err, { nameConflict: true });
    if (response) return response;
    throw err;
  }

  return NextResponse.json(
    {
      id: sa.id,
      name: sa.name,
      description: sa.description,
      isActive: sa.isActive,
      teamId: sa.teamId,
      createdAt: sa.createdAt,
    },
    { status: 201 },
  );
}

export const GET = withRequestLog(handleGET);
export const POST = withRequestLog(handlePOST);
