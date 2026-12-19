import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { errorResponse, handleAuthError, notFound, unauthorized } from "@/lib/http/api-response";

type Params = { params: Promise<{ id: string; tokenId: string }> };

export const runtime = "nodejs";

// DELETE /api/tenant/service-accounts/[id]/tokens/[tokenId] — Revoke a service account token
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

  const { id, tokenId } = await params;

  const sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccount.findUnique({
      where: { id },
      select: { id: true, tenantId: true },
    }),
  );

  if (!sa || sa.tenantId !== actor.tenantId) {
    return notFound();
  }

  const token = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccountToken.findUnique({
      where: { id: tokenId },
      select: { id: true, serviceAccountId: true, tenantId: true, revokedAt: true },
    }),
  );

  if (!token || token.serviceAccountId !== id || token.tenantId !== actor.tenantId) {
    return notFound();
  }

  // @stepup id:sa-token-id-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  if (token.revokedAt) {
    return errorResponse(API_ERROR.SA_TOKEN_ALREADY_REVOKED);
  }

  await withTenantRls(prisma, actor.tenantId, async (tx) =>
    tx.serviceAccountToken.update({
      where: { id: tokenId, serviceAccountId: id, tenantId: actor.tenantId },
      data: { revokedAt: new Date(), revokedReason: "MANUAL" },
    }),
  );

  await logAuditAsync({
    ...tenantAuditBase(req, session.user.id, actor.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_REVOKE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT_TOKEN,
    targetId: tokenId,
    metadata: { serviceAccountId: id },
  });

  return NextResponse.json({ success: true });
}

export const DELETE = withRequestLog(handleDELETE);
