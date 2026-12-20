import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { parseBody } from "@/lib/http/parse-body";
import { handleAuthError, notFound, rateLimited, unauthorized } from "@/lib/http/api-response";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { teamServiceAccountUpdateSchema } from "@/lib/validations/service-account";
import { resolveTeamServiceAccountScope } from "@/lib/team/team-service-account-scope";
import { teamSaManageReadKey, teamSaManageReadLimiter } from "@/lib/security/rate-limiters";
import {
  classifySaUpdate,
  findServiceAccountInScope,
  getTeamServiceAccount,
  teamDeleteServiceAccount,
  teamUpdateServiceAccount,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";
import { fetchUserDisplayMap } from "@/lib/audit/audit-user-lookup";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";

type RouteContext = { params: Promise<{ teamId: string; saId: string }> };

export const runtime = "nodejs";

// GET /api/teams/[teamId]/service-accounts/[saId] — A service account bound to this team
async function handleGET(req: NextRequest, { params }: RouteContext) {
  const { teamId, saId } = await params;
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

  if (!z.string().uuid().safeParse(saId).success) return notFound();

  // The manage list's budget: one key across the team admins' SA reads.
  const rl = await teamSaManageReadLimiter.check(teamSaManageReadKey(teamId, actorUserId));
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  // Another team's SA, an unbound one and a missing one all answer 404 (FR3).
  const account = await withTenantRls(prisma, scope.tenantId, async (tx) =>
    getTeamServiceAccount(tx, scope, saId),
  );
  if (!account) return notFound();

  const { createdById, ...rest } = account;
  const users = await fetchUserDisplayMap([createdById], BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP);
  const creator = users.get(createdById);
  return NextResponse.json({ ...rest, createdBy: creator ? { name: creator.name } : null });
}

// PUT /api/teams/[teamId]/service-accounts/[saId] — Edit, deactivate or reactivate
async function handlePUT(req: NextRequest, { params }: RouteContext) {
  const { teamId, saId } = await params;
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

  if (!z.string().uuid().safeParse(saId).success) return notFound();

  const existing = await withTenantRls(prisma, scope.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, saId),
  );
  if (!existing) return notFound();

  // @stepup id:team-sa-id-put method:PUT
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  const result = await parseBody(req, teamServiceAccountUpdateSchema);
  if (!result.ok) return result.response;

  // The lock set follows the class read here (a pure deactivation runs without
  // the policy); the service re-reads it under the row lock (C3).
  const expected = classifySaUpdate(existing, result.data);

  let sa;
  try {
    sa = await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamUpdateServiceAccount(tx, { req, scope, actorId: actorUserId }, saId, result.data, expected),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err, { nameConflict: true });
    if (response) return response;
    throw err;
  }

  return NextResponse.json({
    id: sa.id,
    name: sa.name,
    description: sa.description,
    isActive: sa.isActive,
    deactivatedVia: sa.deactivatedVia,
    createdAt: sa.createdAt,
    updatedAt: sa.updatedAt,
  });
}

// DELETE /api/teams/[teamId]/service-accounts/[saId] — Delete an SA with no tenant footprint
async function handleDELETE(req: NextRequest, { params }: RouteContext) {
  const { teamId, saId } = await params;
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

  if (!z.string().uuid().safeParse(saId).success) return notFound();

  const existing = await withTenantRls(prisma, scope.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, saId),
  );
  if (!existing) return notFound();

  // @stepup id:team-sa-id-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  try {
    await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamDeleteServiceAccount(tx, { req, scope, actorId: actorUserId }, saId),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

  return NextResponse.json({ success: true });
}

export const GET = withRequestLog(handleGET);
export const PUT = withRequestLog(handlePUT);
export const DELETE = withRequestLog(handleDELETE);
