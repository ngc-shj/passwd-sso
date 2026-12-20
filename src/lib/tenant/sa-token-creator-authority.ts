/**
 * Whether a service-account token's creator still holds the authority it was
 * issued under (docs/archive/review/team-admin-service-accounts-plan.md C4).
 * The one adjudicator: the token validator and both token lists decide here.
 *
 * Import-safe on purpose, like creator-authority.ts: no @/lib/prisma, no
 * tenant-auth.ts / team-auth.ts.
 */

import type { Prisma, SaTokenIssuer, TeamRole } from "@prisma/client";
import { hasTeamPermission } from "@/lib/auth/access/team-permissions";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { TEAM_PERMISSION } from "@/lib/constants/team/team-permission";
import { holdsTenantAuthority } from "@/lib/tenant/creator-authority";
import {
  actorDepartedSinceAdmission,
  departedSince,
  readTenantRows,
} from "@/lib/team/tenant-departure-read";

export type SaTokenCreatorInput = {
  id: string;
  createdById: string | null;
  createdAt: Date;
  issuedVia: SaTokenIssuer;
  creatorUnrecorded: boolean;
  serviceAccount: { teamId: string | null };
};

export const SA_TOKEN_CREATOR_REFUSAL = {
  /** NULL creator on a token minted after creators began to be recorded. */
  CREATOR_UNKNOWN: "creator_unknown",
  /** No active tenant row, or (TENANT) a role without SERVICE_ACCOUNT_MANAGE. */
  TENANT_AUTHORITY: "tenant_authority",
  /** Left the tenant at or after the token was created. */
  DEPARTED: "departed",
  /** A TEAM token on an SA bound to no team. */
  SA_UNBOUND: "sa_unbound",
  /** No active membership of the SA's team holding TEAM_UPDATE. */
  TEAM_ROLE: "team_role",
  /** The current membership began after the token was created (re-admission). */
  TEAM_READMITTED: "team_readmitted",
  /** The membership is a leftover: departed the tenant since admission. */
  TEAM_LEFTOVER: "team_leftover",
} as const;
export type SaTokenCreatorRefusal = (typeof SA_TOKEN_CREATOR_REFUSAL)[keyof typeof SA_TOKEN_CREATOR_REFUSAL];

/**
 * "legacy" — a NULL creator on a token predating creator recording;
 * "authorized" — the creator holds the issuing authority now;
 * otherwise the refusal reason.
 */
export type SaTokenCreatorVerdict = "legacy" | "authorized" | SaTokenCreatorRefusal;

/** The creatorAuthorized a token list answers: legacy rows answer null. */
export function saTokenCreatorAuthorizedOf(verdict: SaTokenCreatorVerdict | undefined): boolean | null {
  if (verdict === "legacy") return null;
  return verdict === "authorized";
}

/** Whether the token may be used. Callers read a missing entry as refused. */
export function isSaTokenCreatorAccepted(verdict: SaTokenCreatorVerdict | undefined): boolean {
  return verdict === "legacy" || verdict === "authorized";
}

type TeamMembershipRow = { teamId: string; userId: string; role: TeamRole; admittedAt: Date | null; createdAt: Date };

/**
 * One verdict per token id, from unique-key point lookups: the creators'
 * tenant rows (tenant_members_tenant_id_user_id_key) and, for TEAM tokens,
 * their active memberships of the SAs' teams (team_members (team_id, user_id)).
 * MUST run with read access to tenant_members, tenant_member_departures and
 * team_members of `tenantId` (its RLS context, or a bypass naming them).
 */
export async function saTokenCreatorVerdicts(
  tx: Pick<Prisma.TransactionClient, "tenantMember" | "tenantMemberDeparture" | "teamMember">,
  tenantId: string,
  tokens: readonly SaTokenCreatorInput[],
): Promise<Map<string, SaTokenCreatorVerdict>> {
  const creatorIds = [...new Set(tokens.flatMap((t) => (t.createdById === null ? [] : [t.createdById])))];
  const tenantRows = await readTenantRows(tx, tenantId, creatorIds);

  // The TEAM tokens' teams and creators, read in one statement over the
  // (team_id, user_id) unique index; a pair no token needs is never looked up.
  const teamPairs = tokens.flatMap((t) =>
    t.issuedVia === "TEAM" && t.createdById !== null && t.serviceAccount.teamId !== null
      ? [{ teamId: t.serviceAccount.teamId, userId: t.createdById.toLowerCase() }]
      : [],
  );
  const teamIds = [...new Set(teamPairs.map((p) => p.teamId))];
  const teamCreatorIds = [...new Set(teamPairs.map((p) => p.userId))];
  const memberships: TeamMembershipRow[] =
    teamPairs.length === 0
      ? []
      : await tx.teamMember.findMany({
          where: { tenantId, deactivatedAt: null, teamId: { in: teamIds }, userId: { in: teamCreatorIds } },
          select: { teamId: true, userId: true, role: true, admittedAt: true, createdAt: true },
        });
  const membershipOf = new Map(memberships.map((m) => [`${m.teamId}:${m.userId.toLowerCase()}`, m]));

  const verdicts = new Map<string, SaTokenCreatorVerdict>();
  for (const t of tokens) verdicts.set(t.id, verdictOf(t, tenantRows, membershipOf));
  return verdicts;
}

function verdictOf(
  t: SaTokenCreatorInput,
  tenantRows: Awaited<ReturnType<typeof readTenantRows>>,
  membershipOf: ReadonlyMap<string, TeamMembershipRow>,
): SaTokenCreatorVerdict {
  if (t.createdById === null) {
    return t.creatorUnrecorded ? "legacy" : SA_TOKEN_CREATOR_REFUSAL.CREATOR_UNKNOWN;
  }
  const row = tenantRows.get(t.createdById);

  if (t.issuedVia === "TENANT") {
    if (!holdsTenantAuthority(row, TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE)) return SA_TOKEN_CREATOR_REFUSAL.TENANT_AUTHORITY;
    if (departedSince(row, t.createdAt)) return SA_TOKEN_CREATOR_REFUSAL.DEPARTED;
    return "authorized";
  }

  // TEAM: tenant presence (no tenant permission) plus the team authority.
  // Tenant authority never stands in for team authority, nor the reverse.
  const teamId = t.serviceAccount.teamId;
  if (teamId === null) return SA_TOKEN_CREATOR_REFUSAL.SA_UNBOUND;
  if (!holdsTenantAuthority(row, null)) return SA_TOKEN_CREATOR_REFUSAL.TENANT_AUTHORITY;
  if (departedSince(row, t.createdAt)) return SA_TOKEN_CREATOR_REFUSAL.DEPARTED;
  const membership = membershipOf.get(`${teamId}:${t.createdById.toLowerCase()}`);
  if (!membership || !hasTeamPermission(membership.role, TEAM_PERMISSION.TEAM_UPDATE)) {
    return SA_TOKEN_CREATOR_REFUSAL.TEAM_ROLE;
  }
  const admittedAt = membership.admittedAt ?? membership.createdAt;
  if (admittedAt.getTime() > t.createdAt.getTime()) return SA_TOKEN_CREATOR_REFUSAL.TEAM_READMITTED;
  if (actorDepartedSinceAdmission(row, admittedAt)) return SA_TOKEN_CREATOR_REFUSAL.TEAM_LEFTOVER;
  return "authorized";
}
