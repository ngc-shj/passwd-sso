import type { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { API_ERROR } from "@/lib/http/api-error-codes";
import type { ApiErrorCode } from "@/lib/http/api-error-codes";
import { errorResponse } from "@/lib/http/api-response";
import { footholdWriteErrorResponse } from "@/lib/http/lock-conflict-response";
import { ServiceAccountRefusal } from "@/lib/services/service-account-service";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";
import type { TeamSaWriterRefusal } from "@/lib/tenant/foothold-write-gate";

/** lockTeamServiceAccountWriter's refusals: each a 403 (C3). */
const TEAM_SA_WRITER_REFUSAL_CODE: Readonly<Record<TeamSaWriterRefusal, ApiErrorCode>> = {
  [TEAM_SA_WRITER_REFUSAL.TENANT_AUTHORITY]: API_ERROR.FORBIDDEN,
  [TEAM_SA_WRITER_REFUSAL.TEAM_ROLE]: API_ERROR.FORBIDDEN,
  [TEAM_SA_WRITER_REFUSAL.TEAM_KEY]: API_ERROR.SA_TEAM_KEY_REQUIRED,
  [TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED]: API_ERROR.SA_TEAM_MANAGEMENT_DISABLED,
};

/**
 * The catch-arm answer for a service-account write transaction on either
 * surface: a lifecycle refusal, a refused team writer, or what
 * footholdWriteErrorResponse answers (a refused tenant actor, a revoked
 * session, a lock conflict — a bounded wait that ran out on a team row or on
 * the actor's team membership row throws TeamRotationInProgressError and
 * answers TEAM_BUSY). With `nameConflict`, a unique violation is the tenant-wide
 * name (SA_NAME_CONFLICT). Null for any other error, which the caller rethrows.
 */
export function serviceAccountWriteErrorResponse(
  e: unknown,
  options: { nameConflict?: boolean } = {},
): NextResponse | null {
  if (e instanceof ServiceAccountRefusal) return errorResponse(e.code);
  if (e instanceof TeamSaWriterRefused) return errorResponse(TEAM_SA_WRITER_REFUSAL_CODE[e.reason]);
  const foothold = footholdWriteErrorResponse(e);
  if (foothold) return foothold;
  if (options.nameConflict && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    return errorResponse(API_ERROR.SA_NAME_CONFLICT);
  }
  return null;
}
