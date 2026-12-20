import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { parseBody } from "@/lib/http/parse-body";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { displayIdentityOf, fetchUserDisplayMap } from "@/lib/audit/audit-user-lookup";
import { withRequestLog } from "@/lib/http/with-request-log";
import { handleAuthError, unauthorized } from "@/lib/http/api-response";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { serviceAccountCreateSchema } from "@/lib/validations/service-account";
import { MS_PER_HOUR } from "@/lib/constants/time";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { tenantCreateServiceAccount } from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

const saCreateLimiter = createRateLimiter({
  windowMs: MS_PER_HOUR,
  max: 10,
  failClosedOnRedisError: true,
});

export const runtime = "nodejs";

// GET /api/tenant/service-accounts — List service accounts for the tenant
async function handleGET(req: NextRequest) {
  void req;

  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }

  let actor;
  try {
    actor = await requireTenantPermission(
      session.user.id,
      TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
    );
  } catch (err) {
    return handleAuthError(err);
  }

  const rows = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccount.findMany({
      where: { tenantId: actor.tenantId },
      select: {
        id: true,
        name: true,
        description: true,
        identityType: true,
        isActive: true,
        deactivatedVia: true,
        teamId: true,
        team: { select: { name: true, slug: true } },
        createdAt: true,
        updatedAt: true,
        createdById: true,
        _count: {
          select: {
            tokens: { where: { revokedAt: null } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
  );

  // Creators are hydrated outside the tenant context: one who has since left this
  // tenant has a users row RLS hides here, and the REQUIRED relation came back
  // null for that account — measured: Prisma does not throw.
  const users = await fetchUserDisplayMap(
    rows.map((r) => r.createdById),
    BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP,
  );
  const accounts = rows.map(({ createdById, ...account }) => ({
    ...account,
    createdBy: displayIdentityOf(users, createdById),
  }));

  return NextResponse.json(accounts);
}

// POST /api/tenant/service-accounts — Create a new service account
async function handlePOST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }

  let actor;
  try {
    actor = await requireTenantPermission(
      session.user.id,
      TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
    );
  } catch (err) {
    return handleAuthError(err);
  }

  // @stepup id:service-account-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const blocked = await checkRateLimitOrFail({
    req,
    limiter: saCreateLimiter,
    key: `rl:sa_create:${actor.tenantId}`,
    scope: "tenant.service_account_create",
    userId: session.user.id,
    tenantId: actor.tenantId,
  });
  if (blocked) return blocked;

  const result = await parseBody(req, serviceAccountCreateSchema);
  if (!result.ok) return result.response;

  // The caps are re-checked under a per-tenant (and, when bound, per-team)
  // advisory lock in the service, so two concurrent POSTs cannot both read
  // count < MAX and both create (TOCTOU). The (tenantId, name) unique
  // constraint is orthogonal and still surfaces as SA_NAME_CONFLICT.
  let sa;
  try {
    sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
      tenantCreateServiceAccount(
        tx,
        { req, scope: { kind: "tenant", tenantId: actor.tenantId }, actorId: session.user.id },
        result.data,
      ),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err, { nameConflict: true });
    if (response) return response;
    throw err;
  }

  await logAuditAsync({
    ...tenantAuditBase(req, session.user.id, actor.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_CREATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: sa.id,
    metadata: { name: result.data.name, teamId: result.data.teamId ?? null },
  });

  const { createdById, deactivatedVia: _deactivatedVia, ...created } = sa;
  const users = await fetchUserDisplayMap([createdById], BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP);
  return NextResponse.json({ ...created, createdBy: displayIdentityOf(users, createdById) }, { status: 201 });
}

export const GET = withRequestLog(handleGET);
export const POST = withRequestLog(handlePOST);
