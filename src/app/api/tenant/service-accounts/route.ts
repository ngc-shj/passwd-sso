import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { parseBody } from "@/lib/http/parse-body";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { withTenantRls, advisoryXactLock } from "@/lib/tenant-rls";
import { displayIdentityOf, fetchUserDisplayMap } from "@/lib/audit/audit-user-lookup";
import { withRequestLog } from "@/lib/http/with-request-log";
import { errorResponse, handleAuthError, notFound, unauthorized } from "@/lib/http/api-response";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { MAX_SERVICE_ACCOUNTS_PER_TENANT } from "@/lib/constants/auth/service-account";
import { serviceAccountCreateSchema } from "@/lib/validations/service-account";
import { MS_PER_HOUR } from "@/lib/constants/time";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { lockFootholdWriter } from "@/lib/tenant/foothold-write-gate";
import { footholdWriteErrorResponse } from "@/lib/http/lock-conflict-response";

const saCreateLimiter = createRateLimiter({
  windowMs: MS_PER_HOUR,
  max: 10,
  failClosedOnRedisError: true,
});

// Sentinel thrown inside the locked transaction when the re-checked active
// service-account count is at the cap. Mapped to SA_LIMIT_EXCEEDED outside
// the tx.
class ServiceAccountLimitError extends Error {}

// Sentinel thrown inside the transaction when the requested team is not one of
// the actor's tenant. Mapped to 404 outside the tx.
class ServiceAccountTeamNotFoundError extends Error {}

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

  // Serialize the cap check with the create under a per-tenant advisory lock so
  // two concurrent POSTs cannot both read count < MAX and both create, blowing
  // past MAX_SERVICE_ACCOUNTS_PER_TENANT (TOCTOU). Lock, count, and create fold
  // into one tenant tx; over-limit throws a sentinel mapped outside. The lock
  // guards the count cap only — the (tenantId, name) unique constraint is
  // orthogonal and still surfaces as P2002 → SA_NAME_CONFLICT below.
  let sa;
  try {
    sa = await withTenantRls(prisma, actor.tenantId, async (tx) => {
      await lockFootholdWriter(tx, req, {
        tenantId: actor.tenantId,
        actorId: session.user.id,
        permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
      });
      await advisoryXactLock(tx, actor.tenantId);
      const count = await tx.serviceAccount.count({
        where: { tenantId: actor.tenantId, isActive: true },
      });
      if (count >= MAX_SERVICE_ACCOUNTS_PER_TENANT) {
        throw new ServiceAccountLimitError();
      }
      // A team of another tenant (or none) is not a binding target: grant
      // eligibility is decided by this binding.
      if (result.data.teamId) {
        const team = await tx.team.findFirst({
          where: { id: result.data.teamId, tenantId: actor.tenantId },
          select: { id: true },
        });
        if (!team) throw new ServiceAccountTeamNotFoundError();
      }
      return tx.serviceAccount.create({
        data: {
          tenantId: actor.tenantId,
          name: result.data.name,
          description: result.data.description ?? null,
          teamId: result.data.teamId ?? null,
          createdById: session.user.id,
        },
        select: {
          id: true,
          name: true,
          description: true,
          identityType: true,
          isActive: true,
          teamId: true,
          createdAt: true,
          updatedAt: true,
          createdBy: { select: { id: true, name: true, email: true } },
        },
      });
    });
  } catch (err) {
    if (err instanceof ServiceAccountLimitError) {
      return errorResponse(API_ERROR.SA_LIMIT_EXCEEDED);
    }
    if (err instanceof ServiceAccountTeamNotFoundError) {
      return notFound();
    }
    const footholdResponse = footholdWriteErrorResponse(err);
    if (footholdResponse) return footholdResponse;
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return errorResponse(API_ERROR.SA_NAME_CONFLICT);
    }
    throw err;
  }

  await logAuditAsync({
    ...tenantAuditBase(req, session.user.id, actor.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_CREATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: sa.id,
    metadata: { name: result.data.name, teamId: result.data.teamId ?? null },
  });

  return NextResponse.json(sa, { status: 201 });
}

export const GET = withRequestLog(handleGET);
export const POST = withRequestLog(handlePOST);
