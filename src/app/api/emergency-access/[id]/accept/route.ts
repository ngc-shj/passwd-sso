import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { prisma } from "@/lib/prisma";
import { acceptEmergencyGrantByIdSchema } from "@/lib/validations";
import { transition } from "@/lib/emergency-access/emergency-access-state";
import { logAuditAsync, personalAuditBase } from "@/lib/audit/audit";
import { sendEmail } from "@/lib/email";
import { emergencyGrantAcceptedEmail } from "@/lib/email/templates/emergency-access";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse, rateLimited, notFound, unauthorized } from "@/lib/http/api-response";
import { EA_STATUS, EA_ACTOR, AUDIT_TARGET_TYPE, AUDIT_ACTION } from "@/lib/constants";
import { resolveUserLocale } from "@/lib/locale";
import { withBypassRls } from "@/lib/tenant-rls";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { parseBody } from "@/lib/http/parse-body";
import { withRequestLog } from "@/lib/http/with-request-log";
import { MS_PER_MINUTE } from "@/lib/constants/time";

const acceptLimiter = createRateLimiter({ windowMs: 5 * MS_PER_MINUTE, max: 10 });

// POST /api/emergency-access/[id]/accept — Accept a grant by ID (authenticated grantee)
async function handlePOST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) {
    return unauthorized();
  }

  const rl = await acceptLimiter.check(`rl:ea_accept:${session.user.id}`);
  if (!rl.allowed) {
    return rateLimited(rl.retryAfterMs);
  }

  const { id } = await params;

  const grant = await withBypassRls(prisma, async (tx) =>
    tx.emergencyAccessGrant.findUnique({
      where: { id },
    }),
  BYPASS_GRANT.EMERGENCY_ACCESS_GRANT_LOOKUP);

  if (!grant) {
    return notFound();
  }

  // Enforce invitation expiry regardless of auth method (session or token).
  // tokenExpiresAt is immutable post-creation, so checking it pre-CAS is safe.
  if (grant.tokenExpiresAt && grant.tokenExpiresAt < new Date()) {
    return errorResponse(API_ERROR.INVITATION_EXPIRED);
  }

  if (grant.granteeEmail.toLowerCase() !== session.user.email.toLowerCase()) {
    return errorResponse(API_ERROR.NOT_AUTHORIZED_FOR_GRANT);
  }

  if (grant.ownerId === session.user.id) {
    return errorResponse(API_ERROR.CANNOT_GRANT_SELF);
  }

  // @stepup id:emergency-access-accept-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const result = await parseBody(req, acceptEmergencyGrantByIdSchema);
  if (!result.ok) return result.response;
  const { granteePublicKey, encryptedPrivateKey } = result.data;

  // Atomic compare-and-swap: only transitions a still-PENDING row, and only
  // creates the escrow key pair if the transition actually fired. Wrapping
  // both writes in $transaction ensures the key pair never exists for a
  // grant whose status was already moved by a concurrent request.
  const txResult = await withBypassRls(prisma, async (tx) => {
    // C6 (early-return variant): if transition() reports !ok, the surrounding
    // tx commits but nothing follows the early return inside this callback,
    // so the post-CAS keyPair.create is correctly gated. Equivalent to throw
    // for atomicity purposes — see deviation log §C6 alternative pattern.
    const transitionResult = await transition({
      db: tx,
      where: { id, granteeEmail: grant.granteeEmail },
      to: EA_STATUS.ACCEPTED,
      actor: EA_ACTOR.GRANTEE,
      extraData: { granteeId: session.user.id, granteePublicKey },
    });
    if (!transitionResult.ok) {
      return { ok: false as const };
    }
    await tx.emergencyAccessKeyPair.create({
      data: {
        grantId: id,
        tenantId: grant.tenantId,
        encryptedPrivateKey: encryptedPrivateKey.ciphertext,
        privateKeyIv: encryptedPrivateKey.iv,
        privateKeyAuthTag: encryptedPrivateKey.authTag,
      },
    });
    return { ok: true as const };
  }, BYPASS_GRANT.EMERGENCY_ACCESS_KEY_EXCHANGE);

  if (!txResult.ok) {
    return errorResponse(API_ERROR.GRANT_NOT_PENDING);
  }

  await logAuditAsync({
    ...personalAuditBase(req, session.user.id),
    action: AUDIT_ACTION.EMERGENCY_GRANT_ACCEPT,
    targetType: AUDIT_TARGET_TYPE.EMERGENCY_ACCESS_GRANT,
    targetId: id,
    metadata: { ownerId: grant.ownerId },
  });

  const owner = await withBypassRls(prisma, async (tx) =>
    tx.user.findUnique({
      where: { id: grant.ownerId },
      select: { email: true, name: true, locale: true },
    }),
  BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP);
  if (owner?.email) {
    const granteeName = session.user.name ?? session.user.email ?? "";
    const { subject, html, text } = emergencyGrantAcceptedEmail(resolveUserLocale(owner.locale), granteeName);
    void sendEmail({ to: owner.email, subject, html, text });
  }

  return NextResponse.json({ status: EA_STATUS.ACCEPTED });
}

export const POST = withRequestLog(handlePOST);
