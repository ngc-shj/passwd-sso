import { describe, it, expect } from "vitest";
import { Prisma } from "@prisma/client";
import { serviceAccountWriteErrorResponse } from "@/lib/http/service-account-response";
import { ServiceAccountRefusal } from "@/lib/services/service-account-service";
import { TEAM_SA_WRITER_REFUSAL, TeamSaWriterRefused } from "@/lib/tenant/foothold-write-gate";
import { TeamRotationInProgressError } from "@/lib/team/team-key-rotation-lock";
import { UserAuthRevokedError } from "@/lib/auth/session/user-auth-serialization";
import { API_ERROR } from "@/lib/http/api-error-codes";

async function answer(e: unknown, options?: { nameConflict?: boolean }) {
  const res = serviceAccountWriteErrorResponse(e, options);
  return res ? { status: res.status, error: (await res.json()).error } : null;
}

describe("serviceAccountWriteErrorResponse", () => {
  it.each([
    [TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED, 403, API_ERROR.SA_TEAM_MANAGEMENT_DISABLED],
    [TEAM_SA_WRITER_REFUSAL.TEAM_KEY, 403, API_ERROR.SA_TEAM_KEY_REQUIRED],
    [TEAM_SA_WRITER_REFUSAL.TEAM_ROLE, 403, API_ERROR.FORBIDDEN],
    [TEAM_SA_WRITER_REFUSAL.TENANT_AUTHORITY, 403, API_ERROR.FORBIDDEN],
  ])("maps the team writer refusal %s to %i %s", async (reason, status, error) => {
    expect(await answer(new TeamSaWriterRefused(reason))).toEqual({ status, error });
  });

  it.each([
    [API_ERROR.SA_TENANT_FOOTPRINT, 403],
    [API_ERROR.SA_TENANT_DEACTIVATED, 403],
    [API_ERROR.SA_STATE_CHANGED, 409],
    [API_ERROR.SA_LIMIT_EXCEEDED, 409],
    [API_ERROR.NOT_FOUND, 404],
  ])("answers a lifecycle refusal %s with its status", async (code, status) => {
    expect(await answer(new ServiceAccountRefusal(code))).toEqual({ status, error: code });
  });

  it("answers a bounded lock wait that ran out (team row or membership row) with TEAM_BUSY", async () => {
    expect(await answer(new TeamRotationInProgressError())).toEqual({ status: 409, error: API_ERROR.TEAM_BUSY });
  });

  it("answers a revoked session with 401", async () => {
    expect(await answer(new UserAuthRevokedError("session"))).toEqual({ status: 401, error: API_ERROR.UNAUTHORIZED });
  });

  it("maps a unique violation to SA_NAME_CONFLICT only when asked", async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "7" });
    expect(await answer(p2002, { nameConflict: true })).toEqual({ status: 409, error: API_ERROR.SA_NAME_CONFLICT });
    expect(await answer(p2002)).toBeNull();
  });

  it("answers null for any other error", async () => {
    expect(await answer(new Error("boom"))).toBeNull();
  });
});
