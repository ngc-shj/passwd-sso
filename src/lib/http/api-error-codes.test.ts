import { describe, it, expect } from "vitest";
import {
  API_ERROR,
  API_ERROR_STATUS,
  apiErrorToI18nKey,
  eaErrorToI18nKey,
} from "./api-error-codes";

// ── Mapping completeness ────────────────────────────────────────

describe("apiErrorToI18nKey", () => {
  const allCodes = Object.values(API_ERROR);

  it("maps every API_ERROR code to a non-empty i18n key", () => {
    for (const code of allCodes) {
      const key = apiErrorToI18nKey(code);
      expect(key).toBeTruthy();
      expect(key.length).toBeGreaterThan(0);
    }
  });

  it("never returns unknownError for a known code", () => {
    for (const code of allCodes) {
      const key = apiErrorToI18nKey(code);
      // EA-only codes are allowed to map to unknownError in non-EA context.
      // EMERGENCY_RECOVERY_KEY_MISSING (renamed from KEY_ESCROW_NOT_COMPLETED
      // in C11) now has its own ApiErrors-namespace translation, so it is no
      // longer in this allow-list.
      if (
        [
          "GRANT_NOT_PENDING",
          "CANNOT_GRANT_SELF",
          "DUPLICATE_GRANT",
          "INVALID_STATUS",
          "NOT_AUTHORIZED_FOR_GRANT",
          "NOT_ACTIVATED",
          "INCOMPATIBLE_KEY_ALGORITHM",
        ].includes(code)
      ) {
        continue;
      }
      expect(key).not.toBe("unknownError");
    }
  });

  it("returns unknownError for unknown codes", () => {
    expect(apiErrorToI18nKey("TOTALLY_UNKNOWN")).toBe("unknownError");
    expect(apiErrorToI18nKey(null)).toBe("unknownError");
    expect(apiErrorToI18nKey(undefined)).toBe("unknownError");
    expect(apiErrorToI18nKey(42)).toBe("unknownError");
  });

  it("applies overrides before default mapping", () => {
    expect(
      apiErrorToI18nKey("NOT_FOUND", { NOT_FOUND: "shareNotFound" }),
    ).toBe("shareNotFound");
  });

  it("falls back to default mapping when override does not match", () => {
    expect(
      apiErrorToI18nKey("UNAUTHORIZED", { NOT_FOUND: "shareNotFound" }),
    ).toBe("unauthorized");
  });

  it("returns unknownError for unknown code even with overrides", () => {
    expect(
      apiErrorToI18nKey("NOPE", { NOT_FOUND: "shareNotFound" }),
    ).toBe("unknownError");
  });

  it("maps TEAM_BUSY to teamBusy", () => {
    expect(apiErrorToI18nKey(API_ERROR.TEAM_BUSY)).toBe("teamBusy");
  });

  describe("inherited Object members are not codes", () => {
    for (const inherited of ["constructor", "toString", "__proto__"]) {
      it(`returns unknownError (a string) for "${inherited}" without overrides`, () => {
        const key = apiErrorToI18nKey(inherited);
        expect(typeof key).toBe("string");
        expect(key).toBe("unknownError");
      });

      it(`returns unknownError (a string) for "${inherited}" with an overrides object`, () => {
        const key = apiErrorToI18nKey(inherited, { NOT_FOUND: "shareNotFound" });
        expect(typeof key).toBe("string");
        expect(key).toBe("unknownError");
      });
    }

    it("still maps a real code to its key (positive control)", () => {
      expect(apiErrorToI18nKey(API_ERROR.FORBIDDEN)).toBe("forbidden");
    });

    it("still applies an override for a real code (positive control)", () => {
      expect(
        apiErrorToI18nKey(API_ERROR.NOT_FOUND, { NOT_FOUND: "shareNotFound" }),
      ).toBe("shareNotFound");
    });
  });
});

describe("eaErrorToI18nKey", () => {
  const eaCodes = [
    "UNAUTHORIZED",
    "RATE_LIMIT_EXCEEDED",
    "INVALID_JSON",
    "VALIDATION_ERROR",
    "NOT_FOUND",
    "GRANT_NOT_PENDING",
    "INVITATION_EXPIRED",
    "INVITATION_ALREADY_USED",
    "INVITATION_WRONG_EMAIL",
    "CANNOT_GRANT_SELF",
    "DUPLICATE_GRANT",
    "INVALID_STATUS",
    "NOT_AUTHORIZED_FOR_GRANT",
    "NOT_ACTIVATED",
    "EMERGENCY_RECOVERY_KEY_MISSING",
    "INCOMPATIBLE_KEY_ALGORITHM",
  ] as const;

  it("maps every EA-relevant code to a non-empty i18n key", () => {
    for (const code of eaCodes) {
      const key = eaErrorToI18nKey(code);
      expect(key).toBeTruthy();
      expect(key.length).toBeGreaterThan(0);
    }
  });

  it("returns actionFailed for unknown codes", () => {
    expect(eaErrorToI18nKey("TOTALLY_UNKNOWN")).toBe("actionFailed");
    expect(eaErrorToI18nKey(null)).toBe("actionFailed");
    expect(eaErrorToI18nKey(undefined)).toBe("actionFailed");
  });

  it("returns actionFailed for inherited Object member names", () => {
    expect(eaErrorToI18nKey("constructor")).toBe("actionFailed");
    expect(eaErrorToI18nKey("toString")).toBe("actionFailed");
    expect(eaErrorToI18nKey("__proto__")).toBe("actionFailed");
  });
});

// ── Structural invariants ───────────────────────────────────────

describe("API_ERROR structural invariants", () => {
  it("every value equals its key (UPPER_SNAKE_CASE identity)", () => {
    for (const [key, value] of Object.entries(API_ERROR)) {
      expect(value).toBe(key);
    }
  });

  it("has no duplicate values", () => {
    const values = Object.values(API_ERROR);
    expect(new Set(values).size).toBe(values.length);
  });

  it("code count matches expected (update this when adding new codes)", () => {
    // If this fails, you added a new code to API_ERROR.
    // Update this count AND add the code to API_ERROR_I18N + i18n messages.
    // 172 = 170 + PASSKEY_REAUTH_UNAVAILABLE + PASSKEY_REAUTH_CREDENTIAL_MISMATCH
    // (bind-stepup-to-session-credential C3/C4).
    // 173 = 172 + VAULT_RESET_DATA_OUTSIDE_TENANT (audit-tenant-adjudicator round 4 S1).
    // 174 = 173 + AUTH_HASH_MISMATCH (long-lived-client-login C2).
    // 175 = 174 + CANNOT_DELETE_LAST_PASSKEY (session-api-passkey-gate FN-2).
    // 177 = 175 + SCIM_APPROVAL_PENDING + SCIM_APPROVAL_ROLE_CHANGED
    // (scim-team-admission-approval C3/C6).
    // 178 = 177 + SCIM_APPROVAL_TARGET_INACTIVE (scim-team-admission-approval
    // review round 2, S-R2-2/F-N1/F-N2/T-N2: split out of the generic CONFLICT
    // approve used for a target who left the tenant).
    // 201 = 178 + 23 team entry re-key codes (team-key-rotation-rekey C1-C4).
    // 202 = 201 + HISTORY_ROW_CHANGED (team-key-rotation-rekey review round 1 F1).
    // 203 = 202 + HISTORY_ROW_LEGACY (team-key-rotation-rekey review round 3 S-R3-2).
    // 204 = 203 + REKEY_HISTORY_LEGACY (team-key-rotation-rekey review round 4 N-R4-1).
    // 205 = 204 + TEAM_BUSY (team-lock-busy-error C1).
    // 206 = 205 + TEAM_KEY_RECIPIENT_CHANGED (team-key-recipient-binding C4).
    // 207 = 206 + VAULT_WRAP_CONFLICT (close-coverage-and-clipboard-gaps
    // review round 2, S-R2-2: compare-and-swap loss on a vault rewrap).
    // 208 = 207 + SESSION_CHANGED (proxy expected-user gate).
    // 210 = 208 + SA_GRANT_STALE_INPUT + SA_GRANT_NOT_LIVE (service-account-entry-grants C9).
    // 215 = 210 + SA_TEAM_MANAGEMENT_DISABLED + SA_TEAM_KEY_REQUIRED +
    // SA_TENANT_FOOTPRINT + SA_TENANT_DEACTIVATED + SA_STATE_CHANGED
    // (team-admin-service-accounts C3/C5/C6).
    // 214 = 215 - INVALID_SESSION (malformed route ids answer 404 from withRequestLog).
    expect(Object.keys(API_ERROR).length).toBe(214);
  });
});

// ── API_ERROR_STATUS invariants ─────────────────────────────────

describe("API_ERROR_STATUS", () => {
  it("maps VAULT_WRAP_CONFLICT to 409", () => {
    expect(API_ERROR_STATUS.VAULT_WRAP_CONFLICT).toBe(409);
  });

  it("maps TEAM_BUSY to 409", () => {
    expect(API_ERROR_STATUS.TEAM_BUSY).toBe(409);
  });

  it("covers every API_ERROR code (satisfies completeness)", () => {
    for (const code of Object.values(API_ERROR)) {
      expect(API_ERROR_STATUS).toHaveProperty(code);
      expect(typeof API_ERROR_STATUS[code]).toBe("number");
    }
  });

  it("only assigns valid HTTP status codes (4xx/5xx)", () => {
    for (const status of Object.values(API_ERROR_STATUS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });
});
