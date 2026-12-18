import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { validateV1Auth } from "@/lib/auth/session/v1-auth";
import { withRequestLog } from "@/lib/http/with-request-log";
import { withTenantRls } from "@/lib/tenant-rls";
import { saGrantFetchLimiter } from "@/lib/security/rate-limiters";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { SA_TOKEN_SCOPE } from "@/lib/constants/auth/service-account";
import { enforceAccessRestriction } from "@/lib/auth/policy/access-restriction";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { ACTOR_TYPE } from "@/lib/constants/audit/audit";
import { withNoStore } from "@/lib/http/cache-headers";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse } from "@/lib/http/api-response";
import { classifySaGrant } from "@/lib/team/sa-grant-status";
import { getLogger } from "@/lib/logger";
import { errorLogFields } from "@/lib/logger/error-fields";

// GET /api/v1/sa/grants — the calling service account's grants and their status
async function handleGET(req: NextRequest) {
  const authResult = await validateV1Auth(req, SA_TOKEN_SCOPE.GRANTS_READ);
  if (!authResult.ok) return withNoStore(authResult.response);
  // The surface serves service accounts only.
  if (authResult.data.actorType !== "service_account") {
    return withNoStore(errorResponse(API_ERROR.API_KEY_SCOPE_INSUFFICIENT));
  }
  const { tenantId, serviceAccountId } = authResult.data;

  const denied = await enforceAccessRestriction(req, SYSTEM_ACTOR_ID, tenantId, ACTOR_TYPE.SERVICE_ACCOUNT);
  if (denied) return withNoStore(denied);

  // Keyed by the account, so minting new tokens does not reset it.
  const blocked = await checkRateLimitOrFail({
    req,
    limiter: saGrantFetchLimiter,
    key: `rl:sa_grant:${serviceAccountId}`,
    scope: "v1.sa_grants",
    userId: null,
    tenantId,
  });
  if (blocked) return withNoStore(blocked);

  let rows;
  try {
    rows = await withTenantRls(prisma, tenantId, async (tx) =>
      tx.serviceAccountEntryGrant.findMany({
        where: { serviceAccountId, tenantId },
        select: {
          entryId: true,
          teamId: true,
          itemKeyId: true,
          recipientKeyFingerprint: true,
          invalidatedAt: true,
          invalidatedReason: true,
          entry: { select: { itemKeyId: true, deletedAt: true } },
          serviceAccount: { select: { isActive: true, ecdhPublicKeyFingerprint: true } },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    );
  } catch (err) {
    getLogger().error({ error: errorLogFields(err), serviceAccountId }, "v1.sa_grants.list_failed");
    return withNoStore(errorResponse(API_ERROR.SERVICE_UNAVAILABLE));
  }

  return withNoStore(
    NextResponse.json({
      serviceAccountId,
      grants: rows.map((g) => ({
        entryId: g.entryId,
        teamId: g.teamId,
        ...classifySaGrant(g, g.entry, g.serviceAccount),
      })),
    }),
  );
}

export const GET = withRequestLog(handleGET);
