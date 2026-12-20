import type { NextResponse } from "next/server";
import { forbidden, notFound } from "@/lib/http/api-response";
import { withTeamTenantRls } from "@/lib/tenant-context";
import { holdsTenantAuthority } from "@/lib/tenant/creator-authority";
import { readTenantRows } from "@/lib/team/tenant-departure-read";
import type { ServiceAccountScope } from "@/lib/services/service-account-scope";

export type TeamServiceAccountActor = {
  actorUserId: string;
  scope: Extract<ServiceAccountScope, { kind: "team" }>;
};

/**
 * The team service-account scope for an actor the handler has already
 * authenticated and passed through `requireTeamPermission(…, TEAM_UPDATE)`
 * (docs/archive/review/team-admin-service-accounts-plan.md C2; the handler
 * calls it itself so team-route-auth-reach.test.ts sees the gate). Adds D3:
 * the actor must hold an active row in the team's own tenant (403 otherwise),
 * and the scope's tenantId is the team row's, never the session's. The policy
 * is not checked here: list, view and containment stay open while it is off
 * (C3 checks it under lock for the rest).
 */
export async function resolveTeamServiceAccountScope(
  actorUserId: string,
  teamId: string,
): Promise<TeamServiceAccountActor | NextResponse> {
  let resolved: { tenantId: string; holdsTenantRow: boolean };
  try {
    resolved = await withTeamTenantRls(teamId, async (tenantId, tx) => {
      const rows = await readTenantRows(tx, tenantId, [actorUserId]);
      return { tenantId, holdsTenantRow: holdsTenantAuthority(rows.get(actorUserId), null) };
    });
  } catch (e) {
    // The team row vanished between the membership check and here.
    if (e instanceof Error && e.message === "TENANT_NOT_RESOLVED") return notFound();
    throw e;
  }
  if (!resolved.holdsTenantRow) return forbidden();

  return { actorUserId, scope: { kind: "team", tenantId: resolved.tenantId, teamId } };
}
