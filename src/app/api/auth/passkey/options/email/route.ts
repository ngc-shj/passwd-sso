import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getRedis } from "@/lib/redis";
import { prisma } from "@/lib/prisma";
import { withBypassRls } from "@/lib/tenant-rls";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { resolveOwningTenantIdFromClient } from "@/lib/tenant-context";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { withRequestLog } from "@/lib/http/with-request-log";
import { errorResponse } from "@/lib/http/api-response";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { parseBody } from "@/lib/http/parse-body";
import { assertOrigin } from "@/lib/auth/session/csrf";
import { NIL_UUID } from "@/lib/constants/app";
import { extractClientIp } from "@/lib/auth/policy/ip-access";
import { checkIpRateLimit } from "@/lib/security/ip-rate-limit";
import { generateAuthenticationOpts, derivePrfSalt, generateChallengeId } from "@/lib/auth/webauthn/webauthn-server";
import { dummyCredentialIdsForEmail } from "@/lib/auth/webauthn/passkey-dummy-credentials";
import { EMAIL_MAX_LENGTH } from "@/lib/validations/common";
import { PASSKEY_DUMMY_CREDENTIALS_MAX } from "@/lib/validations/common.server";
import { MS_PER_MINUTE, SEC_PER_MINUTE } from "@/lib/constants/time";

export const runtime = "nodejs";

const rateLimiter = createRateLimiter({
  windowMs: MS_PER_MINUTE,
  max: 10,
  failClosedOnRedisError: true,
});

const CHALLENGE_TTL_SECONDS = 5 * SEC_PER_MINUTE;

const emailSchema = z.object({
  email: z.string().email().max(EMAIL_MAX_LENGTH),
});

// POST /api/auth/passkey/options/email
// Unauthenticated — generates authentication options with allowCredentials
// for a specific email's registered credentials (non-discoverable support).
async function handlePOST(req: NextRequest) {
  const originError = assertOrigin(req);
  if (originError) return originError;

  const rl = await checkIpRateLimit({
    ip: extractClientIp(req),
    pathname: req.nextUrl.pathname,
    scope: "webauthn_email_signin_opts",
    limiter: rateLimiter,
    boundUnknownIp: true,
  });
  const blocked = await checkRateLimitOrFail({
    req,
    result: rl,
    scope: "auth.passkey_options_email",
    userId: null,
  });
  if (blocked) return blocked;

  const redis = getRedis();
  if (!redis) {
    return errorResponse(API_ERROR.SERVICE_UNAVAILABLE);
  }

  const rpId = process.env.WEBAUTHN_RP_ID;
  if (!rpId) {
    return errorResponse(API_ERROR.SERVICE_UNAVAILABLE);
  }

  const result = await parseBody(req, emailSchema);
  if (!result.ok) return result.response;
  const { email } = result.data;

  // Look up user and their credentials (cross-tenant, unauthenticated)
  let credentialIds: string[];

  // The bootstrap check has to be against the tenant the user actually belongs
  // to. Traversing `user.tenant` follows the `User.tenantId` column, which is a
  // denormalized copy of the active membership with no invalidation — after SCIM
  // provisions the user into an SSO tenant it still points at the old bootstrap
  // one, and this gate is what keeps passkey sign-in out of SSO tenants.
  const user = await withBypassRls(prisma, async (tx) => {
    const found = await tx.user.findFirst({ where: { email }, select: { id: true } });
    // Timing: every read below runs whether or not the address matched (on the
    // nil id when it did not), so an unknown address costs the same round-trips
    // as a known one instead of returning after the first.
    //
    // An unresolvable tenant is treated as not-found, the same way the verify
    // route treats it. The comment below promises these two agree; splitting the
    // relation traversal into two reads made that arm reachable, and it landed on
    // the ALLOW side here while verify rejects — the credential list and PRF
    // salts would have been returned pre-auth on a state verify refuses.
    const tenantId = await resolveOwningTenantIdFromClient(tx, found?.id ?? NIL_UUID);
    const tenant = await tx.tenant.findUnique({
      where: { id: tenantId ?? NIL_UUID },
      select: { isBootstrap: true },
    });
    if (!found || !tenantId || !tenant) return null;
    return { id: found.id, tenant };
  }, BYPASS_GRANT.AUTH_SIGNIN_TENANT_LOOKUP);

  // SSO tenant users are rejected by the verify route's tenant guard,
  // so treat them the same as "not found" to avoid leaking info.
  if (user && user.tenant.isBootstrap) {
    const credentials = await withBypassRls(prisma, async (tx) =>
      tx.webAuthnCredential.findMany({
        where: { userId: user.id },
        select: { credentialId: true },
      }),
    BYPASS_GRANT.PASSKEY_EMAIL_OPTIONS);
    credentialIds = credentials.length > 0
      ? credentials.map((c) => c.credentialId)
      : dummyCredentialIdsForEmail(email);
  } else {
    // Timing mitigation: run a dummy DB query so the response time is
    // indistinguishable from the real-user path (prevents user enumeration
    // via timing oracle).
    await withBypassRls(prisma, async (tx) =>
      tx.webAuthnCredential.findMany({
        where: { userId: NIL_UUID },
        select: { credentialId: true },
        take: PASSKEY_DUMMY_CREDENTIALS_MAX,
      }),
    BYPASS_GRANT.PASSKEY_EMAIL_OPTIONS);
    credentialIds = dummyCredentialIdsForEmail(email);
  }

  // Everything below is the same for a real account and a stand-in, so that
  // nothing but the IDs themselves differs. Transports are omitted for all:
  // a real credential's hints (internal, hybrid, nfc...) against a stand-in's
  // would tell the two apart; without hints the browser offers every option.
  // Stand-in IDs are ordered among real ones by value, not by registration.
  const allowCredentials = [...credentialIds].sort().map((credentialId) => ({ credentialId, transports: [] }));
  const options = await generateAuthenticationOpts(allowCredentials);

  const challengeId = generateChallengeId();

  // Same Redis key pattern as discoverable flow — verify route is shared
  await redis.set(
    `webauthn:challenge:signin:${challengeId}`,
    options.challenge,
    "EX",
    CHALLENGE_TTL_SECONDS,
  );

  // Only the RP-global (v1) PRF salt, the same one the discoverable sign-in
  // requests. Per-credential v2 salts (evalByCredential) are keyed by real
  // credential IDs and exist only for real accounts, so offering them before
  // the assertion is verified disclosed both. A v2 credential signs in without
  // a PRF result here; the vault unlocks with its passkey after sign-in,
  // through the authenticated options that do carry evalByCredential.
  let prfSalt: string | null = null;
  try {
    prfSalt = derivePrfSalt();
  } catch {
    // PRF secret not configured — sign-in works without PRF
  }
  const prfExt = prfSalt ? { eval: { first: prfSalt } } : null;
  if (prfExt) {
    options.extensions = {
      ...options.extensions,
      prf: prfExt,
    } as unknown as typeof options.extensions;
  }

  return NextResponse.json({
    options,
    challengeId,
    prfSalt,
  });
}

export const POST = withRequestLog(handlePOST);
