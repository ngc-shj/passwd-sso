import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { hasTenantPermission, requireTenantMember } from "@/lib/auth/access/tenant-auth";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { forbidden, handleAuthError, unauthorized } from "@/lib/http/api-response";

// GET /api/tenant/teams — Every team of the actor's tenant, as pick-list
// targets. GET /api/teams lists only the caller's memberships, and a tenant
// admin is often not a member of the team they need: binding a service account
// to a team, or filtering the tenant audit log by one. Each consumer is gated
// by its own permission, so either admits.
async function handleGET(_req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }

  let actor;
  try {
    actor = await requireTenantMember(session.user.id);
  } catch (e) {
    return handleAuthError(e);
  }
  if (
    !hasTenantPermission(actor.role, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE) &&
    !hasTenantPermission(actor.role, TENANT_PERMISSION.AUDIT_LOG_VIEW)
  ) {
    return forbidden();
  }

  // Names are not unique within a tenant; the slug is, and tells them apart.
  const teams = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.team.findMany({
      where: { tenantId: actor.tenantId },
      select: { id: true, name: true, slug: true },
      orderBy: [{ name: "asc" }, { slug: "asc" }],
    }),
  );

  return NextResponse.json(teams);
}

export const GET = withRequestLog(handleGET);
