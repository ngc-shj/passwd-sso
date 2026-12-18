import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { parseBody } from "@/lib/http/parse-body";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { displayIdentityOf, fetchUserDisplayMap } from "@/lib/audit/audit-user-lookup";
import { withRequestLog } from "@/lib/http/with-request-log";
import { errorResponse, handleAuthError, notFound, unauthorized } from "@/lib/http/api-response";
import { serviceAccountUpdateSchema } from "@/lib/validations/service-account";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { lockFootholdWriter } from "@/lib/tenant/foothold-write-gate";
import { footholdWriteErrorResponse } from "@/lib/http/lock-conflict-response";
import { classifySaGrant, SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";

type Params = { params: Promise<{ id: string }> };

export const runtime = "nodejs";

// GET /api/tenant/service-accounts/[id] — Get a single service account
async function handleGET(req: NextRequest, { params }: Params) {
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

  const { id } = await params;

  const result = await withTenantRls(prisma, actor.tenantId, async (tx) => {
    const account = await tx.serviceAccount.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        description: true,
        identityType: true,
        isActive: true,
        teamId: true,
        tenantId: true,
        ecdhPublicKey: true,
        ecdhPublicKeyFingerprint: true,
        ecdhPublicKeyRegisteredAt: true,
        createdAt: true,
        updatedAt: true,
        createdById: true,
        _count: {
          select: {
            tokens: { where: { revokedAt: null } },
          },
        },
      },
    });
    if (!account || account.tenantId !== actor.tenantId) return null;
    const grants = await tx.serviceAccountEntryGrant.findMany({
      where: { serviceAccountId: account.id },
      select: {
        itemKeyId: true,
        recipientKeyFingerprint: true,
        invalidatedAt: true,
        invalidatedReason: true,
        entry: { select: { itemKeyId: true, deletedAt: true } },
      },
    });
    return { account, grants };
  });

  if (!result) {
    return notFound();
  }

  // Grants that would be served were the account active — what the
  // reactivation confirmation tells the admin resumes (plan C3).
  const { account, grants } = result;
  const resumableGrantCount = grants.filter(
    (g) =>
      classifySaGrant(g, g.entry, {
        isActive: true,
        ecdhPublicKeyFingerprint: account.ecdhPublicKeyFingerprint,
      }).status === SA_GRANT_STATUS.LIVE,
  ).length;

  return NextResponse.json({ ...(await withCreatorIdentity(account)), resumableGrantCount });
}

/**
 * The account with its creator's identity, hydrated outside the tenant context.
 * A creator who has since left this tenant has a users row RLS hides there, and
 * the REQUIRED relation this route used to select came back null — measured:
 * Prisma does not throw — under a type that says it cannot be.
 */
async function withCreatorIdentity<T extends { createdById: string }>(account: T) {
  const { createdById, ...rest } = account;
  const users = await fetchUserDisplayMap([createdById], BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP);
  return { ...rest, createdBy: displayIdentityOf(users, createdById) };
}

// PUT /api/tenant/service-accounts/[id] — Update a service account
async function handlePUT(req: NextRequest, { params }: Params) {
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

  const { id } = await params;

  const existing = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccount.findUnique({
      where: { id },
      select: { id: true, tenantId: true },
    }),
  );

  if (!existing || existing.tenantId !== actor.tenantId) {
    return notFound();
  }

  // @stepup id:service-account-id-put method:PUT
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const result = await parseBody(req, serviceAccountUpdateSchema);
  if (!result.ok) return result.response;

  let sa;
  try {
    sa = await withTenantRls(prisma, actor.tenantId, async (tx) => {
      // Re-activation undoes a containment; deactivating stays ungated.
      if (result.data.isActive === true) {
        await lockFootholdWriter(tx, req, {
          tenantId: actor.tenantId,
          actorId: session.user.id,
          permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
        });
      }
      return tx.serviceAccount.update({
        where: { id, tenantId: actor.tenantId },
        data: {
          ...(result.data.name !== undefined && { name: result.data.name }),
          ...(result.data.description !== undefined && { description: result.data.description }),
          ...(result.data.isActive !== undefined && { isActive: result.data.isActive }),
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
          createdById: true,
        },
      });
    });
  } catch (err) {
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
    action: AUDIT_ACTION.SERVICE_ACCOUNT_UPDATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
    metadata: result.data,
  });

  return NextResponse.json(await withCreatorIdentity(sa));
}

// DELETE /api/tenant/service-accounts/[id] — Soft-delete a service account and revoke all its tokens
async function handleDELETE(req: NextRequest, { params }: Params) {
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

  const { id } = await params;

  const sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccount.findUnique({
      where: { id },
      select: { id: true, tenantId: true },
    }),
  );

  if (!sa || sa.tenantId !== actor.tenantId) {
    return notFound();
  }

  // @stepup id:service-account-id-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  // Hard-delete: cascade removes tokens and access requests automatically
  await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccount.delete({
      where: { id, tenantId: actor.tenantId },
    }),
  );

  await logAuditAsync({
    ...tenantAuditBase(req, session.user.id, actor.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_DELETE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
    targetId: id,
  });

  return NextResponse.json({ success: true });
}

export const GET = withRequestLog(handleGET);
export const PUT = withRequestLog(handlePUT);
export const DELETE = withRequestLog(handleDELETE);
