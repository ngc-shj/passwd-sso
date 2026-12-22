/**
 * SCIM against users filed under another tenant — the real database, the app
 * role, RLS in force.
 *
 * Three claims the SCIM fixes of audit-tenant-adjudicator rounds 4 and 5 rest on
 * were until now asserted only against mocks, and a mock returns whatever the cell
 * seeds — including rows a tenant context never returns. The directory-sync engine
 * showed what that costs: its refusal arms were unreachable on the real database
 * while their unit cells passed. These cells run the real service and route code:
 *
 *   - a SCIM Group's member read excludes a team guest whose users row this tenant
 *     cannot see, by its relation filter, before any email is read;
 *   - the user list, read under a bypass, shows this tenant's departed member and
 *     no one else's;
 *   - POST refuses a user another tenant owns (round-5 S1) and still attaches a
 *     user this tenant owns;
 *   - PATCH refuses to reactivate a departed member another tenant now owns
 *     (round-6 R6-S2) and still reactivates one this tenant owns.
 *
 * Only token validation is mocked: it is not the subject, and it needs a real
 * token row the cells have no other use for.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { assertRlsApplies, createTestContext, setBypassRlsGucs, type TestContext } from "./helpers";

const { scimTenant } = vi.hoisted(() => ({ scimTenant: { id: "" } }));

vi.mock("@/lib/scim/with-scim-auth", async () => {
  const { SYSTEM_ACTOR_ID } = await import("@/lib/constants/app");
  const { ACTOR_TYPE } = await import("@/lib/constants/audit/audit");
  return {
    authorizeScim: async () => ({
      ok: true,
      data: {
        tokenId: "token-under-test",
        tenantId: scimTenant.id,
        createdById: null,
        auditUserId: SYSTEM_ACTOR_ID,
        actorType: ACTOR_TYPE.SYSTEM,
      },
    }),
  };
});

import { GET, POST } from "@/app/api/scim/v2/Users/route";
import { GET as getScimUser, PATCH } from "@/app/api/scim/v2/Users/[id]/route";
import { GET as getScimGroup } from "@/app/api/scim/v2/Groups/[id]/route";
import { prisma } from "@/lib/prisma";

const BASE_URL = "http://localhost:3000/api/scim/v2";

describe("SCIM — users filed under another tenant (real DB)", () => {
  let ctx: TestContext;
  let here: string;
  let elsewhere: string;

  async function asSuperuser<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      return fn(tx);
    });
  }

  async function userRow(userId: string) {
    const [row] = await asSuperuser((tx) =>
      tx.$queryRawUnsafe<{ email: string; tenant_id: string }[]>(
        `SELECT email, tenant_id FROM users WHERE id = $1::uuid`,
        userId,
      ),
    );
    return row;
  }

  async function membershipsIn(tenantId: string, userId: string) {
    return asSuperuser((tx) =>
      tx.$queryRawUnsafe<{ deactivated: boolean }[]>(
        `SELECT deactivated_at IS NOT NULL AS deactivated FROM tenant_members
          WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        tenantId,
        userId,
      ),
    );
  }

  function scimGet(filter: string) {
    const url = new URL("http://localhost/api/scim/v2/Users");
    url.searchParams.set("filter", filter);
    return GET(new NextRequest(url.toString()));
  }

  function scimPost(userName: string) {
    return POST(
      new NextRequest("http://localhost/api/scim/v2/Users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName }),
      }),
    );
  }

  function scimGetUser(id: string) {
    return getScimUser(new NextRequest(`${BASE_URL}/Users/${encodeURIComponent(id)}`), {
      params: Promise.resolve({ id }),
    });
  }

  function scimReactivate(userId: string) {
    return PATCH(
      new NextRequest(`http://localhost/api/scim/v2/Users/${userId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "replace", path: "active", value: true }],
        }),
      }),
      { params: Promise.resolve({ id: userId }) },
    );
  }

  beforeAll(async () => {
    await assertRlsApplies(prisma);
    ctx = await createTestContext();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    vi.stubEnv("AUTH_URL", "http://localhost:3000");
    here = await ctx.createTenant();
    elsewhere = await ctx.createTenant();
    scimTenant.id = here;
  });

  afterEach(async () => {
    await ctx.deleteTestData(here);
    await ctx.deleteTestData(elsewhere);
    vi.unstubAllEnvs();
  });

  it("reports a group's own active member and excludes a team guest filed under another tenant", async () => {
    const member = await ctx.createUser(here); // ACTIVE membership here
    const guest = await ctx.createUser(elsewhere); // ACTIVE only in the other tenant
    const teamId = randomUUID();
    await asSuperuser(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO teams (id, tenant_id, name, slug, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, 'core', 'core', now(), now())`,
        teamId,
        here,
      );
      for (const userId of [member, guest]) {
        await tx.$executeRawUnsafe(
          `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'MEMBER', now(), now())`,
          randomUUID(),
          teamId,
          userId,
          here,
        );
      }
      await tx.$executeRawUnsafe(
        `INSERT INTO scim_group_mappings (id, tenant_id, team_id, external_group_id, role, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'grp-core', 'MEMBER', now(), now())`,
        randomUUID(),
        here,
        teamId,
      );
    });

    // Driven through the route (not fetchScimGroup directly): this is the new
    // shared reader (src/lib/scim/scim-group-members.ts,
    // scim-team-admission-approval C2) as production actually reaches it.
    // Without the filter the guest's REQUIRED user relation comes back null here,
    // and reading its email failed the whole group.
    const res = await getScimGroup(new NextRequest(`${BASE_URL}/Groups/grp-core`), {
      params: Promise.resolve({ id: "grp-core" }),
    });
    const group = (await res.json()) as { members?: { value: string }[] };

    expect(group.members?.map((m) => m.value)).toEqual([member]);
  });

  it("lists this tenant's departed member, filed under another tenant, in the page and the count", async () => {
    const departed = await ctx.createUser(elsewhere);
    await asSuperuser((tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'MEMBER', now(), now(), now())`,
        randomUUID(),
        here,
        departed,
      ),
    );
    const { email } = await userRow(departed);

    const body = await (await scimGet(`userName eq "${email}"`)).json();

    // A tenant context evaluates the email filter through users RLS, which drops
    // this member from Resources AND totalResults.
    expect(body.totalResults).toBe(1);
    expect(body.Resources).toEqual([expect.objectContaining({ id: departed, active: false })]);
  });

  it("lists no member of another tenant, though the bypass could see them", async () => {
    const outsider = await ctx.createUser(elsewhere); // no membership here at all
    const { email } = await userRow(outsider);

    const body = await (await scimGet(`userName eq "${email}"`)).json();

    expect(body.totalResults).toBe(0);
    expect(body.Resources).toEqual([]);
  });

  it("refuses to provision a user another tenant released, leaving them untouched", async () => {
    // Round-5 S1: active nowhere is not unowned.
    const released = await ctx.createUser(elsewhere);
    await asSuperuser((tx) =>
      tx.$executeRawUnsafe(
        `UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        elsewhere,
        released,
      ),
    );
    const { email } = await userRow(released);

    const res = await scimPost(email);

    expect(res.status).toBe(409);
    // The refusal, not a users_email_key collision, which is also a 409.
    expect(JSON.stringify(await res.json())).toContain("cannot be provisioned by this organization");
    expect(await membershipsIn(here, released)).toEqual([]);
    expect((await userRow(released)).tenant_id).toBe(elsewhere);
  });

  it("refuses to reactivate a departed member another tenant now owns, leaving them untouched", async () => {
    // Round-6 R6-S2: the user left this tenant and joined the other; that tenant
    // then suspended them, so no second active membership stops a reactivation.
    const departed = await ctx.createUser(elsewhere);
    await asSuperuser(async (tx) => {
      await tx.$executeRawUnsafe(
        `UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        elsewhere,
        departed,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO tenant_members (id, tenant_id, user_id, role, deactivated_at, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'MEMBER', now(), now(), now())`,
        randomUUID(),
        here,
        departed,
      );
    });

    const res = await scimReactivate(departed);

    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("cannot be provisioned by this organization");
    expect(await membershipsIn(here, departed)).toEqual([{ deactivated: true }]);
    expect((await userRow(departed)).tenant_id).toBe(elsewhere);
  });

  it("reactivates a deactivated member this tenant owns", async () => {
    const own = await ctx.createUser(here);
    await asSuperuser((tx) =>
      tx.$executeRawUnsafe(
        `UPDATE tenant_members SET deactivated_at = now() WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        here,
        own,
      ),
    );

    const res = await scimReactivate(own);

    expect(res.status).toBe(200);
    expect(await membershipsIn(here, own)).toEqual([{ deactivated: false }]);
  });

  it("attaches a user this tenant owns, active, without creating another", async () => {
    const own = await ctx.createUser(here);
    await asSuperuser((tx) =>
      tx.$executeRawUnsafe(`DELETE FROM tenant_members WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, here, own),
    );
    const { email } = await userRow(own);

    const res = await scimPost(email);

    expect(res.status).toBe(201);
    expect(await membershipsIn(here, own)).toEqual([{ deactivated: false }]);
  });

  it("creates a user for an email no one holds, filed under this tenant", async () => {
    const email = `scim-new-${randomUUID().slice(0, 8)}@example.com`;

    const res = await scimPost(email);

    expect(res.status).toBe(201);
    const { id } = await res.json();
    expect((await userRow(id)).tenant_id).toBe(here);
  });

  it("matches a userName filter literally: `_` and `%` are not wildcards", async () => {
    // Round-8 R8-S4: insensitive `equals` / `contains` / `startsWith` were unescaped
    // ILIKE patterns.
    const member = await ctx.createUser(here);
    const { email } = await userRow(member);
    const underscored = `_${email.slice(1)}`;
    const total = async (filter: string) => (await (await scimGet(filter)).json()).totalResults;

    expect(await total(`userName eq "${underscored}"`)).toBe(0);
    expect(await total(`userName co "%"`)).toBe(0);
    expect(await total(`userName sw "${underscored.slice(0, 3)}"`)).toBe(0);
    // The allow side: the address in another case, and a literal prefix, still match.
    expect(await total(`userName eq "${email.toUpperCase()}"`)).toBe(1);
    expect(await total(`userName sw "${email.slice(0, 3)}"`)).toBe(1);
  });

  // The wrapper is not mocked here: a non-uuid id reaches the handler only
  // because the route names `id` in nonUuidParams. Red on the previous
  // resolveUserId: the member lookup cast the id to a uuid and answered 500.
  describe("a non-uuid SCIM id", () => {
    async function mapUser(externalId: string, internalId: string) {
      await asSuperuser((tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO scim_external_mappings (id, tenant_id, external_id, resource_type, internal_id, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, $3, 'User', $4, now(), now())`,
          randomUUID(),
          here,
          externalId,
          internalId,
        ),
      );
    }

    it("resolves through the external mapping to the mapped user", async () => {
      const member = await ctx.createUser(here);
      const externalId = `ext-${randomUUID().slice(0, 8)}`;
      await mapUser(externalId, member);

      const res = await scimGetUser(externalId);

      expect(res.status).toBe(200);
      expect((await res.json()).id).toBe(member);
    });

    it("answers SCIM 404 when nothing is mapped to it", async () => {
      const res = await scimGetUser(`ext-${randomUUID().slice(0, 8)}`);

      expect(res.status).toBe(404);
      expect((await res.json()).schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    });

    it("still resolves a uuid-shaped id to the member", async () => {
      const member = await ctx.createUser(here);

      const res = await scimGetUser(member);

      expect(res.status).toBe(200);
      expect((await res.json()).id).toBe(member);
    });

    it("answers SCIM 404 for a Groups id holding a NUL byte", async () => {
      const res = await getScimGroup(new NextRequest(`${BASE_URL}/Groups/a%00b`), {
        params: Promise.resolve({ id: "a\u0000b" }),
      });

      expect(res.status).toBe(404);
      expect((await res.json()).schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    });
  });
});
