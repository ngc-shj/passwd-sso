/**
 * Integration-style scenario tests for the Service Account lifecycle.
 *
 * These tests exercise multi-step flows across multiple route handlers.
 * Prisma is mocked to simulate DB state changes between calls.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_SESSION } from "../helpers/mock-auth";
import {
  createRequest,
  parseResponse,
  createParams,
} from "../helpers/request-builder";

// ─── Hoisted mocks ────────────────────────────────────────────────────────────

const {
  mockAuth,
  mockRequireTenantPermission,
  mockWithTenantRls,
  mockWithBypassRls,
  mockLogAudit,
  mockRateLimiterCheck,
  mockDispatchTenantWebhook,
  mockHashToken,
  mockServiceAccountCount,
  mockServiceAccountCreate,
  mockServiceAccountFindUnique,
  mockServiceAccountUpdate,
  mockServiceAccountDelete,
  mockServiceAccountTokenFindUnique,
  mockServiceAccountTokenUpdate,
  mockServiceAccountTokenUpdateMany,
  mockServiceAccountTokenCount,
  mockServiceAccountTokenCreate,
  mockPasswordsAuthOrToken,
  mockRequireRecentSession,
} = vi.hoisted(() => ({
  mockAuth: vi.fn(),
  mockRequireTenantPermission: vi.fn(),
  mockWithTenantRls: vi.fn(async (p: unknown, _t: unknown, fn: (tx: unknown) => unknown) => fn(p)),
  mockWithBypassRls: vi.fn(async (p: unknown, fn: (tx: unknown) => unknown) => fn(p)),
  mockLogAudit: vi.fn(),
  mockRateLimiterCheck: vi.fn().mockResolvedValue({ allowed: true }),
  mockDispatchTenantWebhook: vi.fn(),
  mockHashToken: vi.fn().mockReturnValue("hashed-token"),
  mockServiceAccountCount: vi.fn(),
  mockServiceAccountCreate: vi.fn(),
  mockServiceAccountFindUnique: vi.fn(),
  mockServiceAccountUpdate: vi.fn(),
  mockServiceAccountDelete: vi.fn(),
  mockServiceAccountTokenFindUnique: vi.fn(),
  mockServiceAccountTokenUpdate: vi.fn(),
  mockServiceAccountTokenUpdateMany: vi.fn(),
  mockServiceAccountTokenCount: vi.fn(),
  mockServiceAccountTokenCreate: vi.fn(),
  mockPasswordsAuthOrToken: vi.fn(),
  mockRequireRecentSession: vi.fn().mockResolvedValue(null),
}));

// ─── Module mocks ─────────────────────────────────────────────────────────────

const { mockLockFootholdWriter } = vi.hoisted(() => ({
  mockLockFootholdWriter: vi.fn(async () => new Map()),
}));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/tenant/foothold-write-gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tenant/foothold-write-gate")>()),
  lockFootholdWriter: mockLockFootholdWriter,
}));
vi.mock("@/lib/auth/session/recent-current-auth-method", () => ({
  requireRecentCurrentAuthMethod: mockRequireRecentSession,
}));

vi.mock("@/lib/auth/access/tenant-auth", () => {
  class TenantAuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "TenantAuthError";
      this.status = status;
    }
  }
  return {
    requireTenantPermission: mockRequireTenantPermission,
    TenantAuthError,
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    serviceAccount: {
      count: mockServiceAccountCount,
      create: mockServiceAccountCreate,
      findUnique: mockServiceAccountFindUnique,
      // The service layer's scoped pre-read and locked re-read (findFirst + saWhere).
      findFirst: mockServiceAccountFindUnique,
      update: mockServiceAccountUpdate,
      deleteMany: mockServiceAccountDelete,
    },
    serviceAccountToken: {
      findUnique: mockServiceAccountTokenFindUnique,
      findFirst: mockServiceAccountTokenFindUnique,
      update: mockServiceAccountTokenUpdate,
      updateMany: mockServiceAccountTokenUpdateMany,
      count: mockServiceAccountTokenCount,
      create: mockServiceAccountTokenCreate,
    },
    serviceAccountEntryGrant: { findMany: vi.fn().mockResolvedValue([]) },
    // The validator's creator-authority read (saTokenCreatorVerdicts): VALIDATE_CREATOR is an active ADMIN.
    tenantMember: {
      findMany: vi.fn().mockResolvedValue([
        { userId: "c0000000-0000-4000-8000-000000000001", role: "ADMIN", deactivatedAt: null },
      ]),
    },
    tenantMemberDeparture: { findMany: vi.fn().mockResolvedValue([]) },
    teamMember: { findMany: vi.fn().mockResolvedValue([]) },
    // Advisory lock used to serialize concurrent SA token issuance.
    $executeRaw: vi.fn().mockResolvedValue(0),
    // lockServiceAccount's row lock (the PUT re-reads its class under it).
    $queryRaw: vi.fn().mockResolvedValue([
      { id: "sa-locked", is_active: true, team_id: null, deactivated_via: null, ecdh_public_key_fingerprint: null, ecdh_public_key_registered_at: null },
    ]),
  },
}));

vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withTenantRls: mockWithTenantRls,
  withBypassRls: mockWithBypassRls,
}));

vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAudit,
  extractRequestMeta: () => ({ ip: "127.0.0.1", userAgent: "test", acceptLanguage: null }),
  tenantAuditBase: vi.fn((_, userId, tenantId) => ({ scope: "TENANT", userId, tenantId })),
}));

vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({ check: mockRateLimiterCheck }),
}));

vi.mock("@/lib/http/with-request-log", () => ({
  withRequestLog: (handler: (...args: unknown[]) => unknown) => handler,
}));

vi.mock("@/lib/webhook-dispatcher", () => ({
  dispatchTenantWebhook: mockDispatchTenantWebhook,
}));

vi.mock("@/lib/crypto/crypto-server", () => ({
  hashToken: mockHashToken,
}));

// Do NOT mock service-account-token — let the real validateServiceAccountToken and
// parseSaTokenScopes run; their Prisma dependencies are intercepted via mocked prisma/withBypassRls.

// passwords route uses authOrToken from @/lib/auth-or-token
vi.mock("@/lib/auth/session/auth-or-token", () => ({
  authOrToken: mockPasswordsAuthOrToken,
  hasUserId: (a: { userId?: string }) => "userId" in a,
}));

vi.mock("@/lib/auth/policy/access-restriction", () => ({
  enforceAccessRestriction: vi.fn().mockResolvedValue(null),
}));

// ─── Route imports (after mocks) ─────────────────────────────────────────────

import { POST as createSA } from "@/app/api/tenant/service-accounts/route";
import {
  GET as getSA,
  PUT as updateSA,
  DELETE as deleteSA,
} from "@/app/api/tenant/service-accounts/[id]/route";
import {
  POST as createToken,
} from "@/app/api/tenant/service-accounts/[id]/tokens/route";
import {
  validateServiceAccountToken,
  parseSaTokenScopes,
  type SaTokenValidateRow,
} from "@/lib/auth/tokens/service-account-token";
import { authOrToken } from "@/lib/auth/session/auth-or-token";

// ─── Shared fixtures ─────────────────────────────────────────────────────────

const ACTOR = { tenantId: "a0000000-0000-4000-8000-000000000001", role: "ADMIN" };
const SA_ID = "5a000000-0000-4000-8000-000000000001";
const TOKEN_ID = "70000000-0000-4000-8000-000000000001";

const BASE_SA = {
  id: SA_ID,
  name: "ci-bot",
  description: "CI pipeline bot",
  identityType: "SERVICE_ACCOUNT",
  isActive: true,
  teamId: null,
  tenantId: "a0000000-0000-4000-8000-000000000001",
  createdAt: new Date("2025-01-01T00:00:00Z"),
  updatedAt: new Date("2025-01-01T00:00:00Z"),
  createdBy: { id: DEFAULT_SESSION.user.id, name: "Test User", email: "user@example.com" },
  _count: { tokens: 0 },
};

const BASE_TOKEN = {
  id: TOKEN_ID,
  serviceAccountId: SA_ID,
  tenantId: "a0000000-0000-4000-8000-000000000001",
  tokenHash: "hashed-token",
  prefix: "sa_abcd",
  name: "deploy-token",
  scope: "vault:status",
  expiresAt: new Date(Date.now() + 90 * 24 * 3600 * 1000),
  createdAt: new Date(),
  revokedAt: null,
  lastUsedAt: null,
};

const VALIDATE_CREATOR = "c0000000-0000-4000-8000-000000000001";

/** The row validateServiceAccountToken selects, typed against its select. */
const validateRow = (over: Partial<SaTokenValidateRow> = {}): SaTokenValidateRow => ({
  id: BASE_TOKEN.id,
  serviceAccountId: BASE_TOKEN.serviceAccountId,
  tenantId: BASE_TOKEN.tenantId,
  scope: BASE_TOKEN.scope,
  expiresAt: BASE_TOKEN.expiresAt,
  revokedAt: null,
  lastUsedAt: null,
  createdById: VALIDATE_CREATOR,
  createdAt: BASE_TOKEN.createdAt,
  issuedVia: "TENANT",
  creatorUnrecorded: false,
  serviceAccount: { isActive: true, tenantId: BASE_TOKEN.tenantId, teamId: null },
  ...over,
}) satisfies SaTokenValidateRow;

// ─── Scenario 1: SA CRUD lifecycle ───────────────────────────────────────────

describe("Scenario 1: SA CRUD lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
  });

  it("step 1: creates SA via POST and returns the new resource", async () => {
    mockServiceAccountCount.mockResolvedValue(0);
    mockServiceAccountCreate.mockResolvedValue({ ...BASE_SA });

    const req = createRequest("POST", "http://localhost/api/tenant/service-accounts", {
      body: { name: "ci-bot", description: "CI pipeline bot" },
    });
    const res = await createSA(req);
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(json.id).toBe(SA_ID);
    expect(json.name).toBe("ci-bot");
    expect(json.isActive).toBe(true);
    expect(mockLockFootholdWriter).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ actorId: DEFAULT_SESSION.user.id, permission: "tenant:serviceAccount:manage" }),
    );
  });

  it("step 2: retrieves SA via GET and verifies fields", async () => {
    mockServiceAccountFindUnique.mockResolvedValue({ ...BASE_SA });

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await getSA(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.id).toBe(SA_ID);
    expect(json.name).toBe("ci-bot");
    expect(json.description).toBe("CI pipeline bot");
    expect(json.isActive).toBe(true);
    expect(json.identityType).toBe("SERVICE_ACCOUNT");
  });

  it("step 3: updates SA name via PUT and verifies the updated value", async () => {
    // First call: existence check; second call: updated record
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "a0000000-0000-4000-8000-000000000001" });
    mockServiceAccountUpdate.mockResolvedValue({
      ...BASE_SA,
      name: "ci-bot-v2",
      updatedAt: new Date(),
    });

    const req = createRequest("PUT", `http://localhost/api/tenant/service-accounts/${SA_ID}`, {
      body: { name: "ci-bot-v2" },
    });
    const res = await updateSA(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.name).toBe("ci-bot-v2");
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "SERVICE_ACCOUNT_UPDATE", tenantId: "a0000000-0000-4000-8000-000000000001" }),
    );
  });

  it("step 4: deletes SA via DELETE — hard-deletes (cascade removes tokens)", async () => {
    mockServiceAccountFindUnique.mockResolvedValue({ id: SA_ID, tenantId: "a0000000-0000-4000-8000-000000000001" });
    mockServiceAccountDelete.mockResolvedValue({ count: 1 });

    const req = createRequest("DELETE", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await deleteSA(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "SERVICE_ACCOUNT_DELETE", tenantId: "a0000000-0000-4000-8000-000000000001" }),
    );
  });

  it("step 4 follow-up: GET after delete returns 404 (record no longer exists)", async () => {
    // After hard-delete, the record is gone from the database.
    mockServiceAccountFindUnique.mockResolvedValue(null);

    const req = createRequest("GET", `http://localhost/api/tenant/service-accounts/${SA_ID}`);
    const res = await getSA(req, createParams({ id: SA_ID }));
    const { status } = await parseResponse(res);

    expect(status).toBe(404);
  });
});

// ─── Scenario 2: SA token issuance and validation ────────────────────────────

describe("Scenario 2: SA token issuance and authentication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(DEFAULT_SESSION);
    mockRequireTenantPermission.mockResolvedValue(ACTOR);
  });

  it("issues a token — plaintext returned once with sa_ prefix", async () => {
    mockServiceAccountFindUnique.mockResolvedValue({
      id: SA_ID,
      tenantId: "a0000000-0000-4000-8000-000000000001",
      isActive: true,
    });

    mockServiceAccountTokenCount.mockResolvedValue(0);
    mockServiceAccountTokenCreate.mockResolvedValue({ ...BASE_TOKEN });

    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    const req = createRequest(
      "POST",
      `http://localhost/api/tenant/service-accounts/${SA_ID}/tokens`,
      { body: { name: "deploy-token", scope: ["vault:status"], expiresAt } },
    );
    const res = await createToken(req, createParams({ id: SA_ID }));
    const { status, json } = await parseResponse(res);

    expect(status).toBe(201);
    expect(json.token).toMatch(/^sa_/);
    expect(typeof json.token).toBe("string");
    expect(json.id).toBe(TOKEN_ID);
    expect(mockLockFootholdWriter).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ actorId: DEFAULT_SESSION.user.id, permission: "tenant:serviceAccount:manage" }),
    );
    // Token response must have Cache-Control: no-store
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("validates token — hashToken(plaintext) → findUnique → returns valid data", async () => {
    // Simulate the DB lookup that validateServiceAccountToken performs internally.
    // mockHashToken is already wired to return "hashed-token".
    mockServiceAccountTokenFindUnique.mockResolvedValue(validateRow());
    mockServiceAccountTokenUpdate.mockResolvedValue({});

    // validateServiceAccountToken is the real implementation from service-account-token.ts;
    // its Prisma calls are intercepted by mockWithBypassRls + mockServiceAccountTokenFindUnique.
    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/v1/test", {
      headers: { Authorization: "Bearer sa_plaintexttoken123" },
    });

    const result = await validateServiceAccountToken(req);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.serviceAccountId).toBe(SA_ID);
      expect(result.data.tenantId).toBe("a0000000-0000-4000-8000-000000000001");
      expect(result.data.tokenId).toBe(TOKEN_ID);
      expect(result.data.scopes).toEqual(["vault:status"]);
    }
    // hashToken was called with the plaintext
    expect(mockHashToken).toHaveBeenCalledWith("sa_plaintexttoken123");
  });
});

// ─── Scenario 3: SA deactivation → token rejection ───────────────────────────

describe("Scenario 3: SA deactivation → token rejection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("token validates when SA is active", async () => {
    mockServiceAccountTokenFindUnique.mockResolvedValue(validateRow());
    mockServiceAccountTokenUpdate.mockResolvedValue({});

    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/v1/test", {
      headers: { Authorization: "Bearer sa_activetoken" },
    });

    const result = await validateServiceAccountToken(req);
    expect(result.ok).toBe(true);
  });

  it("token is rejected with SA_INACTIVE when SA is deactivated", async () => {
    // Same token hash, but serviceAccount.isActive is now false
    mockServiceAccountTokenFindUnique.mockResolvedValue(
      validateRow({ serviceAccount: { isActive: false, tenantId: BASE_TOKEN.tenantId, teamId: null } }),
    );

    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/v1/test", {
      headers: { Authorization: "Bearer sa_activetoken" },
    });

    const result = await validateServiceAccountToken(req);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("SA_INACTIVE");
    }
  });
});

// ─── Scenario 4: SA token on non-v1 endpoint rejection ───────────────────────

describe("Scenario 4: SA token rejected on non-v1 (session-only) endpoints", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // No active session
    mockAuth.mockResolvedValue(null);
  });

  it("authOrToken returns service_account when SA bearer is presented", async () => {
    mockPasswordsAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "a0000000-0000-4000-8000-000000000001",
      tokenId: TOKEN_ID,
      scopes: ["passwords:read"],
    });

    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/passwords", {
      headers: { Authorization: "Bearer sa_validtoken" },
    });

    const result = await authOrToken(req);
    expect(result).toMatchObject({ type: "service_account" });
  });

  it("non-v1 /api/passwords route returns 401 when authOrToken yields service_account", async () => {
    // passwords/route.ts checks: if (!authResult || authResult.type === "service_account") → 401
    mockPasswordsAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "a0000000-0000-4000-8000-000000000001",
      tokenId: TOKEN_ID,
      scopes: ["passwords:read"],
    });

    const { GET: getPasswords } = await import(
      "@/app/api/passwords/route"
    );

    const req = createRequest("GET", "http://localhost/api/passwords", {
      headers: { Authorization: "Bearer sa_validtoken" },
    });
    const res = await getPasswords(req);
    const { status } = await parseResponse(res);

    expect(status).toBe(401);
  });
});

// ─── Scenario 5: SA token on v1 endpoint with scope checks ───────────────────

describe("Scenario 5: SA token on v1 endpoint — authOrToken dispatch and scope parsing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("authOrToken returns service_account result for sa_ bearer", async () => {
    // Use the mocked authOrToken (from @/lib/auth-or-token mock)
    mockPasswordsAuthOrToken.mockResolvedValue({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "a0000000-0000-4000-8000-000000000001",
      tokenId: TOKEN_ID,
      scopes: ["passwords:read", "tags:read"],
    });

    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/v1/test", {
      headers: { Authorization: "Bearer sa_validtoken" },
    });

    const result = await authOrToken(req, "passwords:read" as Parameters<typeof authOrToken>[1]);
    expect(result).toMatchObject({
      type: "service_account",
      serviceAccountId: SA_ID,
      tenantId: "a0000000-0000-4000-8000-000000000001",
      tokenId: TOKEN_ID,
    });
  });

  it("parseSaTokenScopes correctly parses CSV scope string", () => {
    const scopes = parseSaTokenScopes("passwords:read,tags:read,passwords:write");
    expect(scopes).toEqual(["passwords:read", "tags:read", "passwords:write"]);
  });

  it("parseSaTokenScopes drops unknown scopes", () => {
    const scopes = parseSaTokenScopes("passwords:read,unknown:scope,vault:unlock");
    expect(scopes).toEqual(["passwords:read"]);
  });

  it("parseSaTokenScopes returns empty array for empty CSV", () => {
    expect(parseSaTokenScopes("")).toEqual([]);
  });

  it("scope is preserved correctly from token create → DB → validation result", async () => {
    // When a token is stored with scope "passwords:read,tags:read" and later
    // retrieved, parseSaTokenScopes must return both scopes.
    const storedScope = "passwords:read,tags:read";
    mockServiceAccountTokenFindUnique.mockResolvedValue(validateRow({ scope: storedScope }));
    mockServiceAccountTokenUpdate.mockResolvedValue({});

    const { NextRequest } = await import("next/server");
    const req = new NextRequest("http://localhost/api/v1/test", {
      headers: { Authorization: "Bearer sa_multiscopetoken" },
    });

    const result = await validateServiceAccountToken(req);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.scopes).toEqual(["passwords:read", "tags:read"]);
    }
  });
});
