import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest } from "@/__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTenantMember,
  mockHasTenantPermission,
  mockWithTenantRls,
  mockTeamFindMany,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTenantMember: vi.fn(),
  mockHasTenantPermission: vi.fn(),
  mockWithTenantRls: vi.fn(),
  mockTeamFindMany: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
// Every real role holds both permissions or neither, so each arm of the route's
// OR is only observable through a per-permission stub.
vi.mock("@/lib/auth/access/tenant-auth", async (importOriginal) => ({
  ...(await importOriginal()) as Record<string, unknown>,
  requireTenantMember: mockRequireTenantMember,
  hasTenantPermission: mockHasTenantPermission,
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({
  ...(await importOriginal()) as Record<string, unknown>,
  withTenantRls: mockWithTenantRls,
}));

import { GET } from "./route";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";

const TENANT_ID = "tenant-actor";
const TEAMS = [
  { id: "t-1", name: "Ops", slug: "ops" },
  { id: "t-2", name: "Ops", slug: "ops-eu" },
];

function holding(...permissions: string[]) {
  mockHasTenantPermission.mockImplementation((_role: string, p: string) => permissions.includes(p));
}

const get = () => GET(createRequest("GET", "http://localhost/api/tenant/teams"));

describe("GET /api/tenant/teams", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: "user-1" } });
    mockRequireTenantMember.mockResolvedValue({ tenantId: TENANT_ID, role: "ADMIN" });
    mockWithTenantRls.mockImplementation(async (_prisma: unknown, _tenantId: string, fn: (tx: unknown) => unknown) =>
      fn({ team: { findMany: mockTeamFindMany } }));
    mockTeamFindMany.mockResolvedValue(TEAMS);
  });

  it("returns 401 without a session", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(401);
    expect(mockTeamFindMany).not.toHaveBeenCalled();
  });

  it("returns 403 for a non-member of the tenant", async () => {
    mockRequireTenantMember.mockRejectedValue(new TenantAuthError("FORBIDDEN", 403));
    const res = await get();
    expect(res.status).toBe(403);
    expect(mockTeamFindMany).not.toHaveBeenCalled();
  });

  it("returns 403 for a role holding neither permission, without reading teams", async () => {
    holding();
    const res = await get();
    expect(res.status).toBe(403);
    expect(mockTeamFindMany).not.toHaveBeenCalled();
  });

  it("admits a role holding only service-account management", async () => {
    holding(TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(TEAMS);
  });

  it("admits a role holding only audit-log view", async () => {
    holding(TENANT_PERMISSION.AUDIT_LOG_VIEW);
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(TEAMS);
  });

  it("reads under the actor's tenant context and filters by the actor's tenant", async () => {
    holding(TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE);
    await get();
    expect(mockWithTenantRls).toHaveBeenCalledWith(expect.anything(), TENANT_ID, expect.any(Function));
    expect(mockTeamFindMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT_ID },
      select: { id: true, name: true, slug: true },
      orderBy: [{ name: "asc" }, { slug: "asc" }],
    });
  });
});
