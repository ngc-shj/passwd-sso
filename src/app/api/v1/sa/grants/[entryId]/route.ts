import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { validateV1Auth } from "@/lib/auth/session/v1-auth";
import { withRequestLog } from "@/lib/http/with-request-log";
import { withTenantRls } from "@/lib/tenant-rls";
import { saGrantFetchLimiter } from "@/lib/security/rate-limiters";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { SA_TOKEN_SCOPE } from "@/lib/constants/auth/service-account";
import { enforceAccessRestriction } from "@/lib/auth/policy/access-restriction";
import { SYSTEM_ACTOR_ID } from "@/lib/constants/app";
import { ACTOR_TYPE, AUDIT_SCOPE } from "@/lib/constants/audit/audit";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE } from "@/lib/constants";
import { buildOutboxPayload, extractRequestMeta } from "@/lib/audit/audit";
import { enqueueAuditInTx } from "@/lib/audit/audit-outbox";
import { withNoStore } from "@/lib/http/cache-headers";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponse, notFound } from "@/lib/http/api-response";
import { getLogger } from "@/lib/logger";
import { errorLogFields } from "@/lib/logger/error-fields";
import { classifySaGrant, SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";

type RouteContext = { params: Promise<{ entryId: string }> };

// GET /api/v1/sa/grants/[entryId] — the entry's ciphertext and the grant's
// wrapped ItemKey, when the grant is live
async function handleGET(req: NextRequest, { params }: RouteContext) {
  const authResult = await validateV1Auth(req, SA_TOKEN_SCOPE.GRANTS_READ);
  if (!authResult.ok) return withNoStore(authResult.response);
  // The surface serves service accounts only.
  if (authResult.data.actorType !== "service_account") {
    return withNoStore(errorResponse(API_ERROR.API_KEY_SCOPE_INSUFFICIENT));
  }
  const { tenantId, serviceAccountId } = authResult.data;

  const denied = await enforceAccessRestriction(req, SYSTEM_ACTOR_ID, tenantId, ACTOR_TYPE.SERVICE_ACCOUNT);
  if (denied) return withNoStore(denied);

  // Keyed by the account, so minting new tokens does not reset it. Bounds
  // probing for entry ids too: 404 writes nothing durable.
  const blocked = await checkRateLimitOrFail({
    req,
    limiter: saGrantFetchLimiter,
    key: `rl:sa_grant:${serviceAccountId}`,
    scope: "v1.sa_grants",
    userId: null,
    tenantId,
  });
  if (blocked) return withNoStore(blocked);

  const { entryId } = await params;
  if (!z.string().uuid().safeParse(entryId).success) return withNoStore(notFound());

  const meta = extractRequestMeta(req);

  let result;
  try {
    // The audit row is enqueued in the transaction that reads the grant: if it
    // cannot be written, the transaction fails and nothing is served.
    result = await withTenantRls(prisma, tenantId, async (tx) => {
      const grant = await tx.serviceAccountEntryGrant.findUnique({
        where: { serviceAccountId_entryId: { serviceAccountId, entryId } },
        select: {
          serviceAccountId: true,
          teamId: true,
          itemKeyId: true,
          recipientKeyFingerprint: true,
          ephemeralPublicKey: true,
          hkdfSalt: true,
          encryptedItemKey: true,
          itemKeyIv: true,
          itemKeyAuthTag: true,
          wrapVersion: true,
          invalidatedAt: true,
          invalidatedReason: true,
          entry: {
            select: {
              id: true,
              teamId: true,
              encryptedBlob: true,
              blobIv: true,
              blobAuthTag: true,
              aadVersion: true,
              itemKeyVersion: true,
              itemKeyId: true,
              deletedAt: true,
            },
          },
          serviceAccount: { select: { isActive: true, ecdhPublicKeyFingerprint: true } },
        },
      });
      // Another account's, another tenant's (RLS) or no grant: all 404.
      if (!grant) return { kind: "none" } as const;

      const verdict = classifySaGrant(grant, grant.entry, grant.serviceAccount);
      const live = verdict.status === SA_GRANT_STATUS.LIVE;
      await enqueueAuditInTx(
        tx,
        tenantId,
        buildOutboxPayload({
          scope: AUDIT_SCOPE.TEAM,
          userId: SYSTEM_ACTOR_ID,
          actorType: ACTOR_TYPE.SERVICE_ACCOUNT,
          serviceAccountId,
          teamId: grant.teamId,
          action: live ? AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS : AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS_REFUSED,
          targetType: AUDIT_TARGET_TYPE.TEAM_PASSWORD_ENTRY,
          targetId: entryId,
          metadata: { entryId },
          ip: meta.ip,
          userAgent: meta.userAgent,
        }),
      );
      if (!live) return { kind: "refused", verdict } as const;

      const { entry } = grant;
      return {
        kind: "live",
        body: {
          entry: {
            id: entry.id,
            teamId: entry.teamId,
            encryptedBlob: entry.encryptedBlob,
            blobIv: entry.blobIv,
            blobAuthTag: entry.blobAuthTag,
            aadVersion: entry.aadVersion,
            itemKeyVersion: entry.itemKeyVersion,
            itemKeyId: entry.itemKeyId,
          },
          grant: {
            serviceAccountId: grant.serviceAccountId,
            itemKeyId: grant.itemKeyId,
            ephemeralPublicKey: grant.ephemeralPublicKey,
            hkdfSalt: grant.hkdfSalt,
            encryptedItemKey: grant.encryptedItemKey,
            itemKeyIv: grant.itemKeyIv,
            itemKeyAuthTag: grant.itemKeyAuthTag,
            wrapVersion: grant.wrapVersion,
          },
        },
      } as const;
    });
  } catch (err) {
    // Includes a failed audit enqueue: no body, no status detail.
    getLogger().error({ error: errorLogFields(err), serviceAccountId }, "v1.sa_grants.fetch_failed");
    return withNoStore(errorResponse(API_ERROR.SERVICE_UNAVAILABLE));
  }

  if (result.kind === "none") return withNoStore(notFound());
  if (result.kind === "refused") {
    return withNoStore(
      // Under `details`: the error envelope admits no other top-level fields.
      errorResponse(API_ERROR.SA_GRANT_NOT_LIVE, undefined, {
        details: { status: result.verdict.status, reason: result.verdict.reason },
      }),
    );
  }
  return withNoStore(NextResponse.json(result.body));
}

export const GET = withRequestLog(handleGET);
