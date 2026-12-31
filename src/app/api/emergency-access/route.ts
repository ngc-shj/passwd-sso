import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/auth";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { prisma } from "@/lib/prisma";
import { createEmergencyGrantSchema } from "@/lib/validations";
import { generateShareToken, hashToken } from "@/lib/crypto/crypto-server";
import { logAuditAsync, personalAuditBase } from "@/lib/audit/audit";
import { sendEmail } from "@/lib/email";
import { emergencyInviteEmail } from "@/lib/email/templates/emergency-access";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse, rateLimited, unauthorized } from "@/lib/http/api-response";
import { EA_STATUS, AUDIT_TARGET_TYPE, AUDIT_ACTION } from "@/lib/constants";
import { resolveUserLocale } from "@/lib/locale";
import { withUserTenantRls } from "@/lib/tenant-context";
import { advisoryXactLock, withBypassRls } from "@/lib/tenant-rls";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { parseBody } from "@/lib/http/parse-body";
import { withRequestLog } from "@/lib/http/with-request-log";
import { MS_PER_MINUTE } from "@/lib/constants/time";
import { EMERGENCY_ACCESS_INVITE_TTL_MS } from "@/lib/constants/emergency-access";
import { duplicateGrantWhere } from "@/lib/emergency-access/emergency-access-server";
import { lockFootholdWriter } from "@/lib/tenant/foothold-write-gate";
import { footholdWriteErrorResponse } from "@/lib/http/lock-conflict-response";

const createLimiter = createRateLimiter({ windowMs: 15 * MS_PER_MINUTE, max: 5 });

// POST /api/emergency-access — Create a new emergency access grant
async function handlePOST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) {
    return unauthorized();
  }
  const sessionEmail = session.user.email;

  // Before the limiter, so a refusal does not spend the quota the retry needs.
  // @stepup id:emergency-access-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
  if (stepUpError) return stepUpError;

  const rl = await createLimiter.check(`rl:ea_create:${session.user.id}`);
  if (!rl.allowed) {
    return rateLimited(rl.retryAfterMs);
  }

  const result = await parseBody(req, createEmergencyGrantSchema);
  if (!result.ok) return result.response;
  const { granteeEmail, waitDays } = result.data;

  // Cannot grant to self
  if (granteeEmail.toLowerCase() === sessionEmail.toLowerCase()) {
    return errorResponse(API_ERROR.CANNOT_GRANT_SELF);
  }

  const token = generateShareToken();
  const tokenExpiresAt = new Date(Date.now() + EMERGENCY_ACCESS_INVITE_TTL_MS);
  // The duplicate check and the create run in one transaction under a lock on
  // (owner, grantee): no unique index can express "one live grant per grantee"
  // (liveness depends on the clock), so two concurrent POSTs would otherwise
  // both pass the check and leave a second grant behind when one is revoked.
  let grant;
  try {
    grant = await withUserTenantRls(session.user.id, async (tenantId, tx) => {
      await lockFootholdWriter(tx, req, {
        tenantId,
        actorId: session.user.id,
        permission: null,
      });
      await advisoryXactLock(
        prisma,
        `emergency-grant:${session.user.id}:${granteeEmail.toLowerCase()}`,
      );
      const existing = await prisma.emergencyAccessGrant.findFirst({
        where: duplicateGrantWhere(session.user.id, granteeEmail, new Date()),
      });
      if (existing) return null;
      return prisma.emergencyAccessGrant.create({
        data: {
          ownerId: session.user.id,
          tenantId,
          granteeEmail,
          waitDays,
          tokenHash: hashToken(token),
          tokenExpiresAt,
        },
      });
    });
  } catch (e) {
    const footholdResponse = footholdWriteErrorResponse(e);
    if (footholdResponse) return footholdResponse;
    throw e;
  }

  if (!grant) {
    return errorResponse(API_ERROR.DUPLICATE_GRANT);
  }

  await logAuditAsync({
    ...personalAuditBase(req, session.user.id),
    action: AUDIT_ACTION.EMERGENCY_GRANT_CREATE,
    targetType: AUDIT_TARGET_TYPE.EMERGENCY_ACCESS_GRANT,
    targetId: grant.id,
    metadata: { granteeEmail, waitDays },
  });

  // Best-effort: look up grantee's locale (bypass RLS — grantee may be in another tenant)
  const granteeUser = await withBypassRls(prisma, async (tx) =>
    tx.user.findFirst({
      where: { email: { in: [granteeEmail], mode: "insensitive" } },
      select: { locale: true },
    }),
  BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP);
  const locale = resolveUserLocale(granteeUser?.locale);
  const ownerName = session.user.name ?? session.user.email ?? "";
  const { subject, html, text } = emergencyInviteEmail(locale, ownerName);
  void sendEmail({ to: granteeEmail, subject, html, text });

  // Return plaintext token only at creation time; DB stores only the hash
  return NextResponse.json({
    id: grant.id,
    token,
    status: grant.status,
    granteeEmail: grant.granteeEmail,
    waitDays: grant.waitDays,
    tokenExpiresAt: grant.tokenExpiresAt.toISOString(),
  }, { status: 201 });
}

// GET /api/emergency-access — List emergency access grants
async function handleGET() {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) {
    return unauthorized();
  }
  const sessionEmail = session.user.email;

  // Bypass RLS: grants span owner/grantee tenants
  const grants = await withBypassRls(prisma, async (tx) =>
    tx.emergencyAccessGrant.findMany({
      where: {
        OR: [
          { ownerId: session.user.id },
          { granteeId: session.user.id },
          {
            // Exact address, case-insensitively. Insensitive `equals` is an unescaped
            // ILIKE: a session email with `_` where another grantee's address has any
            // character listed that grantee's pending grants, with the owner's
            // identity, across tenants (round-8 R8-S4).
            granteeEmail: { in: [sessionEmail], mode: "insensitive" },
            status: EA_STATUS.PENDING,
          },
        ],
      },
      include: {
        owner: { select: { id: true, name: true, email: true, image: true } },
        grantee: { select: { id: true, name: true, email: true, image: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
  BYPASS_GRANT.EMERGENCY_ACCESS_GRANT_LOOKUP);

  const result = grants.map((g) => ({
    id: g.id,
    ownerId: g.ownerId,
    granteeId: g.granteeId,
    granteeEmail: g.granteeEmail,
    status: g.status,
    waitDays: g.waitDays,
    keyAlgorithm: g.keyAlgorithm,
    requestedAt: g.requestedAt?.toISOString() ?? null,
    activatedAt: g.activatedAt?.toISOString() ?? null,
    waitExpiresAt: g.waitExpiresAt?.toISOString() ?? null,
    revokedAt: g.revokedAt?.toISOString() ?? null,
    createdAt: g.createdAt.toISOString(),
    // Token hash is never exposed — plaintext token only returned at creation time
    owner: g.owner,
    grantee: g.grantee,
  }));

  return NextResponse.json(result);
}

export const POST = withRequestLog(handlePOST);
export const GET = withRequestLog(handleGET);
