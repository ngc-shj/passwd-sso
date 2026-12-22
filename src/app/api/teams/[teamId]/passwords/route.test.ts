import { describe, it, expect, vi, beforeEach } from "vitest";
import { createRequest, createParams } from "@/__tests__/helpers/request-builder";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { teamLockQuery } from "@/__tests__/helpers/team-rotation-lock-mock";

const { mockAuth, mockCheckAuth, mockPrismaTeamPasswordEntry, mockPrismaTeamFolder, mockTeamQueryRaw, mockPrismaTeamTag, mockAuditLogCreate, mockRequireTeamPermission, TeamAuthError, mockWithTeamTenantRls, mockWithBypassRls, mockLogAudit } = vi.hoisted(() => {
  class _TeamAuthError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "TeamAuthError";
      this.status = status;
    }
  }
  return {
    mockAuth: vi.fn(),
    mockCheckAuth: vi.fn(),
    mockPrismaTeamPasswordEntry: {
      findMany: vi.fn(),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    mockPrismaTeamFolder: { findUnique: vi.fn() },
    // The service's team key-version read (SELECT ... FROM teams ... FOR SHARE).
    mockTeamQueryRaw: vi.fn(),
    mockPrismaTeamTag: { count: vi.fn().mockResolvedValue(0) },
    mockAuditLogCreate: vi.fn(),
    mockRequireTeamPermission: vi.fn(),
    TeamAuthError: _TeamAuthError,
    mockWithTeamTenantRls: vi.fn(async (_teamId: string, fn: () => unknown) => fn()),
    mockWithBypassRls: vi.fn(async (prisma: unknown, fn: (tx: unknown) => unknown) => fn(prisma)),
    mockLogAudit: vi.fn(),
  };
});

const { mockUserFindMany } = vi.hoisted(() => ({ mockUserFindMany: vi.fn() }));

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/auth/session/check-auth", () => ({ checkAuth: mockCheckAuth }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    teamPasswordEntry: mockPrismaTeamPasswordEntry,
    teamFolder: mockPrismaTeamFolder,
    $queryRaw: mockTeamQueryRaw,
    $executeRaw: vi.fn(),
    teamTag: mockPrismaTeamTag,
    auditLog: { create: mockAuditLogCreate },
    user: { findMany: mockUserFindMany },
  },
}));
vi.mock("@/lib/auth/access/team-auth", () => ({
  requireTeamPermission: mockRequireTeamPermission,
  TeamAuthError,
}));
vi.mock("@/lib/tenant-context", () => ({
  withTeamTenantRls: mockWithTeamTenantRls,
}));
vi.mock("@/lib/tenant-rls", async (importOriginal) => ({ ...(await importOriginal()) as Record<string, unknown>,
  withBypassRls: mockWithBypassRls,
}));
vi.mock("@/lib/audit/audit", () => ({
  logAuditAsync: mockLogAudit,
  extractRequestMeta: () => ({}),
  teamAuditBase: vi.fn((_, userId, teamId) => ({ scope: "TEAM", userId, teamId })),
}));

import { GET, POST } from "./route";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { ENTRY_TYPE, TEAM_ROLE } from "@/lib/constants";

const TEAM_ID = "team-123";
const now = new Date("2025-01-01T00:00:00Z");

const TAG_ID = "3f0c1a52-7b1e-4c55-9d1a-0a1b2c3d4e5f";
const FOLDER_ID = "8e2d4b76-1c3a-4f90-a2b5-6c7d8e9f0a1b";

describe("GET /api/teams/[teamId]/passwords", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockUserFindMany.mockResolvedValue([{ id: "u1", name: "User", email: "user@example.com", image: null }]);
    mockCheckAuth.mockResolvedValue({ ok: true, auth: { type: "session", userId: "test-user-id" } });
    mockRequireTeamPermission.mockResolvedValue({ role: TEAM_ROLE.MEMBER });
    mockAuditLogCreate.mockResolvedValue({});
    mockPrismaTeamPasswordEntry.deleteMany.mockResolvedValue({ count: 0 });
  });

  it("returns 401 when unauthenticated", async () => {
    mockCheckAuth.mockResolvedValue({ ok: false, response: new Response(JSON.stringify({ error: "UNAUTHORIZED" }), { status: 401 }) });
    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(401);
  });

  it("returns 403 when user lacks permission", async () => {
    mockRequireTeamPermission.mockRejectedValue(
      new TeamAuthError("FORBIDDEN", 403)
    );
    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(403);
  });

  it("rethrows non-TeamAuthError from GET", async () => {
    mockRequireTeamPermission.mockRejectedValue(new Error("unexpected"));
    await expect(
      GET(
        createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
        createParams({ teamId: TEAM_ID }),
      ),
    ).rejects.toThrow("unexpected");
  });

  it("returns encrypted overviews as-is (E2E mode)", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([
      {
        id: "pw-1",
        entryType: ENTRY_TYPE.LOGIN,
        encryptedOverview: "enc-overview",
        overviewIv: "aabbccdd11223344",
        overviewAuthTag: "aabbccdd11223344aabbccdd11223344",
        aadVersion: 1,
        teamKeyVersion: 1,
        isArchived: false,
        favorites: [{ id: "fav-1" }],
        tags: [],
        createdById: "u1",
        updatedById: "u1",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ]);

    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json).toHaveLength(1);
    expect(json[0].encryptedOverview).toBe("enc-overview");
    expect(json[0].overviewIv).toBe("aabbccdd11223344");
    expect(json[0].teamKeyVersion).toBe(1);
    expect(json[0].isFavorite).toBe(true);
    expect(json[0].entryType).toBe(ENTRY_TYPE.LOGIN);
    // Should NOT contain decrypted fields
    expect(json[0].title).toBeUndefined();
    expect(json[0].username).toBeUndefined();
  });

  it("hydrates creator and updater after the team context, with an id-only updater whose users row does not come back", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([
      {
        id: "pw-1",
        entryType: ENTRY_TYPE.LOGIN,
        encryptedOverview: "enc-overview",
        overviewIv: "aabbccdd11223344",
        overviewAuthTag: "aabbccdd11223344aabbccdd11223344",
        aadVersion: 1,
        teamKeyVersion: 1,
        isArchived: false,
        favorites: [],
        tags: [],
        createdById: "u1",
        updatedById: "u-departed",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ]);

    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json[0].createdBy).toEqual({ id: "u1", name: "User", email: "user@example.com", image: null });
    expect(json[0].updatedBy).toEqual({ id: "u-departed", name: null, email: null });
    expect(json[0]).not.toHaveProperty("createdById");
    const { include } = mockPrismaTeamPasswordEntry.findMany.mock.calls[0][0];
    expect(include).not.toHaveProperty("createdBy");
    expect(include).not.toHaveProperty("updatedBy");
    expect(mockWithBypassRls).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Function),
      BYPASS_GRANT.CROSS_TENANT_USER_LOOKUP,
    );
  });

  it("includes encrypted blobs when include=blob is requested", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([
      {
        id: "pw-1",
        entryType: ENTRY_TYPE.LOGIN,
        encryptedBlob: "enc-blob",
        blobIv: "blob-iv",
        blobAuthTag: "blob-auth-tag",
        encryptedOverview: "enc-overview",
        overviewIv: "aabbccdd11223344",
        overviewAuthTag: "aabbccdd11223344aabbccdd11223344",
        aadVersion: 1,
        teamKeyVersion: 1,
        isArchived: false,
        favorites: [],
        tags: [],
        createdById: "u1",
        updatedById: "u1",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ]);

    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { include: "blob" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json[0].encryptedBlob).toBe("enc-blob");
    expect(json[0].blobIv).toBe("blob-iv");
    expect(json[0].blobAuthTag).toBe("blob-auth-tag");
  });

  it("filters by entryType when type query param is provided", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { type: "SECURE_NOTE" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ entryType: "SECURE_NOTE" }),
      })
    );
  });

  it("does not filter by entryType when type param is absent", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    const call = mockPrismaTeamPasswordEntry.findMany.mock.calls[0][0];
    expect(call.where).not.toHaveProperty("entryType");
  });

  it("filters by trash when trash=true", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { trash: "true" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: { not: null } }),
      })
    );
  });

  it("excludes deleted items by default", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
      })
    );
  });

  it("filters by archived when archived=true", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { archived: "true" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ isArchived: true }),
      })
    );
  });

  it("excludes archived items by default", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ isArchived: false }),
      })
    );
  });

  it("filters by favorites when favorites=true", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { favorites: "true" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          favorites: { some: { userId: "test-user-id" } },
        }),
      })
    );
  });

  it("filters by tag when tag param is provided", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { tag: TAG_ID },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tags: { some: { id: TAG_ID } },
        }),
      })
    );
  });

  it("filters by folder when folder param is provided", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        searchParams: { folder: FOLDER_ID },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(mockPrismaTeamPasswordEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          teamFolderId: FOLDER_ID,
        }),
      })
    );
  });

  it.each(["tag", "folder"])(
    "returns an empty list without querying when %s is not a uuid",
    async (key) => {
      const res = await GET(
        createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
          searchParams: { [key]: "not-a-uuid" },
        }),
        createParams({ teamId: TEAM_ID }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([]);
      expect(mockPrismaTeamPasswordEntry.findMany).not.toHaveBeenCalled();
    },
  );

  it("returns requireReprompt and expiresAt in list response", async () => {
    const expiresDate = new Date("2026-12-31T00:00:00Z");
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([
      {
        id: "pw-1",
        entryType: ENTRY_TYPE.LOGIN,
        encryptedOverview: "enc-overview",
        overviewIv: "aabbccdd11223344",
        overviewAuthTag: "aabbccdd11223344aabbccdd11223344",
        aadVersion: 1,
        teamKeyVersion: 1,
        isArchived: false,
        requireReprompt: true,
        expiresAt: expiresDate,
        favorites: [],
        tags: [],
        createdById: "u1",
        updatedById: "u1",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ]);

    const res = await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json[0].requireReprompt).toBe(true);
    expect(json[0].expiresAt).toBe(expiresDate.toISOString());
  });

  it("does not filter by folder when folder param is absent", async () => {
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([]);

    await GET(
      createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`),
      createParams({ teamId: TEAM_ID }),
    );
    const call = mockPrismaTeamPasswordEntry.findMany.mock.calls[0][0];
    expect(call.where).not.toHaveProperty("teamFolderId");
  });

  it("accepts extension Bearer token via checkAuth", async () => {
    mockCheckAuth.mockResolvedValue({ ok: true, auth: { type: "token", userId: "ext-user-id", scopes: ["passwords:read"] } });
    mockPrismaTeamPasswordEntry.findMany.mockResolvedValue([
      {
        id: "pw-ext",
        entryType: ENTRY_TYPE.LOGIN,
        encryptedOverview: "enc-overview",
        overviewIv: "aabbccdd11223344",
        overviewAuthTag: "aabbccdd11223344aabbccdd11223344",
        aadVersion: 1,
        teamKeyVersion: 1,
        itemKeyVersion: 0,
        isArchived: false,
        favorites: [],
        tags: [],
        createdById: "ext-user-id",
        updatedById: "ext-user-id",
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        requireReprompt: false,
        expiresAt: null,
      },
    ]);

    const req = createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
      headers: { Authorization: "Bearer ext-token-value" },
    });
    const res = await GET(req, createParams({ teamId: TEAM_ID }));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json).toHaveLength(1);
    expect(json[0].id).toBe("pw-ext");
    expect(mockCheckAuth).toHaveBeenCalled();
  });

  it("returns 401 when extension token lacks required scope", async () => {
    mockCheckAuth.mockResolvedValue({ ok: false, response: new Response(JSON.stringify({ error: "UNAUTHORIZED" }), { status: 401 }) });
    const req = createRequest("GET", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
      headers: { Authorization: "Bearer ext-token-no-scope" },
    });
    const res = await GET(req, createParams({ teamId: TEAM_ID }));
    expect(res.status).toBe(401);
  });
});

describe("POST /api/teams/[teamId]/passwords (E2E)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockAuth.mockResolvedValue({ user: { id: "test-user-id" } });
    mockRequireTeamPermission.mockResolvedValue({ role: TEAM_ROLE.MEMBER });
    mockAuditLogCreate.mockResolvedValue({});
    mockTeamQueryRaw.mockImplementation(teamLockQuery([{ team_key_version: 1, tenant_id: "tenant-1" }]));
  });

  const validE2EBody = {
    id: "660e8400-e29b-41d4-a716-446655440001",
    encryptedBlob: { ciphertext: "enc-blob", iv: "a".repeat(24), authTag: "b".repeat(32) },
    encryptedOverview: { ciphertext: "enc-overview", iv: "c".repeat(24), authTag: "d".repeat(32) },
    aadVersion: 1,
    teamKeyVersion: 1,
    entryType: "LOGIN",
  };

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(401);
  });

  it("returns TeamAuthError status when POST permission denied", async () => {
    mockRequireTeamPermission.mockRejectedValue(new TeamAuthError("INSUFFICIENT_PERMISSION", 403));
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toBe("INSUFFICIENT_PERMISSION");
  });

  it("rethrows non-TeamAuthError from POST", async () => {
    mockRequireTeamPermission.mockRejectedValue(new Error("unexpected"));
    await expect(
      POST(
        createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
        createParams({ teamId: TEAM_ID }),
      ),
    ).rejects.toThrow("unexpected");
  });

  it("returns 400 on malformed JSON", async () => {
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(`http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
      method: "POST",
      body: "not-json",
      headers: { "Content-Type": "application/json" },
    });
    const res = await POST(req, createParams({ teamId: TEAM_ID }));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("INVALID_JSON");
  });

  it("returns 400 on invalid E2E body", async () => {
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { encryptedBlob: { ciphertext: "x", iv: "short", authTag: "y" } },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(400);
  });

  it("returns 409 when teamKeyVersion does not match team's current version (S-15)", async () => {
    mockTeamQueryRaw.mockImplementation(teamLockQuery([{ team_key_version: 2, tenant_id: "tenant-1" }]));

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, teamKeyVersion: 1 }, // stale version
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe("TEAM_KEY_VERSION_MISMATCH");
    expect(res.headers.get("Retry-After")).toBeNull();
  });

  it("returns 409 TEAM_BUSY with Retry-After when the team row lock wait times out", async () => {
    // lock_not_available, nested the way the pg driver adapter reports it.
    mockTeamQueryRaw.mockImplementation(teamLockQuery(() => {
      throw Object.assign(new Error("canceling statement due to lock timeout"), {
        meta: { driverAdapterError: { cause: { originalCode: "55P03" } } },
      });
    }));

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("TEAM_BUSY");
    expect(res.headers.get("Retry-After")).toBe("3");
    expect(mockPrismaTeamPasswordEntry.create).not.toHaveBeenCalled();
    expect(mockLogAudit).not.toHaveBeenCalled();
  });

  it("returns 409 when team not found (Q-9)", async () => {
    mockTeamQueryRaw.mockImplementation(teamLockQuery([]));

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error).toBe("TEAM_KEY_VERSION_MISMATCH");
  });

  it("creates E2E entry with pre-encrypted blobs (201)", async () => {
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [],
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
      createParams({ teamId: TEAM_ID }),
    );
    const json = await res.json();
    expect(res.status).toBe(201);
    expect(json.id).toBe("new-pw");
    expect(json.entryType).toBe("LOGIN");
    expect(mockPrismaTeamPasswordEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          encryptedBlob: "enc-blob",
          blobIv: "a".repeat(24),
          blobAuthTag: "b".repeat(32),
          encryptedOverview: "enc-overview",
          overviewIv: "c".repeat(24),
          overviewAuthTag: "d".repeat(32),
          aadVersion: 1,
          teamKeyVersion: 1,
          entryType: "LOGIN",
          teamId: TEAM_ID,
          createdById: "test-user-id",
          updatedById: "test-user-id",
        }),
      }),
    );
  });

  it("creates entry with tags connected", async () => {
    const TAG_UUID = "660e8400-e29b-41d4-a716-446655440010";
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [{ id: TAG_UUID, name: "Work", color: "#ff0000" }],
      createdAt: now,
    });
    // C5 guard: teamTag.count must match tagIds.length for same-team tags
    mockPrismaTeamTag.count.mockResolvedValueOnce(1);

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, tagIds: [TAG_UUID] },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(201);
    expect(mockPrismaTeamPasswordEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tags: { connect: [{ id: TAG_UUID }] },
        }),
      }),
    );
  });

  it("returns 404 when tagIds belong to another team in same tenant (C5 negative)", async () => {
    const FOREIGN_TAG_UUID = "660e8400-e29b-41d4-a716-446655440099";
    // Explicit mock: teamTag.count returns 0 (count < tagIds.length → NOT_FOUND).
    // vi.resetAllMocks() in beforeEach clears the hoisted default, so mockResolvedValueOnce(0) is load-bearing.
    mockPrismaTeamTag.count.mockResolvedValueOnce(0);

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, tagIds: [FOREIGN_TAG_UUID] },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(404);
    const json = await res.json();
    expect(json.error).toBe("NOT_FOUND");
    expect(mockPrismaTeamPasswordEntry.create).not.toHaveBeenCalled();
  });

  it("creates entry with teamFolderId when folder belongs to same team", async () => {
    const FOLDER_UUID = "660e8400-e29b-41d4-a716-446655440011";
    mockPrismaTeamFolder.findUnique.mockResolvedValue({ teamId: TEAM_ID });
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [],
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, teamFolderId: FOLDER_UUID },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(201);
    expect(mockPrismaTeamPasswordEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ teamFolderId: FOLDER_UUID }),
      }),
    );
  });

  it("returns 400 when teamFolderId belongs to a different team", async () => {
    const FOLDER_UUID = "660e8400-e29b-41d4-a716-446655440011";
    mockPrismaTeamFolder.findUnique.mockResolvedValue({ teamId: "other-team-999" });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, teamFolderId: FOLDER_UUID },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe(API_ERROR.FOLDER_NOT_FOUND);
  });

  it("returns 400 when teamFolderId does not exist", async () => {
    const FOLDER_UUID = "660e8400-e29b-41d4-a716-446655440011";
    mockPrismaTeamFolder.findUnique.mockResolvedValue(null);

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, teamFolderId: FOLDER_UUID },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe(API_ERROR.FOLDER_NOT_FOUND);
  });

  it("creates entry with requireReprompt and expiresAt", async () => {
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [],
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, requireReprompt: true, expiresAt: "2026-12-31T00:00:00+00:00" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(201);
    expect(mockPrismaTeamPasswordEntry.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          requireReprompt: true,
          expiresAt: new Date("2026-12-31T00:00:00+00:00"),
        }),
      }),
    );
  });

  it("returns 400 when expiresAt has invalid format in POST", async () => {
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: { ...validE2EBody, expiresAt: "not-a-date" },
      }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(400);
  });

  it("marks ENTRY_CREATE audit metadata when source is import", async () => {
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [],
      createdAt: now,
    });
    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: validE2EBody,
        headers: { "x-passwd-sso-source": "import" },
      }),
      createParams({ teamId: TEAM_ID }),
    );

    expect(res.status).toBe(201);
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ENTRY_CREATE",
        metadata: {
          source: "import",
          parentAction: "ENTRY_IMPORT",
        },
      }),
    );
  });

  it("includes filename in audit metadata when import header provides it", async () => {
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [],
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, {
        body: validE2EBody,
        headers: {
          "x-passwd-sso-source": "import",
          "x-passwd-sso-filename": "keepassxc-export.xml",
        },
      }),
      createParams({ teamId: TEAM_ID }),
    );

    expect(res.status).toBe(201);
    expect(mockLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "ENTRY_CREATE",
        metadata: {
          source: "import",
          filename: "keepassxc-export.xml",
          parentAction: "ENTRY_IMPORT",
        },
      }),
    );
  });

  it("creates entry without folder validation when teamFolderId is not provided", async () => {
    mockPrismaTeamPasswordEntry.create.mockResolvedValue({
      id: "new-pw",
      entryType: "LOGIN",
      tags: [],
      createdAt: now,
    });

    const res = await POST(
      createRequest("POST", `http://localhost:3000/api/teams/${TEAM_ID}/passwords`, { body: validE2EBody }),
      createParams({ teamId: TEAM_ID }),
    );
    expect(res.status).toBe(201);
    expect(mockPrismaTeamFolder.findUnique).not.toHaveBeenCalled();
  });
});
