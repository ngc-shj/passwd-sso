import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const { mockAuth, mockRequireTeamPermission, MockTeamAuthError, mockWithTeamTenantRls, mockFindMany, mockLimiterCheck } = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTeamPermission: vi.fn(),
  MockTeamAuthError: class MockTeamAuthError extends Error {
    status: number;
    constructor(message: string, status = 403) {
      super(message);
      this.name = "TeamAuthError";
      this.status = status;
    }
  },
  mockWithTeamTenantRls: vi.fn(),
  mockFindMany: vi.fn(),
  mockLimiterCheck: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/auth/access/team-auth", () => ({
  requireTeamPermission: mockRequireTeamPermission,
  TeamAuthError: MockTeamAuthError,
}));
vi.mock("@/lib/tenant-context", () => ({ withTeamTenantRls: mockWithTeamTenantRls }));
vi.mock("@/lib/security/rate-limiters", () => ({ saGrantReadLimiter: { check: mockLimiterCheck } }));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (fn: (...args: unknown[]) => unknown) => fn,
}));

import { GET } from "./route";
import { TEAM_PERMISSION } from "@/lib/constants";
import { SA_GRANT_FIXTURE_MATRIX } from "@/__tests__/helpers/sa-grant-fixtures";

const TEAM = "11111111-1111-4111-8111-111111111111";
const USER = "user-1";
const get = () => GET(createRequest("GET", `http://localhost/api/teams/${TEAM}/sa-grants`), createParams({ teamId: TEAM }));

describe("GET /api/teams/[teamId]/sa-grants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: USER } });
    mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
    mockLimiterCheck.mockResolvedValue({ allowed: true });
    mockWithTeamTenantRls.mockImplementation(async (_t: string, fn: (tenantId: string, tx: unknown) => unknown) =>
      fn("tenant-1", { serviceAccountEntryGrant: { findMany: mockFindMany } }),
    );
    mockFindMany.mockResolvedValue([]);
  });

  it("returns 401 without a session, reading nothing", async () => {
    mockAuth.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
  });

  it("returns 403 without TEAM_UPDATE (allow pair: ADMIN passes), reading nothing", async () => {
    mockRequireTeamPermission.mockRejectedValue(new MockTeamAuthError("FORBIDDEN", 403));
    expect((await get()).status).toBe(403);
    expect(mockRequireTeamPermission).toHaveBeenCalledWith(USER, TEAM, TEAM_PERMISSION.TEAM_UPDATE, expect.anything());
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
    mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
    expect((await get()).status).toBe(200);
  });

  it("returns 429 before the lookup when rate limited", async () => {
    mockLimiterCheck.mockResolvedValue({ allowed: false, retryAfterMs: 1000 });
    expect((await get()).status).toBe(429);
    expect(mockWithTeamTenantRls).not.toHaveBeenCalled();
  });

  it("lists every grant of the team with status and reason, ordered, with no ciphertext and no creator", async () => {
    mockFindMany.mockResolvedValue(SA_GRANT_FIXTURE_MATRIX.map((c) => c.row()));
    const res = await get();
    const text = await res.text();
    const body = JSON.parse(text);

    expect(res.status).toBe(200);
    expect(mockFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: TEAM, tenantId: "tenant-1" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    );
    const select = mockFindMany.mock.calls[0][0].select;
    expect(select).not.toHaveProperty("createdBy");
    expect(select).not.toHaveProperty("encryptedItemKey");
    expect(body.grants.map((g: { status: string; reason: string | null }) => ({ status: g.status, reason: g.reason }))).toEqual(
      SA_GRANT_FIXTURE_MATRIX.map((c) => c.expected),
    );
    expect(body.grants[0]).toMatchObject({ entryId: expect.any(String), serviceAccountName: "z1mn-soma" });
    expect(text).not.toContain("wrapped-ik");
    expect(text).not.toContain("encryptedBlob");
  });
});
