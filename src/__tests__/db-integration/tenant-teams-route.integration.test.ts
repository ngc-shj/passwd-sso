/**
 * Integration test (real DB): the tenant-wide team list and the bound-team name
 * the service-account list shows (docs/archive/review/sa-create-team-binding-plan.md
 * C2, C4).
 *
 * - C4 returns a team of the actor's tenant the actor is not a member of: the
 *   binding target a tenant admin needs and GET /api/teams cannot offer.
 * - C4 returns no team of another tenant, whose existence is confirmed through
 *   the superuser as a positive control.
 * - C2 resolves a bound service account's team name under FORCE RLS.
 *
 * The routes run on the app role; only auth is mocked. The explicit tenant
 * filter and FORCE RLS each mask the other's removal here, so each layer is
 * red-proved on its own in src/app/api/tenant/teams/route.test.ts.
 *
 * Run: npm run test:integration -- tenant-teams-route
 */

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { assertRlsApplies, createTestContext, setBypassRlsGucs, type TestContext } from "./helpers";

const mockAuth = vi.fn();
vi.mock("@/auth", () => ({ auth: (...args: unknown[]) => mockAuth(...args) }));

import { GET as tenantTeamsGet } from "@/app/api/tenant/teams/route";
import { GET as serviceAccountsGet } from "@/app/api/tenant/service-accounts/route";
import { prisma } from "@/lib/prisma";

describe("tenant team list — real-DB integration", () => {
  let ctx: TestContext;
  const tenants: string[] = [];

  beforeAll(async () => {
    ctx = await createTestContext();
    await assertRlsApplies(prisma);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  afterEach(async () => {
    for (const t of tenants.splice(0)) await ctx.deleteTestData(t);
  });

  async function sql<T = Record<string, unknown>>(text: string, ...params: unknown[]): Promise<T[]> {
    return ctx.su.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<T[]>(text, ...params);
    });
  }

  async function tenant(): Promise<string> {
    const t = await ctx.createTenant();
    tenants.push(t);
    return t;
  }

  async function team(t: string, name: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO teams (id, tenant_id, name, slug, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, now(), now())`,
      id, t, name, `${name.toLowerCase()}-${id.slice(0, 8)}`,
    );
    return id;
  }

  /** A tenant ADMIN with no team membership anywhere. */
  async function admin(t: string): Promise<string> {
    const userId = await ctx.createUser(t);
    await sql(`UPDATE tenant_members SET role = 'ADMIN' WHERE user_id = $1::uuid`, userId);
    mockAuth.mockResolvedValue({ user: { id: userId } });
    return userId;
  }

  const get = (path: string) => new NextRequest(`http://localhost${path}`);

  it("lists a tenant team the admin is not a member of, and no team of another tenant", async () => {
    const t = await tenant();
    const other = await tenant();
    const own = await team(t, "Payments");
    const foreign = await team(other, "Foreign");
    const actor = await admin(t);

    const memberships = await sql(`SELECT 1 FROM team_members WHERE user_id = $1::uuid`, actor);
    expect(memberships).toHaveLength(0);
    const foreignRows = await sql(`SELECT id FROM teams WHERE id = $1::uuid`, foreign);
    expect(foreignRows).toHaveLength(1);

    const res = await tenantTeamsGet(get("/api/tenant/teams"));
    expect(res.status).toBe(200);
    const teams = (await res.json()) as { id: string; name: string; slug: string }[];
    expect(teams.map((x) => x.id)).toEqual([own]);
    expect(teams[0]).toMatchObject({ name: "Payments" });
    expect(teams[0].slug).toMatch(/^payments-/);
  });

  it("refuses a tenant MEMBER, who holds neither permission", async () => {
    const t = await tenant();
    await team(t, "Ops");
    const actor = await admin(t);
    await sql(`UPDATE tenant_members SET role = 'MEMBER' WHERE user_id = $1::uuid`, actor);

    const res = await tenantTeamsGet(get("/api/tenant/teams"));
    expect(res.status).toBe(403);
  });

  it("names a bound service account's team in the service-account list", async () => {
    const t = await tenant();
    const ops = await team(t, "Ops");
    const actor = await admin(t);
    const saId = randomUUID();
    await sql(
      `INSERT INTO service_accounts (id, tenant_id, team_id, name, created_by_id, is_active, created_at, updated_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'ops-bot', $4::uuid, true, now(), now())`,
      saId, t, ops, actor,
    );

    const res = await serviceAccountsGet(get("/api/tenant/service-accounts"));
    expect(res.status).toBe(200);
    const accounts = (await res.json()) as { id: string; teamId: string | null; team: { name: string; slug: string } | null }[];
    const bound = accounts.find((a) => a.id === saId);
    expect(bound).toMatchObject({ teamId: ops, team: { name: "Ops" } });
    expect(bound?.team?.slug).toMatch(/^ops-/);
  });
});
