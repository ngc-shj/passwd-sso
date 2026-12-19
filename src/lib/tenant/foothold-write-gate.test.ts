import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

const { mockLockTenantRows, mockLockUsersAuthArtifacts, mockIsSessionRowLive, mockLockTeamsAgainstRotation, order } = vi.hoisted(() => ({
  mockLockTenantRows: vi.fn(),
  mockLockUsersAuthArtifacts: vi.fn(),
  mockIsSessionRowLive: vi.fn(),
  mockLockTeamsAgainstRotation: vi.fn(),
  order: [] as string[],
}));

vi.mock("@/lib/team/tenant-row-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/team/tenant-row-lock")>()),
  lockTenantRows: mockLockTenantRows,
}));
vi.mock("@/lib/team/team-key-rotation-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/team/team-key-rotation-lock")>()),
  lockTeamsAgainstRotation: mockLockTeamsAgainstRotation,
  // The bounded wait's timeout bookkeeping is not under test here.
  withBoundedLockWait: (_tx: unknown, lock: () => Promise<unknown>) => lock(),
}));
vi.mock("@/lib/auth/session/user-auth-serialization", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session/user-auth-serialization")>()),
  lockUsersAuthArtifacts: mockLockUsersAuthArtifacts,
  isSessionRowLive: mockIsSessionRowLive,
}));
vi.mock("@/lib/prisma", () => ({ prisma: {}, withBypassRls: vi.fn() }));

import {
  TEAM_SA_WRITER_REFUSAL,
  TeamSaWriterRefused,
  lockFootholdWriter,
  lockTeamServiceAccountWriter,
} from "./foothold-write-gate";
import { TenantAuthError } from "@/lib/auth/access/tenant-auth";
import { TENANT_PERMISSION } from "@/lib/constants/auth/tenant-permission";
import { UserAuthRevokedError } from "@/lib/auth/session/user-auth-serialization";
import { createLockBudget } from "@/lib/team/team-key-rotation-lock";

const tx = {} as never;
const req = {} as NextRequest;
const row = (role: string | null, extra: Record<string, unknown> = {}) => ({
  hasRow: role !== null,
  role,
  deactivatedAt: null,
  departedAt: null,
  ...extra,
});

function rowsFor(actor: ReturnType<typeof row> | undefined, extra: [string, ReturnType<typeof row>][] = []) {
  const map = new Map<string, ReturnType<typeof row>>(extra);
  if (actor) map.set("actor", actor);
  return map;
}

describe("lockFootholdWriter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    order.length = 0;
    mockLockTenantRows.mockImplementation(async () => {
      order.push("rows");
      return rowsFor(row("ADMIN"));
    });
    mockLockUsersAuthArtifacts.mockImplementation(async () => { order.push("credential"); });
    mockIsSessionRowLive.mockImplementation(async () => { order.push("session"); return true; });
  });

  it("locks every requested row in one FOR SHARE call, then the credential lock, then reads the session", async () => {
    const budget = createLockBudget();
    mockLockTenantRows.mockResolvedValue(rowsFor(row("ADMIN"), [["target", row("MEMBER")]]));

    const rows = await lockFootholdWriter(tx, req, {
      tenantId: "t1", actorId: "actor", permission: TENANT_PERMISSION.MEMBER_VAULT_RESET, alsoLock: ["target"], budget,
    });

    expect(mockLockTenantRows).toHaveBeenCalledTimes(1);
    expect(mockLockTenantRows).toHaveBeenCalledWith(tx, "t1", ["actor", "target"], "share", budget);
    expect(mockLockUsersAuthArtifacts).toHaveBeenCalledWith(tx, ["actor"], { bounded: true });
    expect(mockIsSessionRowLive).toHaveBeenCalledWith(tx, req, "actor");
    expect(rows.get("target")?.role).toBe("MEMBER");
  });

  it("orders the tenant row lock before the credential lock before the session read", async () => {
    await lockFootholdWriter(tx, req, { tenantId: "t1", actorId: "actor", permission: null });
    expect(order).toEqual(["rows", "credential", "session"]);
  });

  it("refuses an actor without a tenant row", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row(null)));
    await expect(lockFootholdWriter(tx, req, { tenantId: "t1", actorId: "actor", permission: null }))
      .rejects.toBeInstanceOf(TenantAuthError);
    expect(mockLockUsersAuthArtifacts).not.toHaveBeenCalled();
  });

  it("refuses a deactivated actor even when permission is null", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row("ADMIN", { deactivatedAt: new Date() })));
    await expect(lockFootholdWriter(tx, req, { tenantId: "t1", actorId: "actor", permission: null }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("refuses an actor whose locked role lacks the permission", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row("MEMBER")));
    await expect(lockFootholdWriter(tx, req, { tenantId: "t1", actorId: "actor", permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE }))
      .rejects.toBeInstanceOf(TenantAuthError);
    expect(mockIsSessionRowLive).not.toHaveBeenCalled();
  });

  it("admits a role-less requirement for a plain member when permission is null", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row("MEMBER")));
    await expect(lockFootholdWriter(tx, req, { tenantId: "t1", actorId: "actor", permission: null }))
      .resolves.toBeInstanceOf(Map);
  });

  it("throws UserAuthRevokedError when the session row is gone", async () => {
    mockIsSessionRowLive.mockResolvedValue(false);
    await expect(lockFootholdWriter(tx, req, { tenantId: "t1", actorId: "actor", permission: TENANT_PERMISSION.SERVICE_ACCOUNT_MANAGE }))
      .rejects.toBeInstanceOf(UserAuthRevokedError);
  });
});

describe("lockTeamServiceAccountWriter", () => {
  type MemberRow = { role: string; admitted_at: Date | null; created_at: Date; key_distributed: boolean };
  let member: MemberRow | undefined;
  let policy: boolean | undefined;
  const queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (sql.includes("FROM team_members")) {
      order.push("team_member");
      return member ? [member] : [];
    }
    if (sql.includes("FROM tenants")) {
      order.push("policy");
      return policy === undefined ? [] : [{ allow_team_service_account_management: policy }];
    }
    throw new Error(`unexpected query: ${sql}`);
  });
  const teamTx = { $queryRaw: queryRaw, $executeRaw: vi.fn(), session: {} } as never;
  const params = (extra: Partial<{ requirePolicy: boolean; requireTeamKey: boolean }> = {}) => ({
    tenantId: "t1", teamId: "team1", actorId: "actor", requirePolicy: true, requireTeamKey: true, ...extra,
  });
  const refusal = async (p: ReturnType<typeof params>) => {
    const err = await lockTeamServiceAccountWriter(teamTx, req, p).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(TeamSaWriterRefused);
    return (err as TeamSaWriterRefused).reason;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    order.length = 0;
    member = { role: "ADMIN", admitted_at: new Date("2026-01-02"), created_at: new Date("2026-01-01"), key_distributed: true };
    policy = true;
    mockLockTenantRows.mockImplementation(async () => {
      order.push("rows");
      return rowsFor(row("MEMBER"));
    });
    mockLockTeamsAgainstRotation.mockImplementation(async () => { order.push("team"); });
    mockLockUsersAuthArtifacts.mockImplementation(async () => { order.push("credential"); });
    mockIsSessionRowLive.mockImplementation(async () => { order.push("session"); return true; });
  });

  it("takes every row lock before the credential lock, in the C3 order", async () => {
    await lockTeamServiceAccountWriter(teamTx, req, params());
    expect(order).toEqual(["rows", "team", "team_member", "policy", "credential", "session"]);
    expect(mockLockTenantRows).toHaveBeenCalledWith(teamTx, "t1", ["actor"], "share", expect.anything());
    expect(mockLockTeamsAgainstRotation).toHaveBeenCalledWith(teamTx, ["team1"], expect.anything());
    expect(mockLockUsersAuthArtifacts).toHaveBeenCalledWith(teamTx, ["actor"], { bounded: true });
  });

  it("locks the team_members row FOR SHARE, active rows only", async () => {
    await lockTeamServiceAccountWriter(teamTx, req, params());
    const sql = queryRaw.mock.calls.map(([s]) => s.join("?")).find((s) => s.includes("FROM team_members")) ?? "";
    expect(sql).toMatch(/deactivated_at IS NULL\s+FOR SHARE/);
  });

  it("skips the rotation lock and the policy read when neither is required", async () => {
    await lockTeamServiceAccountWriter(teamTx, req, params({ requirePolicy: false, requireTeamKey: false }));
    expect(order).toEqual(["rows", "team_member", "credential", "session"]);
  });

  it("admits a tenant MEMBER: the tenant row needs no permission", async () => {
    await expect(lockTeamServiceAccountWriter(teamTx, req, params())).resolves.toBeUndefined();
  });

  it("refuses an actor without an active tenant row before any other lock", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row("ADMIN", { deactivatedAt: new Date() })));
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.TENANT_AUTHORITY);
    expect(mockLockTeamsAgainstRotation).not.toHaveBeenCalled();
    expect(mockLockUsersAuthArtifacts).not.toHaveBeenCalled();
  });

  it("refuses an actor with no active team membership", async () => {
    member = undefined;
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.TEAM_ROLE);
    expect(mockLockUsersAuthArtifacts).not.toHaveBeenCalled();
  });

  it("refuses a team role without TEAM_UPDATE", async () => {
    member = { role: "MEMBER", admitted_at: null, created_at: new Date("2026-01-01"), key_distributed: true };
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.TEAM_ROLE);
  });

  it("refuses a leftover membership: departed at or after admission", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row("MEMBER", { departedAt: new Date("2026-01-02") })));
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.TEAM_ROLE);
  });

  it("admits a member re-admitted after an older departure", async () => {
    mockLockTenantRows.mockResolvedValue(rowsFor(row("MEMBER", { departedAt: new Date("2026-01-01T12:00:00Z") })));
    await expect(lockTeamServiceAccountWriter(teamTx, req, params())).resolves.toBeUndefined();
  });

  it("falls back to created_at for the admission point", async () => {
    member = { role: "ADMIN", admitted_at: null, created_at: new Date("2026-01-03"), key_distributed: true };
    mockLockTenantRows.mockResolvedValue(rowsFor(row("MEMBER", { departedAt: new Date("2026-01-02") })));
    await expect(lockTeamServiceAccountWriter(teamTx, req, params())).resolves.toBeUndefined();
  });

  it("refuses a pending team key only when the key is required", async () => {
    member = { role: "ADMIN", admitted_at: null, created_at: new Date("2026-01-01"), key_distributed: false };
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.TEAM_KEY);
    await expect(lockTeamServiceAccountWriter(teamTx, req, params({ requireTeamKey: false }))).resolves.toBeUndefined();
  });

  it("refuses when the policy is off, only when the policy is required", async () => {
    policy = false;
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED);
    expect(mockLockUsersAuthArtifacts).not.toHaveBeenCalled();
    await expect(lockTeamServiceAccountWriter(teamTx, req, params({ requirePolicy: false }))).resolves.toBeUndefined();
  });

  it("refuses when the tenants row is not visible", async () => {
    policy = undefined;
    expect(await refusal(params())).toBe(TEAM_SA_WRITER_REFUSAL.POLICY_DISABLED);
  });

  it("throws UserAuthRevokedError when the session row is gone", async () => {
    mockIsSessionRowLive.mockResolvedValue(false);
    await expect(lockTeamServiceAccountWriter(teamTx, req, params())).rejects.toBeInstanceOf(UserAuthRevokedError);
  });
});
