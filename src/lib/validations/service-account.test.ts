import { describe, expect, it, vi } from "vitest";
import {
  serviceAccountCreateSchema,
  serviceAccountUpdateSchema,
  saTokenCreateSchema,
  saTeamTokenCreateSchema,
  teamServiceAccountCreateSchema,
  teamServiceAccountUpdateSchema,
} from "@/lib/validations/service-account";
import { MS_PER_DAY } from "@/lib/constants/time";
import {
  SA_TOKEN_SCOPES,
  SA_TOKEN_ISSUABLE_SCOPES,
  MAX_SA_TOKEN_EXPIRY_DAYS,
} from "@/lib/constants/auth/service-account";
import { NAME_MAX_LENGTH } from "@/lib/validations/common";

const VALID_UUID = "00000000-0000-4000-a000-000000000001";
const DESCRIPTION_MAX = 1000;

const futureDate = (offsetDays: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString();
};

// ─── serviceAccountCreateSchema ─────────────────────────────

describe("serviceAccountCreateSchema", () => {
  const valid = { name: "ci-bot" };

  it("accepts valid minimal input", () => {
    expect(serviceAccountCreateSchema.safeParse(valid).success).toBe(true);
  });

  it("accepts optional description and teamId", () => {
    const result = serviceAccountCreateSchema.safeParse({
      ...valid,
      description: "Continuous integration bot",
      teamId: VALID_UUID,
    });
    expect(result.success).toBe(true);
  });

  it("rejects when name is missing", () => {
    const result = serviceAccountCreateSchema.safeParse({});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path[0] === "name")).toBe(true);
    }
  });

  it("rejects empty name", () => {
    const result = serviceAccountCreateSchema.safeParse({ name: "" });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === "name");
      expect(issue?.code).toBe("too_small");
    }
  });

  it(`rejects name at max+1 length (${NAME_MAX_LENGTH + 1})`, () => {
    const result = serviceAccountCreateSchema.safeParse({
      name: "n".repeat(NAME_MAX_LENGTH + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === "name");
      expect(issue?.code).toBe("too_big");
    }
  });

  it(`rejects description at max+1 length (${DESCRIPTION_MAX + 1})`, () => {
    const result = serviceAccountCreateSchema.safeParse({
      ...valid,
      description: "d".repeat(DESCRIPTION_MAX + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === "description");
      expect(issue?.code).toBe("too_big");
    }
  });

  it("rejects non-UUID teamId", () => {
    const result = serviceAccountCreateSchema.safeParse({
      ...valid,
      teamId: "not-a-uuid",
    });
    expect(result.success).toBe(false);
  });

  it("rejects when name is a number (type mismatch)", () => {
    const result = serviceAccountCreateSchema.safeParse({ name: 42 });
    expect(result.success).toBe(false);
  });
});

// ─── serviceAccountUpdateSchema ─────────────────────────────

describe("serviceAccountUpdateSchema", () => {
  it("rejects an empty object (an update names at least one field)", () => {
    expect(serviceAccountUpdateSchema.safeParse({}).success).toBe(false);
  });

  it("rejects an object whose only fields are undefined", () => {
    expect(serviceAccountUpdateSchema.safeParse({ name: undefined, isActive: undefined }).success).toBe(false);
  });

  it("accepts a single-field rename", () => {
    expect(serviceAccountUpdateSchema.safeParse({ name: "renamed" }).success).toBe(true);
  });

  it("accepts partial update with isActive=false", () => {
    expect(
      serviceAccountUpdateSchema.safeParse({ isActive: false }).success,
    ).toBe(true);
  });

  it("accepts description=null", () => {
    expect(
      serviceAccountUpdateSchema.safeParse({ description: null }).success,
    ).toBe(true);
  });

  it("rejects empty string name (when present)", () => {
    const result = serviceAccountUpdateSchema.safeParse({ name: "" });
    expect(result.success).toBe(false);
  });

  it(`rejects name at max+1 length (${NAME_MAX_LENGTH + 1})`, () => {
    const result = serviceAccountUpdateSchema.safeParse({
      name: "n".repeat(NAME_MAX_LENGTH + 1),
    });
    expect(result.success).toBe(false);
  });

  it(`rejects description at max+1 length (${DESCRIPTION_MAX + 1})`, () => {
    const result = serviceAccountUpdateSchema.safeParse({
      description: "d".repeat(DESCRIPTION_MAX + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === "description");
      expect(issue?.code).toBe("too_big");
    }
  });

  it("rejects non-boolean isActive (type mismatch)", () => {
    const result = serviceAccountUpdateSchema.safeParse({ isActive: "yes" });
    expect(result.success).toBe(false);
  });
});

// ─── saTokenCreateSchema ────────────────────────────────────

describe("saTokenCreateSchema", () => {
  const valid = (): {
    name: string;
    scope: readonly string[];
    expiresAt: string;
  } => ({
    name: "ci-token",
    scope: [SA_TOKEN_ISSUABLE_SCOPES[0]],
    expiresAt: futureDate(30),
  });

  it.each(SA_TOKEN_SCOPES.filter((x) => !(SA_TOKEN_ISSUABLE_SCOPES as readonly string[]).includes(x)))(
    "rejects %s, which authorises nothing for a service account",
    (scope) => {
      expect(saTokenCreateSchema.safeParse({ ...valid(), scope: [scope] }).success).toBe(false);
    },
  );

  it("accepts valid input", () => {
    expect(saTokenCreateSchema.safeParse(valid()).success).toBe(true);
  });

  it("accepts every supported scope in one token", () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      scope: [...SA_TOKEN_ISSUABLE_SCOPES],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scope).toHaveLength(SA_TOKEN_ISSUABLE_SCOPES.length);
    }
  });

  it("dedups a duplicate scope, storing each value once", () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      scope: [...SA_TOKEN_ISSUABLE_SCOPES, SA_TOKEN_ISSUABLE_SCOPES[0]],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.scope).toHaveLength(SA_TOKEN_ISSUABLE_SCOPES.length);
      expect(new Set(result.data.scope).size).toBe(SA_TOKEN_ISSUABLE_SCOPES.length);
    }
  });

  it("coerces ISO datetime into Date", () => {
    const result = saTokenCreateSchema.safeParse(valid());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.expiresAt).toBeInstanceOf(Date);
    }
  });

  it("rejects when name is missing", () => {
    const { name: _, ...rest } = valid();
    expect(saTokenCreateSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects when scope is missing", () => {
    const { scope: _, ...rest } = valid();
    expect(saTokenCreateSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects when expiresAt is missing", () => {
    const { expiresAt: _, ...rest } = valid();
    expect(saTokenCreateSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects empty name", () => {
    const result = saTokenCreateSchema.safeParse({ ...valid(), name: "" });
    expect(result.success).toBe(false);
  });

  it(`rejects name at max+1 length (${NAME_MAX_LENGTH + 1})`, () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      name: "n".repeat(NAME_MAX_LENGTH + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === "name");
      expect(issue?.code).toBe("too_big");
    }
  });

  it("rejects empty scope array", () => {
    const result = saTokenCreateSchema.safeParse({ ...valid(), scope: [] });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path[0] === "scope");
      expect(issue?.code).toBe("too_small");
    }
  });

  it("rejects unknown scope", () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      scope: ["bogus:scope"],
    });
    expect(result.success).toBe(false);
  });

  it("rejects expiresAt in the past", () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      expiresAt: past,
    });
    expect(result.success).toBe(false);
  });

  it("bounds expiry by elapsed days whatever the server timezone (DST in the window)", () => {
    vi.stubEnv("TZ", "America/New_York");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-02T00:00:01Z"));
    try {
      const base = { name: "t", scope: [SA_TOKEN_ISSUABLE_SCOPES[0]] };
      // The card's max day (UTC 2027-11-01) ends inside 365 × 24 h; the next one does not.
      expect(saTokenCreateSchema.safeParse({ ...base, expiresAt: "2027-11-01T23:59:59Z" }).success).toBe(true);
      expect(saTokenCreateSchema.safeParse({ ...base, expiresAt: "2027-11-02T23:59:59Z" }).success).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it(`rejects expiresAt beyond max+1 days (${MAX_SA_TOKEN_EXPIRY_DAYS + 1})`, () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      expiresAt: futureDate(MAX_SA_TOKEN_EXPIRY_DAYS + 1),
    });
    expect(result.success).toBe(false);
  });

  it("rejects non-coercible expiresAt", () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      expiresAt: "definitely-not-a-date",
    });
    expect(result.success).toBe(false);
  });

  it("rejects when scope is a string instead of an array", () => {
    const result = saTokenCreateSchema.safeParse({
      ...valid(),
      scope: SA_TOKEN_ISSUABLE_SCOPES[0],
    });
    expect(result.success).toBe(false);
  });
});

describe("team surface schemas (team-admin-service-accounts I2/I3, FR4)", () => {
  const expiresAt = new Date(Date.now() + MS_PER_DAY).toISOString();

  it("teamServiceAccountCreateSchema refuses a supplied teamId and unknown fields", () => {
    expect(teamServiceAccountCreateSchema.safeParse({ name: "ops" }).success).toBe(true);
    expect(
      teamServiceAccountCreateSchema.safeParse({ name: "ops", teamId: "11111111-1111-4111-8111-111111111111" }).success,
    ).toBe(false);
    expect(teamServiceAccountCreateSchema.safeParse({ name: "ops", extra: 1 }).success).toBe(false);
  });

  it("teamServiceAccountUpdateSchema refuses teamId and unknown fields", () => {
    expect(teamServiceAccountUpdateSchema.safeParse({ isActive: false }).success).toBe(true);
    expect(teamServiceAccountUpdateSchema.safeParse({ teamId: "11111111-1111-4111-8111-111111111111" }).success).toBe(false);
  });

  it("teamServiceAccountUpdateSchema rejects an empty object and accepts one field", () => {
    expect(teamServiceAccountUpdateSchema.safeParse({}).success).toBe(false);
    expect(teamServiceAccountUpdateSchema.safeParse({ description: null }).success).toBe(true);
  });

  it("saTeamTokenCreateSchema allows only vault:status and grants:read", () => {
    expect(saTeamTokenCreateSchema.safeParse({ name: "t", scope: ["grants:read", "vault:status"], expiresAt }).success).toBe(true);
    expect(saTeamTokenCreateSchema.safeParse({ name: "t", scope: ["access-request:create"], expiresAt }).success).toBe(false);
    expect(saTeamTokenCreateSchema.safeParse({ name: "t", scope: ["passwords:read"], expiresAt }).success).toBe(false);
  });

  it("saTeamTokenCreateSchema refuses unknown fields", () => {
    expect(saTeamTokenCreateSchema.safeParse({ name: "t", scope: ["grants:read"], expiresAt, issuedVia: "TENANT" }).success).toBe(false);
  });
});
