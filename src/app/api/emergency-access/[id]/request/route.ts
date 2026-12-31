import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { transition } from "@/lib/emergency-access/emergency-access-state";
import { logAuditAsync, personalAuditBase } from "@/lib/audit/audit";
import { sendEmail } from "@/lib/email";
import { emergencyAccessRequestedEmail } from "@/lib/email/templates/emergency-access";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { EA_STATUS, EA_ACTOR, AUDIT_TARGET_TYPE, AUDIT_ACTION } from "@/lib/constants";
import { resolveUserLocale } from "@/lib/locale";
import { withBypassRls } from "@/lib/tenant-rls";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { withRequestLog } from "@/lib/http/with-request-log";
import { errorResponse, rateLimited, notFound, unauthorized } from "@/lib/http/api-response";
import { MS_PER_DAY, MS_PER_HOUR } from "@/lib/constants/time";

const requestLimiter = createRateLimiter({ windowMs: MS_PER_HOUR, max: 3 });

// POST /api/emergency-access/[id]/request — Grantee requests emergency access
async function handlePOST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }

  // Before the limiter: a refusal must not spend the quota the retry needs.
  // @stepup id:emergency-access-request-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const rl = await requestLimiter.check(`rl:ea_request:${session.user.id}`);
  if (!rl.allowed) {
    return rateLimited(rl.retryAfterMs);
  }

  const { id } = await params;

  const grant = await withBypassRls(prisma, async (tx) =>
    tx.emergencyAccessGrant.findUnique({
      where: { id },
      select: { granteeId: true, ownerId: true, waitDays: true },
    }),
  BYPASS_GRANT.EMERGENCY_ACCESS_GRANT_LOOKUP);

  if (!grant || grant.granteeId !== session.user.id) {
    return notFound();
  }

  const now = new Date();
  const waitExpiresAt = new Date(now.getTime() + grant.waitDays * MS_PER_DAY);

  // Atomic compare-and-swap on status: prevents concurrent transitions that
  // would otherwise race past the optimistic canTransition check.
  const transitionResult = await withBypassRls(prisma, async (tx) =>
    transition({
      db: tx,
      where: { id, granteeId: session.user.id },
      to: EA_STATUS.REQUESTED,
      actor: EA_ACTOR.GRANTEE,
      extraData: { requestedAt: now, waitExpiresAt },
    }),
  BYPASS_GRANT.EMERGENCY_ACCESS_GRANT_LOOKUP);

  if (!transitionResult.ok) {
    return errorResponse(API_ERROR.INVALID_STATUS);
  }

  await logAuditAsync({
    ...personalAuditBase(req, session.user.id),
    action: AUDIT_ACTION.EMERGENCY_ACCESS_REQUEST,
    targetType: AUDIT_TARGET_TYPE.EMERGENCY_ACCESS_GRANT,
    targetId: id,
    metadata: { ownerId: grant.ownerId, granteeId: grant.granteeId, waitDays: grant.waitDays },
  });

  const [owner, grantee] = await Promise.all([
    withBypassRls(prisma, async (tx) =>
      tx.user.findUnique({
        where: { id: grant.ownerId },
        select: { email: true, name: true, locale: true },
      }),
    BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP),
    withBypassRls(prisma, async (tx) =>
      tx.user.findUnique({
        where: { id: session.user.id },
        select: { name: true, email: true },
      }),
    BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP),
  ]);
  if (owner?.email) {
    const granteeName = grantee?.name ?? grantee?.email ?? "";
    const { subject, html, text } = emergencyAccessRequestedEmail(resolveUserLocale(owner.locale), granteeName, grant.waitDays);
    void sendEmail({ to: owner.email, subject, html, text });
  }

  return NextResponse.json({
    status: EA_STATUS.REQUESTED,
    requestedAt: now.toISOString(),
    waitExpiresAt: waitExpiresAt.toISOString(),
  });
}

export const POST = withRequestLog(handlePOST);
