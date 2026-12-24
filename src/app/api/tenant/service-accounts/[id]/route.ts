import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { parseBody } from "@/lib/http/parse-body";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { displayIdentityOf, fetchUserDisplayMap } from "@/lib/audit/audit-user-lookup";
import { withRequestLog } from "@/lib/http/with-request-log";
import { handleAuthError, notFound, unauthorized } from "@/lib/http/api-response";
import { serviceAccountUpdateSchema } from "@/lib/validations/service-account";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import {
  classifySaUpdate,
  findServiceAccountInScope,
  resumableGrantCount,
  tenantDeleteServiceAccount,
  tenantUpdateServiceAccount,
} from "@/lib/services/service-account-service";
import { parseUuidParam } from "@/lib/http/uuid-param";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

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

  const idParam = parseUuidParam((await params).id);
  if (!idParam.ok) return idParam.response;
  const { id } = idParam;
  const result = await withTenantRls(prisma, actor.tenantId, async (tx) => {
    const account = await tx.serviceAccount.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        description: true,
        identityType: true,
        isActive: true,
        deactivatedVia: true,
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
    // Grants that would be served were the account active — what the
    // reactivation confirmation tells the admin resumes (plan C3).
    return { account, resumableGrantCount: await resumableGrantCount(tx, account) };
  });

  if (!result) {
    return notFound();
  }

  const { account, resumableGrantCount: resumable } = result;
  return NextResponse.json({ ...(await withCreatorIdentity(account)), resumableGrantCount: resumable });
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

  const idParam = parseUuidParam((await params).id);
  if (!idParam.ok) return idParam.response;
  const { id } = idParam;
  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  const existing = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, id),
  );

  if (!existing) {
    return notFound();
  }

  // @stepup id:service-account-id-put method:PUT
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const result = await parseBody(req, serviceAccountUpdateSchema);
  if (!result.ok) return result.response;

  // The transition read before the transaction, re-checked under the row lock
  // (a change answers SA_STATE_CHANGED).
  const expected = classifySaUpdate(existing, result.data);

  let sa;
  try {
    sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
      tenantUpdateServiceAccount(tx, { req, scope, actorId: session.user.id }, id, result.data, expected),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err, { nameConflict: true });
    if (response) return response;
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

  const idParam = parseUuidParam((await params).id);
  if (!idParam.ok) return idParam.response;
  const { id } = idParam;
  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  const sa = await withTenantRls(prisma, actor.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, id),
  );

  if (!sa) {
    return notFound();
  }

  // @stepup id:service-account-id-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  // Hard-delete: cascade removes tokens and access requests automatically
  try {
    await withTenantRls(prisma, actor.tenantId, async (tx) => tenantDeleteServiceAccount(tx, scope, id));
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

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
