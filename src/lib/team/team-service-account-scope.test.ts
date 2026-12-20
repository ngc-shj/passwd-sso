import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockWithTeamTenantRls, mockReadTenantRows } = vi.hoisted(() => ({
  mockWithTeamTenantRls: vi.fn(),
  mockReadTenantRows: vi.fn(),
}));

vi.mock("@/lib/tenant-context", () => ({ withTeamTenantRls: mockWithTeamTenantRls }));
vi.mock("@/lib/team/tenant-departure-read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/team/tenant-departure-read")>()),
  readTenantRows: mockReadTenantRows,
}));

import { resolveTeamServiceAccountScope } from "@/lib/team/team-service-account-scope";

const TEAM_ID = "team-1";
const TEAM_TENANT = "tenant-of-team";
const USER = "user-1";

const row = (overrides: Record<string, unknown> = {}) => ({
  hasRow: true, role: "MEMBER", deactivatedAt: null, departedAt: null, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockWithTeamTenantRls.mockImplementation(async (_teamId: string, fn: (t: string, tx: unknown) => unknown) => fn(TEAM_TENANT, {}));
  mockReadTenantRows.mockResolvedValue(new Map([[USER, row()]]));
});

describe("resolveTeamServiceAccountScope", () => {
  it("answers the team scope with the team row's tenant (D3) for a tenant MEMBER", async () => {
    const result = await resolveTeamServiceAccountScope(USER, TEAM_ID);
    expect(result).toEqual({ actorUserId: USER, scope: { kind: "team", tenantId: TEAM_TENANT, teamId: TEAM_ID } });
    expect(mockWithTeamTenantRls).toHaveBeenCalledWith(TEAM_ID, expect.any(Function));
    expect(mockReadTenantRows).toHaveBeenCalledWith(expect.anything(), TEAM_TENANT, [USER]);
  });

  it.each([
    ["no tenant row in the team's tenant", row({ hasRow: false, role: null })],
    ["a deactivated tenant row", row({ deactivatedAt: new Date() })],
  ])("answers 403 for %s (D3)", async (_l, tenantRow) => {
    mockReadTenantRows.mockResolvedValue(new Map([[USER, tenantRow]]));
    const result = await resolveTeamServiceAccountScope(USER, TEAM_ID);
    expect(result).toHaveProperty("status", 403);
  });

  it("answers 404 when the team row is gone", async () => {
    mockWithTeamTenantRls.mockRejectedValue(new Error("TENANT_NOT_RESOLVED"));
    const result = await resolveTeamServiceAccountScope(USER, TEAM_ID);
    expect(result).toHaveProperty("status", 404);
  });

  it("rethrows any other error", async () => {
    mockWithTeamTenantRls.mockRejectedValue(new Error("boom"));
    await expect(resolveTeamServiceAccountScope(USER, TEAM_ID)).rejects.toThrow("boom");
  });
});
