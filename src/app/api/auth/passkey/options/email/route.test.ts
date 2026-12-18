import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, parseResponse } from "@/__tests__/helpers/request-builder";
import { NIL_UUID } from "@/lib/constants/app";
import { assertRedisFailClosed, snapshotFactory } from "@/__tests__/helpers/fail-closed";

// ── Hoisted mocks ────────────────────────────────────────────

const {
  mockGetRedis,
  mockRedisSet,
  mockRateLimiterCheck,
  mockCreateRateLimiter,
  mockGenerateAuthenticationOpts,
  mockAssertOrigin,
  mockPrismaUserFindFirst,
  mockPrismaUserFindUnique,
  mockPrismaTenantFindUnique,
  mockPrismaWebAuthnFindMany,
  mockWithBypassRls,
} = vi.hoisted(() => {
  const mockRateLimiterCheck = vi.fn();
  return {
    mockGetRedis: vi.fn(),
    mockRedisSet: vi.fn(),
    mockRateLimiterCheck,
    mockCreateRateLimiter: vi.fn((_opts: unknown) => ({ check: mockRateLimiterCheck, clear: vi.fn() })),
    mockGenerateAuthenticationOpts: vi.fn(),
    mockAssertOrigin: vi.fn(),
    mockPrismaUserFindFirst: vi.fn(),
    mockPrismaUserFindUnique: vi.fn(),
    mockPrismaTenantFindUnique: vi.fn(),
    mockPrismaWebAuthnFindMany: vi.fn(),
    mockWithBypassRls: vi.fn(),
  };
});

vi.mock("@/lib/redis", () => ({
  getRedis: mockGetRedis,
  validateRedisConfig: vi.fn(),
}));

vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: mockCreateRateLimiter,
}));

// The real options builder runs by default (beforeEach), so the wire shape the
// enumeration tests compare is the one a browser receives.
vi.mock("@/lib/auth/webauthn/webauthn-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/webauthn/webauthn-server")>()),
  generateAuthenticationOpts: mockGenerateAuthenticationOpts,
}));

vi.mock("@/lib/auth/session/csrf", () => ({
  assertOrigin: mockAssertOrigin,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // findFirst keys by email and yields the id only; findUnique is
    // `resolveOwningTenantIdFromClient`'s read, and the tenant is then loaded
    // by that id rather than traversed through `user.tenant`.
    user: { findFirst: mockPrismaUserFindFirst, findUnique: mockPrismaUserFindUnique },
    tenant: { findUnique: mockPrismaTenantFindUnique },
    webAuthnCredential: { findMany: mockPrismaWebAuthnFindMany },
  },
}));

vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withBypassRls: mockWithBypassRls,
}));

vi.mock("@/lib/http/with-request-log", () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  withRequestLog: (fn: any) => fn,
}));

import { POST } from "./route";
import { _resetSubkeyCacheForTests } from "@/lib/auth/session/session-cache";
import { _resetDummyKeyForTests } from "@/lib/auth/webauthn/passkey-dummy-credentials";
import { PASSKEY_DUMMY_CREDENTIALS_MAX } from "@/lib/validations/common.server";

const { generateAuthenticationOpts: realGenerateAuthenticationOpts } =
  await vi.importActual<typeof import("@/lib/auth/webauthn/webauthn-server")>("@/lib/auth/webauthn/webauthn-server");

const rateLimiterFactorySnapshot = snapshotFactory(mockCreateRateLimiter);
const rateLimiter = mockCreateRateLimiter.mock.results[0]!.value as {
  check: typeof mockRateLimiterCheck;
};

// ── Test data ────────────────────────────────────────────────

const ROUTE_URL = "http://localhost:3000/api/auth/passkey/options/email";

const mockCredentials = [
  { credentialId: "cred-1-base64url", transports: ["usb"], prfSalt: null },
  { credentialId: "cred-2-base64url", transports: ["internal"], prfSalt: null },
];

// Seeds the three reads the route now makes: email → id, then the tenant id via
// `resolveOwningTenantIdFromClient`, then the tenant row. The user read carries
// the active membership as well as the column — column-only would resolve
// through the FALLBACK, which is exactly the stale value this gate must not use.
//
// `membershipTenantId` defaults to `tenantId` so every existing cell keeps the
// agreeing fixture it was written against; only the divergent cell below splits
// them, and it supplies its own `isBootstrap` per id.
function seedUser(opts: {
  id: string;
  tenantId?: string;
  membershipTenantId?: string;
  isBootstrap?: boolean;
}) {
  const tenantId = opts.tenantId ?? "tenant-1";
  mockPrismaUserFindFirst.mockResolvedValue({ id: opts.id });
  mockPrismaUserFindUnique.mockResolvedValue({
    tenantId,
    tenantMemberships: [{ tenantId: opts.membershipTenantId ?? tenantId }],
  });
  mockPrismaTenantFindUnique.mockResolvedValue({ isBootstrap: opts.isBootstrap ?? true });
}

// ── Setup ────────────────────────────────────────────────────

describe("POST /api/auth/passkey/options/email", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("WEBAUTHN_RP_ID", "localhost");
    vi.stubEnv("WEBAUTHN_PRF_SECRET", "e".repeat(64));
    vi.stubEnv("SESSION_TOKEN_HMAC_KEY", "5".repeat(64));
    _resetSubkeyCacheForTests();
    _resetDummyKeyForTests();

    mockAssertOrigin.mockReturnValue(null);
    mockRateLimiterCheck.mockResolvedValue({ allowed: true });
    mockGetRedis.mockReturnValue({ set: mockRedisSet });
    mockRedisSet.mockResolvedValue("OK");
    mockGenerateAuthenticationOpts.mockImplementation(realGenerateAuthenticationOpts);
    // withBypassRls: call the callback directly
    mockWithBypassRls.mockImplementation(
      (prisma: unknown, fn: (tx: unknown) => unknown) => fn(prisma),
    );
    // Default: user found, bootstrap tenant
    seedUser({ id: "user-1" });
    mockPrismaWebAuthnFindMany.mockResolvedValue(mockCredentials);
  });

  it("returns options with allowCredentials for known email", async () => {
    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(200);
    expect(json.options).toBeDefined();
    expect(json.challengeId).toMatch(/^[0-9a-f]{32}$/);
    expect(json.prfSalt).toBeDefined();
    // Real IDs, ordered by value, with no transport hints (see the
    // enumeration cases below for why).
    expect(json.options.allowCredentials).toEqual([
      { id: "cred-1-base64url", type: "public-key", transports: [] },
      { id: "cred-2-base64url", type: "public-key", transports: [] },
    ]);
  });

  it("stores challenge in Redis with same key pattern as discoverable flow", async () => {
    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    await POST(req);

    const { json } = await parseResponse(await POST(createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    })));
    expect(mockRedisSet).toHaveBeenLastCalledWith(
      expect.stringMatching(/^webauthn:challenge:signin:[0-9a-f]{32}$/),
      json.options.challenge,
      "EX",
      300,
    );
  });

  it("returns dummy credentials for unknown email (user enumeration mitigation)", async () => {
    mockPrismaUserFindFirst.mockResolvedValue(null);

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "unknown@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(200);
    expect(json.options).toBeDefined();
    expect(json.challengeId).toMatch(/^[0-9a-f]{32}$/);
    // Timing mitigation: dummy DB query with non-existent UUID
    expect(mockPrismaWebAuthnFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: NIL_UUID },
      }),
    );
    // generateAuthenticationOpts was still called (with dummy creds)
    expect(mockGenerateAuthenticationOpts).toHaveBeenCalled();
  });

  it("treats SSO tenant user as unknown (returns dummy credentials)", async () => {
    seedUser({ id: "user-sso", tenantId: "tenant-sso", isBootstrap: false });

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "sso@corp.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status } = await parseResponse(await POST(req));

    expect(status).toBe(200);
    // Timing mitigation: dummy DB query for SSO tenant user too
    expect(mockPrismaWebAuthnFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: NIL_UUID },
      }),
    );
  });

  it("treats an unresolvable tenant as not-found, matching the verify route", async () => {
    // Splitting the relation traversal into two reads made this arm reachable,
    // and it used to land on the ALLOW side while `passkey/verify` rejects the
    // same state — so the credential list and PRF salts were returned pre-auth
    // on a state sign-in refuses.
    //
    // `toHaveBeenCalled()` cannot express this: the route has TWO
    // `webAuthnCredential.findMany` sites behind one mock — the real list
    // (`userId: user.id`) and the dummy list (`userId: NIL_UUID`) — so the
    // previous version of this cell passed on either path and could not see the
    // behaviour change. The argument is the discriminator.
    seedUser({ id: "user-no-tenant" });
    mockPrismaTenantFindUnique.mockResolvedValue(null);

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "notenant@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status } = await parseResponse(await POST(req));

    // Still 200: the route must not leak which emails exist.
    expect(status).toBe(200);
    expect(mockPrismaWebAuthnFindMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-no-tenant" } }),
    );
  });

  it("returns the real credential list for a bootstrap-tenant user", async () => {
    // The allow half of the cell above, and the reason it is not vacuous: with
    // a resolvable bootstrap tenant the REAL list is fetched, so "not called
    // with the user id" above is a difference, not a constant.
    seedUser({ id: "user-bootstrap" });

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status } = await parseResponse(await POST(req));

    expect(status).toBe(200);
    expect(mockPrismaWebAuthnFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-bootstrap" } }),
    );
  });

  it("runs the bootstrap gate against the active membership, not the stale User.tenantId", async () => {
    // Every other cell seeds the same id in both places, so `tenant.findUnique`
    // answers identically whichever source the resolver reads and the outcome is
    // the same on both — the fixture cannot see precedence at all.
    //
    // This is the divergence the route's own comment names: SCIM moves the user
    // into an SSO tenant while `User.tenantId` still points at the bootstrap one
    // they left. So the two ids get OPPOSITE `isBootstrap` values, dispatched by
    // the id the stub is called with (a blanket mockResolvedValue would be as
    // blind as the same-id fixture). Reading the stale column would return the
    // real credential list and PRF salts PRE-AUTH for a user whose tenant
    // forbids passkey sign-in; reading the membership refuses.
    seedUser({
      id: "user-scim-moved",
      tenantId: "stale-home-tenant",
      membershipTenantId: "scim-provisioned-tenant",
    });
    mockPrismaTenantFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => ({
        isBootstrap: where.id !== "scim-provisioned-tenant",
      }),
    );

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "scim-moved@corp.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    // Still 200 with a well-formed options payload — the route must not leak
    // which emails exist, so refusal is expressed only by WHICH list is fetched.
    expect(status).toBe(200);
    expect(json.options).toBeDefined();
    // The discriminator: the dummy list, not this user's real credentials. The
    // paired allow half is "returns the real credential list for a
    // bootstrap-tenant user" above — without it, "not called with the user id"
    // could be a constant rather than a difference.
    expect(mockPrismaWebAuthnFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: NIL_UUID } }),
    );
    expect(mockPrismaWebAuthnFindMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "user-scim-moved" } }),
    );
    expect(mockPrismaTenantFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "scim-provisioned-tenant" } }),
    );
  });

  it("returns dummy credentials when user has zero credentials", async () => {
    mockPrismaWebAuthnFindMany.mockResolvedValue([]);

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status } = await parseResponse(await POST(req));

    expect(status).toBe(200);
    // Should call generateAuthenticationOpts with dummy (not empty array)
    const call = mockGenerateAuthenticationOpts.mock.calls[0][0];
    expect(call.length).toBeGreaterThan(0);
    expect(call).not.toEqual([]);
  });

  // ── A02-8: v1/v2/mixed PRF extension shape (T07/T08/T09) ──────────────

  describe("A02-8 PRF extension shape", () => {
    it("(T09 legacy) sends top-level eval only when every credential has NULL prfSalt", async () => {
      mockPrismaWebAuthnFindMany.mockResolvedValue([
        { credentialId: "cred-1", transports: ["usb"], prfSalt: null },
      ]);
      const req = createRequest("POST", ROUTE_URL, {
        body: { email: "test@example.com" },
        headers: { origin: "http://localhost:3000" },
      });
      const { status, json } = await parseResponse(await POST(req));

      expect(status).toBe(200);
      expect(json.options.extensions?.prf?.eval?.first).toBeDefined();
      expect(json.options.extensions?.prf?.evalByCredential).toBeUndefined();
      expect(json.prfSalt).toBe(json.options.extensions.prf.eval.first);
    });

    it("offers no per-credential salt before the assertion, even to an all-v2 or mixed account", async () => {
      // evalByCredential is keyed by real credential IDs and exists only for
      // real accounts: offering it pre-auth disclosed both.
      for (const creds of [
        [{ credentialId: "cred-A", transports: ["internal"], prfSalt: "a".repeat(64) }],
        [
          { credentialId: "cred-legacy", transports: ["usb"], prfSalt: null },
          { credentialId: "cred-v2", transports: ["internal"], prfSalt: "b".repeat(64) },
        ],
      ]) {
        mockPrismaWebAuthnFindMany.mockResolvedValue(creds);
        const { status, json } = await parseResponse(await POST(createRequest("POST", ROUTE_URL, {
          body: { email: "test@example.com" },
          headers: { origin: "http://localhost:3000" },
        })));

        expect(status).toBe(200);
        expect(json.options.extensions.prf).toEqual({ eval: { first: json.prfSalt } });
        expect(json.prfSalt).toMatch(/^[0-9a-f]{64}$/);
      }
    });

    it("(F3 enumeration mitigation) unknown-email branch emits v1-only PRF shape (no evalByCredential, no empty {})", async () => {
      mockPrismaUserFindFirst.mockResolvedValue(null);
      const req = createRequest("POST", ROUTE_URL, {
        body: { email: "nobody@example.com" },
        headers: { origin: "http://localhost:3000" },
      });
      const { status, json } = await parseResponse(await POST(req));

      expect(status).toBe(200);
      // Same shape as the all-v1 real-user branch — eval.first present,
      // evalByCredential absent. This is the enumeration-equalization guarantee.
      expect(json.options.extensions?.prf?.eval?.first).toBeDefined();
      expect(json.options.extensions?.prf?.evalByCredential).toBeUndefined();
      expect(json.prfSalt).toBe(json.options.extensions.prf.eval.first);
    });
  });

  it("returns 400 for invalid email format", async () => {
    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "not-an-email" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(400);
    expect(json.error).toBe("VALIDATION_ERROR");
  });

  it("returns 400 for missing email", async () => {
    const req = createRequest("POST", ROUTE_URL, {
      body: {},
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(400);
    expect(json.error).toBe("VALIDATION_ERROR");
  });

  it("returns 400 for invalid JSON body", async () => {
    const req = new (await import("next/server")).NextRequest(ROUTE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", origin: "http://localhost:3000" },
      body: "not-json",
    } as ConstructorParameters<typeof import("next/server").NextRequest>[1]);
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(400);
    expect(json.error).toBe("INVALID_JSON");
  });

  it("returns 403 when origin is invalid", async () => {
    const { NextResponse } = await import("next/server");
    mockAssertOrigin.mockReturnValue(
      NextResponse.json({ error: "FORBIDDEN" }, { status: 403 }),
    );

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://evil.com" },
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
  });

  it("returns 429 when rate limited", async () => {
    mockRateLimiterCheck.mockResolvedValue({ allowed: false });

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      // checkIpRateLimit fails-open when extractClientIp returns null; provide an
      // IP so the limiter is actually consulted in this test.
      headers: { origin: "http://localhost:3000", "x-forwarded-for": "203.0.113.5" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(429);
    expect(json.error).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("returns 503 when Redis is unavailable", async () => {
    mockGetRedis.mockReturnValue(null);

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(503);
    expect(json.error).toBe("SERVICE_UNAVAILABLE");
  });

  it("fails closed (503, no mutation) when Redis is unavailable", async () => {
    await assertRedisFailClosed({
      invoke: () =>
        POST(
          createRequest("POST", ROUTE_URL, {
            body: { email: "test@example.com" },
            // checkIpRateLimit fails-open when extractClientIp returns null; provide
            // an IP so the limiter is actually consulted in this test.
            headers: { origin: "http://localhost:3000", "x-forwarded-for": "203.0.113.5" },
          }),
        ),
      limiter: rateLimiter,
      expectation: { envelope: "canonical" },
      assertNoMutation: [mockRedisSet],
      limiterFactory: rateLimiterFactorySnapshot.replay(),
      failure: { allowed: false, redisErrored: true },
    });
  });

  it("returns 503 when WEBAUTHN_RP_ID is not set", async () => {
    delete process.env.WEBAUTHN_RP_ID;

    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { status, json } = await parseResponse(await POST(req));

    expect(status).toBe(503);
    expect(json.error).toBe("SERVICE_UNAVAILABLE");
  });

  it("response shape is identical for known vs unknown email", async () => {
    // Known email
    const req1 = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { json: json1 } = await parseResponse(await POST(req1));

    // Unknown email
    mockPrismaUserFindFirst.mockResolvedValue(null);
    const req2 = createRequest("POST", ROUTE_URL, {
      body: { email: "unknown@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    const { json: json2 } = await parseResponse(await POST(req2));

    // Both should have the same top-level keys
    expect(Object.keys(json1).sort()).toEqual(Object.keys(json2).sort());
    expect(json1.options).toBeDefined();
    expect(json2.options).toBeDefined();
    expect(json1.challengeId).toBeDefined();
    expect(json2.challengeId).toBeDefined();
  });

  it("uses withBypassRls for cross-tenant lookup", async () => {
    const req = createRequest("POST", ROUTE_URL, {
      body: { email: "test@example.com" },
      headers: { origin: "http://localhost:3000" },
    });
    await POST(req);

    expect(mockWithBypassRls).toHaveBeenCalled();
  });

  describe("non-identifiability of an unknown address", () => {
    const post = async (email: string) =>
      (await parseResponse(await POST(createRequest("POST", ROUTE_URL, {
        body: { email },
        headers: { origin: "http://localhost:3000" },
      })))).json;
    const ids = (json: { options: { allowCredentials: { id: string }[] } }) =>
      json.options.allowCredentials.map((c) => c.id);

    beforeEach(() => {
      mockPrismaUserFindFirst.mockResolvedValue(null);
    });

    it("answers the same unknown address with the same credential IDs every time", async () => {
      const first = await post("nobody@example.com");
      const second = await post("nobody@example.com");

      expect(ids(first).length).toBeGreaterThan(0);
      expect(ids(second)).toEqual(ids(first));
    });

    it("makes the same lookups for an unknown address as for a known one", async () => {
      // Timing: the unknown path must not return after the first read.
      const reads = () => ({
        userById: mockPrismaUserFindUnique.mock.calls.length,
        tenant: mockPrismaTenantFindUnique.mock.calls.length,
        credentials: mockPrismaWebAuthnFindMany.mock.calls.length,
      });
      mockPrismaUserFindFirst.mockResolvedValue({ id: "user-1" });
      await post("test@example.com");
      const known = reads();
      vi.clearAllMocks();
      mockPrismaUserFindFirst.mockResolvedValue(null);
      await post("nobody@example.com");

      expect(reads()).toEqual(known);
      expect(known).toEqual({ userById: 1, tenant: 1, credentials: 1 });
    });

    it("answers different unknown addresses with different credential IDs", async () => {
      expect(ids(await post("nobody@example.com"))).not.toEqual(ids(await post("someone-else@example.com")));
    });

    it("gives an unknown address stand-ins of a bounded count and of real credential ID lengths", async () => {
      const lengths = new Set<number>();
      for (let i = 0; i < 40; i++) {
        const got = ids(await post(`probe-${i}@example.com`));
        expect(got.length).toBeGreaterThanOrEqual(1);
        expect(got.length).toBeLessThanOrEqual(PASSKEY_DUMMY_CREDENTIALS_MAX);
        for (const id of got) lengths.add(Buffer.from(id, "base64url").length);
      }
      // Byte lengths common authenticators issue; not one fixed length.
      expect([...lengths].every((l) => [16, 20, 32, 48, 64].includes(l))).toBe(true);
      expect(lengths.size).toBeGreaterThan(1);
    });

    it("shapes every allowCredentials entry and the PRF extension the same for a real account and a stand-in", async () => {
      mockPrismaUserFindFirst.mockResolvedValue({ id: "user-1" });
      mockPrismaWebAuthnFindMany.mockResolvedValue([
        { credentialId: "cred-1-base64url", transports: ["internal", "hybrid"], prfSalt: "c".repeat(64) },
      ]);
      const known = await post("test@example.com");
      mockPrismaUserFindFirst.mockResolvedValue(null);
      const unknown = await post("nobody@example.com");

      const entryShape = (j: typeof known) =>
        j.options.allowCredentials.map((c: Record<string, unknown>) => ({ ...c, id: "<id>" }));
      expect(new Set(entryShape(known).map((e: unknown) => JSON.stringify(e)))).toEqual(
        new Set(entryShape(unknown).map((e: unknown) => JSON.stringify(e))),
      );
      expect(known.options.extensions).toEqual(unknown.options.extensions);
      expect(Object.keys(known.options).sort()).toEqual(Object.keys(unknown.options).sort());
    });
  });
});
