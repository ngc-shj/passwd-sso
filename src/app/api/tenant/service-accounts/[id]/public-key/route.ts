import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { logAuditInTx, tenantAuditBase } from "@/lib/audit/audit";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { parseBody } from "@/lib/http/parse-body";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { withTenantRls } from "@/lib/tenant-rls";
import { lockFootholdWriter } from "@/lib/tenant/foothold-write-gate";
import { footholdWriteErrorResponse } from "@/lib/http/lock-conflict-response";
import { withRequestLog } from "@/lib/http/with-request-log";
import {
  errorResponseWithMessage,
  handleAuthError,
  notFound,
  rateLimited,
  unauthorized,
} from "@/lib/http/api-response";
import { saPublicKeyLimiter } from "@/lib/security/rate-limiters";
import {
  canonicalEcPublicJwk,
  InvalidPublicKeyError,
  PrivateKeySuppliedError,
  saPublicKeyFingerprint,
} from "@/lib/crypto/crypto-sa-grant";

type Params = { params: Promise<{ id: string }> };

export const runtime = "nodejs";

// Bound on the raw body field; canonicalEcPublicJwk enforces 1 KiB in bytes.
const publicKeyBodySchema = z.object({ publicKeyJwk: z.string().min(1).max(1024) }).strict();

type LockedAccountKey = {
  ecdh_public_key_fingerprint: string | null;
  ecdh_public_key_registered_at: Date | null;
};

/**
 * Lock the account row and the grants this change is about to invalidate. The
 * account lock (FOR UPDATE) makes a concurrent grant write (which holds it FOR
 * SHARE) either commit before this change or wait for it. The grant locks do
 * the same for a concurrent rekey, whose trigger invalidates these grants
 * without touching the account row: it either commits first (and its grant is
 * no longer counted here) or waits, so the count is what this change moved.
 */
async function lockAccount(
  tx: Prisma.TransactionClient,
  tenantId: string,
  id: string,
): Promise<{ key: LockedAccountKey; liveGrants: number } | null> {
  const [row] = await tx.$queryRaw<LockedAccountKey[]>`
    SELECT ecdh_public_key_fingerprint, ecdh_public_key_registered_at
      FROM service_accounts
     WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid
     FOR UPDATE
  `;
  if (!row) return null;
  const live = await tx.$queryRaw<{ id: string }[]>`
    SELECT id
      FROM service_account_entry_grants
     WHERE service_account_id = ${id}::uuid AND invalidated_at IS NULL
     FOR UPDATE
  `;
  return { key: row, liveGrants: live.length };
}

/** Grants the trigger moved from not-invalidated to invalidated in this tx. */
async function movedGrantCount(
  tx: Prisma.TransactionClient,
  id: string,
  before: number,
): Promise<number> {
  const after = await tx.serviceAccountEntryGrant.count({
    where: { serviceAccountId: id, invalidatedAt: null },
  });
  return before - after;
}

// PUT /api/tenant/service-accounts/[id]/public-key — Register the account's ECDH public key
async function handlePUT(req: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }
  const userId = session.user.id;

  let actor;
  try {
    actor = await requireTenantPermission(userId, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE);
  } catch (err) {
    return handleAuthError(err);
  }

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return notFound();

  // @stepup id:service-account-public-key-put method:PUT
  const stepUpError = await requireRecentCurrentAuthMethod(req, userId);
  if (stepUpError) return stepUpError;

  const rl = await saPublicKeyLimiter.check(`rl:sa_public_key:${actor.tenantId}:${userId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  const parsed = await parseBody(req, publicKeyBodySchema);
  if (!parsed.ok) return parsed.response;

  // A private JWK is refused before anything about it is stored or logged; the
  // messages below never carry the input.
  let canonical: string;
  try {
    canonical = await canonicalEcPublicJwk(parsed.data.publicKeyJwk);
  } catch (err) {
    if (err instanceof PrivateKeySuppliedError) {
      return errorResponseWithMessage(API_ERROR.VALIDATION_ERROR, "PrivateKeySupplied");
    }
    if (err instanceof InvalidPublicKeyError) {
      return errorResponseWithMessage(API_ERROR.VALIDATION_ERROR, "InvalidPublicKey");
    }
    throw err;
  }
  const fingerprint = await saPublicKeyFingerprint(canonical);

  let result: { fingerprint: string; registeredAt: Date } | null;
  try {
    result = await withTenantRls(prisma, actor.tenantId, async (tx) => {
      // Registering a key decides where grants get wrapped: serialise it with
      // the actor's departure and containment like any other foothold write.
      await lockFootholdWriter(tx, req, {
        tenantId: actor.tenantId,
        actorId: userId,
        permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE,
      });
      const locked = await lockAccount(tx, actor.tenantId, id);
      if (!locked) return null;

      // Re-registering the key already registered changes nothing.
      if (
        locked.key.ecdh_public_key_fingerprint === fingerprint &&
        locked.key.ecdh_public_key_registered_at !== null
      ) {
        return { fingerprint, registeredAt: locked.key.ecdh_public_key_registered_at };
      }

      const registeredAt = new Date();
      await tx.serviceAccount.update({
        where: { id, tenantId: actor.tenantId },
        data: {
          ecdhPublicKey: canonical,
          ecdhPublicKeyFingerprint: fingerprint,
          ecdhPublicKeyRegisteredAt: registeredAt,
        },
        select: { id: true },
      });
      const invalidatedGrantCount = await movedGrantCount(tx, id, locked.liveGrants);

      await logAuditInTx(tx, actor.tenantId, {
        ...tenantAuditBase(req, userId, actor.tenantId),
        action: AUDIT_ACTION.SERVICE_ACCOUNT_KEY_REGISTER,
        targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
        targetId: id,
        metadata: { fingerprint, invalidatedGrantCount },
      });
      return { fingerprint, registeredAt };
    });
  } catch (err) {
    const footholdResponse = footholdWriteErrorResponse(err);
    if (footholdResponse) return footholdResponse;
    throw err;
  }

  if (!result) return notFound();
  return NextResponse.json({ fingerprint: result.fingerprint, registeredAt: result.registeredAt });
}

// DELETE /api/tenant/service-accounts/[id]/public-key — Clear the account's ECDH public key
async function handleDELETE(req: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }
  const userId = session.user.id;

  let actor;
  try {
    actor = await requireTenantPermission(userId, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE);
  } catch (err) {
    return handleAuthError(err);
  }

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return notFound();

  // @stepup id:service-account-public-key-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, userId);
  if (stepUpError) return stepUpError;

  const rl = await saPublicKeyLimiter.check(`rl:sa_public_key:${actor.tenantId}:${userId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  const found = await withTenantRls(prisma, actor.tenantId, async (tx) => {
    const locked = await lockAccount(tx, actor.tenantId, id);
    if (!locked) return false;
    const previous = locked.key.ecdh_public_key_fingerprint;
    if (previous === null) return true;

    await tx.serviceAccount.update({
      where: { id, tenantId: actor.tenantId },
      data: { ecdhPublicKey: null, ecdhPublicKeyFingerprint: null, ecdhPublicKeyRegisteredAt: null },
      select: { id: true },
    });
    const invalidatedGrantCount = await movedGrantCount(tx, id, locked.liveGrants);

    await logAuditInTx(tx, actor.tenantId, {
      ...tenantAuditBase(req, userId, actor.tenantId),
      action: AUDIT_ACTION.SERVICE_ACCOUNT_KEY_CLEAR,
      targetType: AUDIT_TARGET_TYPE.SERVICE_ACCOUNT,
      targetId: id,
      metadata: { fingerprint: previous, invalidatedGrantCount },
    });
    return true;
  });

  if (!found) return notFound();
  return NextResponse.json({ success: true });
}

export const PUT = withRequestLog(handlePUT);
export const DELETE = withRequestLog(handleDELETE);
