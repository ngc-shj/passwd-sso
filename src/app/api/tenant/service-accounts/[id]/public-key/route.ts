import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireTenantPermission } from "@/lib/auth/access/tenant-auth";
import { parseBody } from "@/lib/http/parse-body";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { withTenantRls } from "@/lib/tenant-rls";
import {
  tenantClearServiceAccountPublicKey,
  tenantRegisterServiceAccountPublicKey,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";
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

  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  let result;
  try {
    result = await withTenantRls(prisma, actor.tenantId, async (tx) =>
      tenantRegisterServiceAccountPublicKey(tx, { req, scope, actorId: userId }, id, { canonical, fingerprint }),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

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

  const scope = { kind: "tenant", tenantId: actor.tenantId } as const;
  try {
    await withTenantRls(prisma, actor.tenantId, async (tx) =>
      tenantClearServiceAccountPublicKey(tx, { req, scope, actorId: userId }, id),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

  return NextResponse.json({ success: true });
}

export const PUT = withRequestLog(handlePUT);
export const DELETE = withRequestLog(handleDELETE);
