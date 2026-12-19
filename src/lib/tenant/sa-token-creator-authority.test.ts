import { describe, it, expect, vi } from "vitest";
import {
  SA_TOKEN_CREATOR_REFUSAL,
  isSaTokenCreatorAccepted,
  saTokenCreatorAuthorizedOf,
  saTokenCreatorVerdicts,
  type SaTokenCreatorInput,
} from "./sa-token-creator-authority";

const T0 = new Date("2026-01-01T00:00:00Z");
const T1 = new Date("2026-02-01T00:00:00Z");
const T2 = new Date("2026-03-01T00:00:00Z");

type TenantRow = { userId: string; role: "OWNER" | "ADMIN" | "MEMBER"; deactivatedAt: Date | null };
type TeamRow = { teamId: string; userId: string; role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER"; admittedAt: Date | null; createdAt: Date };

function txWith(tenant: TenantRow[], team: TeamRow[] = [], departures: { userId: string; departedAt: Date }[] = []) {
  const teamFindMany = vi.fn().mockResolvedValue(team);
  return {
    tx: {
      tenantMember: { findMany: vi.fn().mockResolvedValue(tenant) },
      tenantMemberDeparture: { findMany: vi.fn().mockResolvedValue(departures) },
      teamMember: { findMany: teamFindMany },
    } as never,
    teamFindMany,
  };
}

const token = (over: Partial<SaTokenCreatorInput> = {}): SaTokenCreatorInput => ({
  id: "tok",
  createdById: "u1",
  createdAt: T1,
  issuedVia: "TENANT",
  creatorUnrecorded: false,
  serviceAccount: { teamId: null },
  ...over,
});
const teamToken = (over: Partial<SaTokenCreatorInput> = {}) =>
  token({ issuedVia: "TEAM", serviceAccount: { teamId: "team1" }, ...over });
const admin = (role: TeamRow["role"] = "ADMIN", admittedAt: Date | null = T0): TeamRow => ({
  teamId: "team1", userId: "u1", role, admittedAt, createdAt: T0,
});

async function verdict(
  t: SaTokenCreatorInput,
  tenant: TenantRow[],
  team: TeamRow[] = [],
  departures: { userId: string; departedAt: Date }[] = [],
) {
  const { tx } = txWith(tenant, team, departures);
  return (await saTokenCreatorVerdicts(tx, "tenant-1", [t])).get("tok");
}

describe("saTokenCreatorVerdicts: NULL creator", () => {
  it("accepts a legacy token minted before creators were recorded", async () => {
    expect(await verdict(token({ createdById: null, creatorUnrecorded: true }), [])).toBe("legacy");
  });

  it("refuses a NULL creator without creator_unrecorded (deleted creator, or the rollout window)", async () => {
    expect(await verdict(token({ createdById: null }), [])).toBe(SA_TOKEN_CREATOR_REFUSAL.CREATOR_UNKNOWN);
  });
});

describe("saTokenCreatorVerdicts: TENANT", () => {
  it.each(["OWNER", "ADMIN"] as const)("authorizes an active %s", async (role) => {
    expect(await verdict(token(), [{ userId: "u1", role, deactivatedAt: null }])).toBe("authorized");
  });

  it("refuses a creator demoted to MEMBER", async () => {
    expect(await verdict(token(), [{ userId: "u1", role: "MEMBER", deactivatedAt: null }])).toBe(SA_TOKEN_CREATOR_REFUSAL.TENANT_AUTHORITY);
  });

  it("refuses a deleted creator (no tenant row)", async () => {
    expect(await verdict(token(), [])).toBe(SA_TOKEN_CREATOR_REFUSAL.TENANT_AUTHORITY);
  });

  it("refuses a creator who departed after the token and came back", async () => {
    expect(await verdict(token(), [{ userId: "u1", role: "ADMIN", deactivatedAt: null }], [], [{ userId: "u1", departedAt: T2 }]))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.DEPARTED);
  });

  it("authorizes a creator who departed and returned before the token was created", async () => {
    expect(await verdict(token(), [{ userId: "u1", role: "ADMIN", deactivatedAt: null }], [], [{ userId: "u1", departedAt: T0 }]))
      .toBe("authorized");
  });

  it("does not let team authority stand in for tenant authority", async () => {
    expect(await verdict(token(), [{ userId: "u1", role: "MEMBER", deactivatedAt: null }], [admin("OWNER")]))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.TENANT_AUTHORITY);
  });
});

describe("saTokenCreatorVerdicts: TEAM", () => {
  const tenantMember = [{ userId: "u1", role: "MEMBER" as const, deactivatedAt: null }];

  it("authorizes a team ADMIN who is a tenant MEMBER", async () => {
    expect(await verdict(teamToken(), tenantMember, [admin()])).toBe("authorized");
  });

  it("refuses a token on an SA bound to no team", async () => {
    expect(await verdict(teamToken({ serviceAccount: { teamId: null } }), tenantMember, [admin()]))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.SA_UNBOUND);
  });

  it("refuses a creator without an active tenant row", async () => {
    expect(await verdict(teamToken(), [{ userId: "u1", role: "OWNER", deactivatedAt: T2 }], [admin()]))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.TENANT_AUTHORITY);
  });

  it("refuses a tenant departure after the token", async () => {
    expect(await verdict(teamToken(), tenantMember, [admin()], [{ userId: "u1", departedAt: T2 }]))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.DEPARTED);
  });

  it.each(["MEMBER", "VIEWER"] as const)("refuses a creator demoted to %s", async (role) => {
    expect(await verdict(teamToken(), tenantMember, [admin(role)])).toBe(SA_TOKEN_CREATOR_REFUSAL.TEAM_ROLE);
  });

  it("refuses a creator no longer in the team", async () => {
    expect(await verdict(teamToken(), tenantMember, [])).toBe(SA_TOKEN_CREATOR_REFUSAL.TEAM_ROLE);
  });

  it("does not let tenant authority stand in for team authority", async () => {
    expect(await verdict(teamToken(), [{ userId: "u1", role: "OWNER", deactivatedAt: null }], []))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.TEAM_ROLE);
  });

  it("refuses a creator removed and re-added after the token (re-admission)", async () => {
    expect(await verdict(teamToken(), tenantMember, [admin("ADMIN", T2)])).toBe(SA_TOKEN_CREATOR_REFUSAL.TEAM_READMITTED);
  });

  it("accepts a membership admitted exactly when the token was created", async () => {
    expect(await verdict(teamToken(), tenantMember, [admin("ADMIN", T1)])).toBe("authorized");
  });

  it("falls back to created_at when admitted_at is NULL", async () => {
    const row = { ...admin("ADMIN", null), createdAt: T2 };
    expect(await verdict(teamToken(), tenantMember, [row])).toBe(SA_TOKEN_CREATOR_REFUSAL.TEAM_READMITTED);
  });

  it("refuses a leftover membership: departed the tenant at or after admission, before the token", async () => {
    const departedBetween = new Date("2026-01-15T00:00:00Z");
    expect(await verdict(teamToken(), tenantMember, [admin("ADMIN", T0)], [{ userId: "u1", departedAt: departedBetween }]))
      .toBe(SA_TOKEN_CREATOR_REFUSAL.TEAM_LEFTOVER);
  });

  it("matches memberships whatever the creator id's case", async () => {
    const t = teamToken({ createdById: "U1" });
    const { tx } = txWith([{ userId: "u1", role: "MEMBER", deactivatedAt: null }], [admin()]);
    expect((await saTokenCreatorVerdicts(tx, "tenant-1", [t])).get("tok")).toBe("authorized");
  });

  it("reads only active memberships in the tenant, of the TEAM tokens' teams and creators", async () => {
    const { tx, teamFindMany } = txWith(tenantMember, [admin()]);
    await saTokenCreatorVerdicts(tx, "tenant-1", [teamToken({ id: "a" }), teamToken({ id: "b" }), token({ id: "c" })]);
    expect(teamFindMany).toHaveBeenCalledTimes(1);
    expect(teamFindMany.mock.calls[0][0].where).toEqual({
      tenantId: "tenant-1",
      deactivatedAt: null,
      teamId: { in: ["team1"] },
      userId: { in: ["u1"] },
    });
  });

  it("reads no memberships when no token is a TEAM token", async () => {
    const { tx, teamFindMany } = txWith([{ userId: "u1", role: "ADMIN", deactivatedAt: null }]);
    await saTokenCreatorVerdicts(tx, "tenant-1", [token()]);
    expect(teamFindMany).not.toHaveBeenCalled();
  });
});

describe("verdict helpers", () => {
  it("answers creatorAuthorized null for legacy, true only for authorized", () => {
    expect(saTokenCreatorAuthorizedOf("legacy")).toBeNull();
    expect(saTokenCreatorAuthorizedOf("authorized")).toBe(true);
    expect(saTokenCreatorAuthorizedOf(SA_TOKEN_CREATOR_REFUSAL.TEAM_ROLE)).toBe(false);
    expect(saTokenCreatorAuthorizedOf(undefined)).toBe(false);
  });

  it("accepts legacy and authorized only; a missing verdict is refused", () => {
    expect(isSaTokenCreatorAccepted("legacy")).toBe(true);
    expect(isSaTokenCreatorAccepted("authorized")).toBe(true);
    expect(isSaTokenCreatorAccepted(SA_TOKEN_CREATOR_REFUSAL.DEPARTED)).toBe(false);
    expect(isSaTokenCreatorAccepted(undefined)).toBe(false);
  });
});
