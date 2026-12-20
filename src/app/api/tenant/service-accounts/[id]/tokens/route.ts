import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { parseBody } from "@/lib/http/parse-body";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { NO_STORE_HEADERS } from "@/lib/http/cache-headers";
import { errorResponseWithMessage, handleAuthError, notFound, unauthorized } from "@/lib/http/api-response";
import { saTokenCreateSchema } from "@/lib/validations/service-account";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import {
  clampTokenExpiry,
  findServiceAccountInScope,
  listServiceAccountTokens,
  mintSaToken,
  tenantCreateServiceAccountToken,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

type Params = { params: Promise<{ id: string }> };

export const runtime = "nodejs";

// GET /api/tenant/service-accounts/[id]/tokens — List tokens for a service account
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
  if (!z.string().uuid().safeParse(id).success) return notFound();

  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  const sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, id),
  );

  if (!sa) {
    return notFound();
  }

  const tokens = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    listServiceAccountTokens(tx, scope, id),
  );

  return NextResponse.json(tokens);
}

// POST /api/tenant/service-accounts/[id]/tokens — Create a new token for a service account
async function handlePOST(req: NextRequest, { params }: Params) {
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
  if (!z.string().uuid().safeParse(id).success) return notFound();

  // @stepup id:sa-token-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  const sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, id),
  );

  if (!sa) {
    return notFound();
  }

  if (!sa.isActive) {
    return errorResponseWithMessage(API_ERROR.SA_INACTIVE, "Service account is inactive");
  }

  const result = await parseBody(req, saTokenCreateSchema);
  if (!result.ok) return result.response;

  const minted = mintSaToken();
  // Enforce tenant-level SA token max expiry policy
  const expiresAt = clampTokenExpiry(new Date(result.data.expiresAt), sa.tenant?.saTokenMaxExpiryDays);

  let token;
  try {
    token = await withTenantRls(prisma, actor.tenantId, async (tx) =>
      tenantCreateServiceAccountToken(tx, { req, scope, actorId: session.user.id }, id, {
        name: result.data.name,
        scope: result.data.scope,
        expiresAt,
        minted,
      }),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

  await logAuditAsync({
    ...tenantAuditBase(req, session.user.id, actor.tenantId),
    action: AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_CREATE,
    targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT_TOKEN,
    targetId: token.id,
    metadata: { serviceAccountId: id, name: result.data.name, scope: token.scope },
  });

  // Return plaintext token only once — no-store prevents caching of sensitive token
  return NextResponse.json(
    {
      id: token.id,
      token: minted.plaintext,
      name: token.name,
      scope: token.scope,
      prefix: token.prefix,
      expiresAt: token.expiresAt,
      createdAt: token.createdAt,
    },
    { status: 201, headers: { ...NO_STORE_HEADERS } },
  );
}

export const GET = withRequestLog(handleGET);
export const POST = withRequestLog(handlePOST);
