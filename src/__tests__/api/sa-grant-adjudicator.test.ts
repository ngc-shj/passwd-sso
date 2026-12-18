/**
 * The single adjudicator, held behaviourally: the same grant / entry / service
 * account rows run through every route that reports a grant's status (the team
 * lists and the SA's own list and fetch) must yield the identical verdict.
 * C5 does not classify and has its own table in its route test.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";

const {
  mockAuth,
  mockRequireTeamPermission,
  mockWithTeamTenantRls,
  mockValidateV1Auth,
  mockEnforceAccessRestriction,
  mockWithTenantRls,
  mockEnqueueAuditInTx,
  tx,
} = vi.hoisted(() => {
  const tx = {
    teamPasswordEntry: { findUnique: vi.fn() },
    serviceAccountEntryGrant: { findMany: vi.fn(), findUnique: vi.fn() },
  };
  return {
    mockAuth: vi.fn(),
    mockRequireTeamPermission: vi.fn(),
    mockWithTeamTenantRls: vi.fn(async (_t: string, fn: (tenantId: string, tx: unknown) => unknown) => fn("tenant-1", tx)),
    mockValidateV1Auth: vi.fn(),
    mockEnforceAccessRestriction: vi.fn(),
    mockWithTenantRls: vi.fn(async (_p: unknown, _t: unknown, fn: (tx: unknown) => unknown) => fn(tx)),
    mockEnqueueAuditInTx: vi.fn(),
    tx,
  };
});

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/auth/access/team-auth", () => ({ requireTeamPermission: mockRequireTeamPermission }));
vi.mock("@/lib/tenant-context", () => ({ withTeamTenantRls: mockWithTeamTenantRls }));
vi.mock("@/lib/auth/session/v1-auth", () => ({ validateV1Auth: mockValidateV1Auth }));
vi.mock("@/lib/auth/policy/access-restriction", () => ({ enforceAccessRestriction: mockEnforceAccessRestriction }));
vi.mock("@/lib/tenant-rls", () => ({ withTenantRls: mockWithTenantRls }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/audit/audit", () => ({
  buildOutboxPayload: (p: unknown) => p,
  extractRequestMeta: () => ({ ip: "10.0.0.1", userAgent: "test", acceptLanguage: null }),
  logAuditAsync: vi.fn(),
  tenantAuditBase: vi.fn(),
}));
vi.mock("@/lib/audit/audit-outbox", () => ({ enqueueAuditInTx: mockEnqueueAuditInTx }));
vi.mock("@/lib/security/rate-limiters", () => ({
  saGrantReadLimiter: { check: vi.fn().mockResolvedValue({ allowed: true }) },
  saGrantFetchLimiter: { check: vi.fn().mockResolvedValue({ allowed: true }) },
}));
vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (fn: (...args: unknown[]) => unknown) => fn,
}));
vi.mock("@/lib/logger", () => {
  const noop = vi.fn();
  const child = { info: noop, warn: noop, error: noop };
  return { default: child, getLogger: () => child, requestContext: { run: (_s: unknown, fn: () => unknown) => fn(), getStore: () => undefined } };
});

import { GET as entryList } from "@/app/api/teams/[teamId]/passwords/[id]/sa-grants/route";
import { GET as teamList } from "@/app/api/teams/[teamId]/sa-grants/route";
import { GET as saList } from "@/app/api/v1/sa/grants/route";
import { GET as saFetch } from "@/app/api/v1/sa/grants/[entryId]/route";
import {
  SA_GRANT_ENTRY_ID,
  SA_GRANT_FIXTURE_MATRIX,
  SA_GRANT_SA_ID,
  SA_GRANT_TEAM_ID,
} from "@/__tests__/helpers/sa-grant-fixtures";

type Verdict = { status: string; reason: string | null };

async function viaEntryList(row: ReturnType<(typeof SA_GRANT_FIXTURE_MATRIX)[number]["row"]>): Promise<Verdict> {
  tx.teamPasswordEntry.findUnique.mockResolvedValue({
    teamId: SA_GRANT_TEAM_ID,
    itemKeyId: row.entry.itemKeyId,
    deletedAt: row.entry.deletedAt,
  });
  tx.serviceAccountEntryGrant.findMany.mockResolvedValue([row]);
  const res = await entryList(
    createRequest("GET", "http://localhost/x"),
    createParams({ teamId: SA_GRANT_TEAM_ID, id: SA_GRANT_ENTRY_ID }),
  );
  const g = (await res.json()).grants[0];
  return { status: g.status, reason: g.reason };
}

async function viaTeamList(row: ReturnType<(typeof SA_GRANT_FIXTURE_MATRIX)[number]["row"]>): Promise<Verdict> {
  tx.serviceAccountEntryGrant.findMany.mockResolvedValue([row]);
  const res = await teamList(createRequest("GET", "http://localhost/x"), createParams({ teamId: SA_GRANT_TEAM_ID }));
  const g = (await res.json()).grants[0];
  return { status: g.status, reason: g.reason };
}

async function viaSaList(row: ReturnType<(typeof SA_GRANT_FIXTURE_MATRIX)[number]["row"]>): Promise<Verdict> {
  tx.serviceAccountEntryGrant.findMany.mockResolvedValue([row]);
  const res = await saList(createRequest("GET", "http://localhost/x"));
  const g = (await res.json()).grants[0];
  return { status: g.status, reason: g.reason };
}

async function viaSaFetch(row: ReturnType<(typeof SA_GRANT_FIXTURE_MATRIX)[number]["row"]>): Promise<Verdict> {
  tx.serviceAccountEntryGrant.findUnique.mockResolvedValue(row);
  const res = await saFetch(createRequest("GET", "http://localhost/x"), createParams({ entryId: SA_GRANT_ENTRY_ID }));
  if (res.status === 200) return { status: "live", reason: null };
  expect(res.status).toBe(409);
  return (await res.json()).details;
}

describe("single adjudicator across the C4 lists and the C6 list/fetch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue({ user: { id: "user-1" } });
    mockRequireTeamPermission.mockResolvedValue({ role: "ADMIN" });
    mockEnforceAccessRestriction.mockResolvedValue(null);
    mockEnqueueAuditInTx.mockResolvedValue(undefined);
    mockValidateV1Auth.mockResolvedValue({
      ok: true,
      data: { userId: null, tenantId: "tenant-1", rateLimitKey: SA_GRANT_SA_ID, actorType: "service_account", serviceAccountId: SA_GRANT_SA_ID, tokenId: "t" },
    });
  });

  it.each(SA_GRANT_FIXTURE_MATRIX)("$name: every route reports the same status and reason", async ({ row, expected }) => {
    const verdicts = [
      await viaEntryList(row()),
      await viaTeamList(row()),
      await viaSaList(row()),
      await viaSaFetch(row()),
    ];
    for (const v of verdicts) expect(v).toEqual(expected);
  });
});
