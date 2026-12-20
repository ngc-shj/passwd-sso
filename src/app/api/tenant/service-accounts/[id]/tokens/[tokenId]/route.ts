import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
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
import {
  findServiceAccountInScope,
  findServiceAccountTokenInScope,
  tenantRevokeServiceAccountToken,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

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
  if (!z.string().uuid().safeParse(id).success || !z.string().uuid().safeParse(tokenId).success) {
    return notFound();
  }

  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  const token = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    (await findServiceAccountInScope(tx, scope, id))
      ? findServiceAccountTokenInScope(tx, scope, id, tokenId)
      : null,
  );

  if (!token) {
    return notFound();
  }

  // @stepup id:sa-token-id-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  if (token.revokedAt) {
    return errorResponse(API_ERROR.SA_TOKEN_ALREADY_REVOKED);
  }

  // A token another revoker ended after the pre-read is refused here, unaudited.
  try {
    await withTenantRls(prisma, actor.tenantId, async (tx) =>
      tenantRevokeServiceAccountToken(tx, scope, id, tokenId),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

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
