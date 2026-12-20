import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { requireTeamPermission } from "@/lib/auth/access/team-auth";
import { TEAM_PERMISSION } from "@/lib/constants";
import { withTenantRls } from "@/lib/tenant-rls";
import { withRequestLog } from "@/lib/http/with-request-log";
import { parseBody } from "@/lib/http/parse-body";
import { NO_STORE_HEADERS } from "@/lib/http/cache-headers";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { errorResponseWithMessage, handleAuthError, notFound, rateLimited, unauthorized } from "@/lib/http/api-response";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { MS_PER_HOUR } from "@/lib/constants/time";
import { saTeamTokenCreateSchema } from "@/lib/validations/service-account";
import { resolveTeamServiceAccountScope } from "@/lib/team/team-service-account-scope";
import { teamSaManageReadKey, teamSaManageReadLimiter } from "@/lib/security/rate-limiters";
import {
  clampTokenExpiry,
  findServiceAccountInScope,
  listServiceAccountTokens,
  mintSaToken,
  teamCreateServiceAccountToken,
} from "@/lib/services/service-account-service";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";

type RouteContext = { params: Promise<{ teamId: string; saId: string }> };

export const runtime = "nodejs";

// Fail-open like the tenant token POST, which has no limiter (plan C5).
const teamSaTokenLimiter = createRateLimiter({
  windowMs: MS_PER_HOUR,
  max: 20,
});

// GET /api/teams/[teamId]/service-accounts/[saId]/tokens — The SA's tokens and their creator status
async function handleGET(req: NextRequest, { params }: RouteContext) {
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

  // The manage list's budget: one key across the team admins' SA reads.
  const rl = await teamSaManageReadLimiter.check(teamSaManageReadKey(teamId, actorUserId));
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  const tokens = await withTenantRls(prisma, scope.tenantId, async (tx) =>
    (await findServiceAccountInScope(tx, scope, saId)) ? listServiceAccountTokens(tx, scope, saId) : null,
  );
  if (!tokens) return notFound();

  return NextResponse.json(tokens);
}

// POST /api/teams/[teamId]/service-accounts/[saId]/tokens — Issue a team token (FR4 scopes)
async function handlePOST(req: NextRequest, { params }: RouteContext) {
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

  // @stepup id:team-sa-token-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, actorUserId);
  if (stepUpError) return stepUpError;

  const rl = await teamSaTokenLimiter.check(`rl:team_sa_token:${teamId}:${actorUserId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  const sa = await withTenantRls(prisma, scope.tenantId, async (tx) =>
    findServiceAccountInScope(tx, scope, saId),
  );
  if (!sa) return notFound();
  if (!sa.isActive) {
    return errorResponseWithMessage(API_ERROR.SA_INACTIVE, "Service account is inactive");
  }

  const result = await parseBody(req, saTeamTokenCreateSchema);
  if (!result.ok) return result.response;

  const minted = mintSaToken();
  const expiresAt = clampTokenExpiry(new Date(result.data.expiresAt), sa.tenant?.saTokenMaxExpiryDays);

  let token;
  try {
    token = await withTenantRls(prisma, scope.tenantId, async (tx) =>
      teamCreateServiceAccountToken(tx, { req, scope, actorId: actorUserId }, saId, {
        name: result.data.name,
        scope: result.data.scope,
        expiresAt,
        minted,
      }),
    );
  } catch (err) {
    const response = serviceAccountWriteErrorResponse(err);
    if (response) return response;
    throw err;
  }

  // Return plaintext token only once — no-store prevents caching of sensitive token
  return NextResponse.json(
    {
      id: token.id,
      token: minted.plaintext,
      name: token.name,
      scope: token.scope,
      prefix: token.prefix,
      expiresAt: token.expiresAt,
      createdAt: token.createdAt,
    },
    { status: 201, headers: { ...NO_STORE_HEADERS } },
  );
}

export const GET = withRequestLog(handleGET);
export const POST = withRequestLog(handlePOST);
