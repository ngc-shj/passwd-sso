import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { parseBody } from "@/lib/http/parse-body";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponseWithMessage, handleAuthError, notFound, rateLimited, unauthorized } from "@/lib/http/api-response";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { saPublicKeyLimiter } from "@/lib/security/rate-limiters";
import {
  canonicalEcPublicJwk,
  InvalidPublicKeyError,
  PrivateKeySuppliedError,
  saPublicKeyFingerprint,
} from "@/lib/crypto/crypto-sa-grant";
import { resolveTeamServiceAccountScope } from "@/lib/team/team-service-account-scope";
import {
  teamClearServiceAccountPublicKey,
  teamRegisterServiceAccountPublicKey,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

type RouteContext = { params: Promise<{ teamId: string; saId: string }> };

export const runtime = "nodejs";

// Bound on the raw body field; canonicalEcPublicJwk enforces 1 KiB in bytes.
const publicKeyBodySchema = z.object({ publicKeyJwk: z.string().min(1).max(1024) }).strict();

// PUT /api/teams/[teamId]/service-accounts/[saId]/public-key — Register the SA's ECDH public key
// Needs the current team key (D2); a missing or out-of-scope SA is a 404 from the lock.
async function handlePUT(req: NextRequest, { params }: RouteContext) {
  const { teamId, saId } = await params;
  const session = await auth();
  if (!session?.user?.id) return unauthorized();
  try {
    await requireTeamPermission(session.user.id, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }
  const resolved = await resolveTeamServiceAccountScope(session.user.id, teamId);
  if (resolved instanceof NextResponse) return resolved;
  const { actorUserId, scope } = resolved;

  if (!z.string().uuid().safeParse(saId).success) return notFound();

  // @stepup id:team-sa-public-key-put method:PUT
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  const rl = await saPublicKeyLimiter.check(`rl:sa_public_key:${scope.tenantId}:${actorUserId}`);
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

  let result;
  try {
    result = await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamRegisterServiceAccountPublicKey(tx, { req, scope, actorId: actorUserId }, saId, { canonical, fingerprint }),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

  return NextResponse.json({ fingerprint: result.fingerprint, registeredAt: result.registeredAt });
}

// DELETE /api/teams/[teamId]/service-accounts/[saId]/public-key — Clear the SA's ECDH public key
async function handleDELETE(req: NextRequest, { params }: RouteContext) {
  const { teamId, saId } = await params;
  const session = await auth();
  if (!session?.user?.id) return unauthorized();
  try {
    await requireTeamPermission(session.user.id, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }
  const resolved = await resolveTeamServiceAccountScope(session.user.id, teamId);
  if (resolved instanceof NextResponse) return resolved;
  const { actorUserId, scope } = resolved;

  if (!z.string().uuid().safeParse(saId).success) return notFound();

  // @stepup id:team-sa-public-key-delete method:DELETE
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  const rl = await saPublicKeyLimiter.check(`rl:sa_public_key:${scope.tenantId}:${actorUserId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  try {
    await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamClearServiceAccountPublicKey(tx, { req, scope, actorId: actorUserId }, saId),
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
