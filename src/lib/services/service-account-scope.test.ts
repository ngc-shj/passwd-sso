import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  activeTokenCount,
  lockServiceAccount,
  saListWhere,
  saTokenListWhere,
  saTokenWhere,
  saTokenUnrevokedWhere,
  saWhere,
  saWhereUnique,
  teamActiveSaCount,
  tenantActiveSaCount,
  type ServiceAccountScope,
} from "./service-account-scope";

const TENANT = { kind: "tenant", tenantId: "t1" } as const satisfies ServiceAccountScope;
const TEAM = { kind: "team", tenantId: "t1", teamId: "team1" } as const satisfies ServiceAccountScope;

describe("SA predicates", () => {
  it("binds the tenant in tenant scope and adds the team in team scope", () => {
    expect(saWhere(TENANT, "sa1")).toEqual({ id: "sa1", tenantId: "t1" });
    expect(saWhere(TEAM, "sa1")).toEqual({ id: "sa1", tenantId: "t1", teamId: "team1" });
    expect(saWhereUnique(TENANT, "sa1")).toEqual({ id: "sa1", tenantId: "t1" });
    expect(saWhereUnique(TEAM, "sa1")).toEqual({ id: "sa1", tenantId: "t1", teamId: "team1" });
  });

  it("filters lists by tenant, and by team in team scope", () => {
    expect(saListWhere(TENANT)).toEqual({ tenantId: "t1" });
    expect(saListWhere(TEAM)).toEqual({ tenantId: "t1", teamId: "team1" });
  });

  it("binds a token to the addressed SA and that SA to the scope", () => {
    expect(saTokenWhere(TEAM, "sa1", "tok1")).toEqual({
      id: "tok1",
      serviceAccountId: "sa1",
      serviceAccount: { id: "sa1", tenantId: "t1", teamId: "team1" },
    });
    expect(saTokenUnrevokedWhere(TENANT, "sa1", "tok1")).toEqual({
      id: "tok1",
      serviceAccountId: "sa1",
      serviceAccount: { id: "sa1", tenantId: "t1" },
      revokedAt: null,
    });
    expect(saTokenUnrevokedWhere(TEAM, "sa1", "tok1")).toEqual({
      id: "tok1",
      serviceAccountId: "sa1",
      serviceAccount: { id: "sa1", tenantId: "t1", teamId: "team1" },
      revokedAt: null,
    });
    expect(saTokenListWhere(TEAM, "sa1")).toEqual({
      serviceAccountId: "sa1",
      serviceAccount: { id: "sa1", tenantId: "t1", teamId: "team1" },
    });
  });
});

describe("counts", () => {
  const count = vi.fn();
  const tx = { serviceAccount: { count }, serviceAccountToken: { count } } as never;
  beforeEach(() => {
    count.mockReset();
    count.mockResolvedValue(3);
  });

  it("counts the tenant's active SAs, excluding the SA being activated", async () => {
    expect(await tenantActiveSaCount(tx, "t1", "sa1")).toBe(3);
    expect(count).toHaveBeenCalledWith({ where: { tenantId: "t1", isActive: true, id: { not: "sa1" } } });
    await tenantActiveSaCount(tx, "t1");
    expect(count).toHaveBeenLastCalledWith({ where: { tenantId: "t1", isActive: true } });
  });

  it("counts the team's active SAs within the team's tenant", async () => {
    await teamActiveSaCount(tx, "t1", "team1", "sa1");
    expect(count).toHaveBeenCalledWith({ where: { tenantId: "t1", teamId: "team1", isActive: true, id: { not: "sa1" } } });
  });

  it("counts unrevoked, unexpired tokens of the SA in scope", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T00:00:00Z") });
    try {
      await activeTokenCount(tx, TEAM, "sa1");
    } finally {
      vi.useRealTimers();
    }
    expect(count).toHaveBeenCalledWith({
      where: {
        serviceAccountId: "sa1",
        serviceAccount: { id: "sa1", tenantId: "t1", teamId: "team1" },
        revokedAt: null,
        expiresAt: { gt: new Date("2026-12-20T00:00:00Z") },
      },
    });
  });
});

describe("lockServiceAccount", () => {
  const queryRaw = vi.fn();
  const tx = { $queryRaw: queryRaw } as never;
  const row = {
    id: "sa1", is_active: true, team_id: "team1", deactivated_via: null,
    ecdh_public_key_fingerprint: null, ecdh_public_key_registered_at: null,
  };
  beforeEach(() => {
    queryRaw.mockReset();
    queryRaw.mockResolvedValue([row]);
  });
  const sqlOf = () => (queryRaw.mock.calls[0][0] as readonly string[]).join("?");
  const valuesOf = () => queryRaw.mock.calls[0].slice(1);

  it("locks FOR UPDATE or FOR SHARE by mode", async () => {
    await lockServiceAccount(tx, TEAM, "sa1", "update");
    expect(sqlOf()).toMatch(/FROM service_accounts[\s\S]*FOR UPDATE$/);
    queryRaw.mockClear();
    await lockServiceAccount(tx, TEAM, "sa1", "share");
    expect(sqlOf()).toMatch(/FROM service_accounts[\s\S]*FOR SHARE$/);
  });

  it("binds id, tenant and team in team scope", async () => {
    expect(await lockServiceAccount(tx, TEAM, "sa1", "update")).toEqual(row);
    expect(sqlOf()).toContain("team_id = ?::uuid");
    expect(valuesOf()).toEqual(["sa1", "t1", "team1", "team1"]);
  });

  it("binds no team in tenant scope", async () => {
    await lockServiceAccount(tx, TENANT, "sa1", "update");
    expect(valuesOf()).toEqual(["sa1", "t1", null, null]);
  });

  it("answers null for a missing or out-of-scope row", async () => {
    queryRaw.mockResolvedValue([]);
    expect(await lockServiceAccount(tx, TEAM, "sa1", "share")).toBeNull();
  });
});
