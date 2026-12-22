/**
 * Integration test (real DB): a path param that is not a uuid is answered 404
 * before the route runs.
 *
 * Every dynamic segment under src/app/api names a `@db.Uuid` column, so a
 * malformed value reaching Prisma used to make Postgres refuse the cast (P2007)
 * and the route answer 500. withRequestLog now answers 404 first, so the
 * handler's auth is not reached either: an unauthenticated caller and a seeded
 * user get the same 404, and `auth()` is never called.
 *
 * withRequestLog is NOT mocked here (the unit-test setup mocks it, so no unit
 * test can observe the check). Only the `@/auth` boundary and the rate limiter
 * are mocked, as in team-key-version-guard.integration.test.ts. Both routes
 * are driven on the session path (checkAuth -> authOrToken -> auth(), no
 * Authorization header).
 *
 * Run: npm run test:integration -- malformed-route-id
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { assertRlsApplies, createTestContext, setBypassRlsGucs, type TestContext } from "./helpers";

const mockAuth = vi.fn();
vi.mock("@/auth", () => ({ auth: (...args: unknown[]) => mockAuth(...args) }));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({
    check: async () => ({ allowed: true, retryAfterMs: 0 }),
    clear: () => {},
  }),
}));

import { GET as getPassword } from "@/app/api/passwords/[id]/route";
import { GET as listTeamPasswords } from "@/app/api/teams/[teamId]/passwords/route";
import { prisma } from "@/lib/prisma";

const MALFORMED_ID = "not-a-uuid";

const routes = [
  {
    name: "passwords/[id] GET",
    call: (id: string) =>
      getPassword(new NextRequest(`http://localhost/api/passwords/${id}`), {
        params: Promise.resolve({ id }),
      }),
  },
  {
    name: "teams/[teamId]/passwords GET",
    call: (teamId: string) =>
      listTeamPasswords(new NextRequest(`http://localhost/api/teams/${teamId}/passwords`), {
        params: Promise.resolve({ teamId }),
      }),
  },
] as const;

describe("malformed route id — real-DB integration", () => {
  let ctx: TestContext;
  let tenantId: string;

  beforeAll(async () => {
    await assertRlsApplies(prisma);
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    tenantId = await ctx.createTenant();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await ctx.deleteTestData(tenantId);
  });

  describe.each(routes)("$name", ({ call }) => {
    it("answers 404 NOT_FOUND to an unauthenticated caller, without reading the session", async () => {
      mockAuth.mockResolvedValue(null);

      const res = await call(MALFORMED_ID);

      expect(res.status).toBe(404);
      expect((await res.json()).error).toBe("NOT_FOUND");
      expect(mockAuth).not.toHaveBeenCalled();
    });

    it("answers 404 NOT_FOUND to a seeded user, without reading the session", async () => {
      const userId = await ctx.createUser(tenantId);
      mockAuth.mockResolvedValue({ user: { id: userId } });

      const res = await call(MALFORMED_ID);

      expect(res.status).toBe(404);
      expect((await res.json()).error).toBe("NOT_FOUND");
      expect(mockAuth).not.toHaveBeenCalled();
    });
  });

  it("passwords/[id] GET keeps its not-found answer for a well-formed nonexistent id", async () => {
    const userId = await ctx.createUser(tenantId);
    mockAuth.mockResolvedValue({ user: { id: userId } });

    const res = await routes[0].call(randomUUID());

    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("NOT_FOUND");
    expect(mockAuth).toHaveBeenCalled();
  });

  it("teams/[teamId]/passwords GET keeps its non-member answer for a well-formed team id", async () => {
    const userId = await ctx.createUser(tenantId);
    const teamId = randomUUID();
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(
        `INSERT INTO teams (id, tenant_id, name, slug, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3, $3, now(), now())`,
        teamId, tenantId, `team-${teamId.slice(0, 8)}`,
      );
    });
    mockAuth.mockResolvedValue({ user: { id: userId } });

    const res = await routes[1].call(teamId);

    expect(res.status).toBe(404);
    expect(mockAuth).toHaveBeenCalled();
  });

  it("teams/[teamId]/passwords GET answers a well-formed id that names no team as for a non-member", async () => {
    const userId = await ctx.createUser(tenantId);
    mockAuth.mockResolvedValue({ user: { id: userId } });

    const res = await routes[1].call(randomUUID());

    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("NOT_FOUND");
    expect(mockAuth).toHaveBeenCalled();
  });
});
