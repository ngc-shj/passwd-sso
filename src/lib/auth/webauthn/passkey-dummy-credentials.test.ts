import { describe, it, expect, beforeEach, vi } from "vitest";
import { _resetSubkeyCacheForTests } from "@/lib/auth/session/session-cache";
import { _resetDummyKeyForTests, dummyCredentialIdsForEmail } from "./passkey-dummy-credentials";

describe("dummyCredentialIdsForEmail", () => {
  beforeEach(() => {
    vi.stubEnv("SESSION_TOKEN_HMAC_KEY", "5".repeat(64));
    _resetSubkeyCacheForTests();
    _resetDummyKeyForTests();
  });

  it("is stable for one address", () => {
    expect(dummyCredentialIdsForEmail("a@example.com")).toEqual(dummyCredentialIdsForEmail("a@example.com"));
  });

  it("depends on the server key, so the stand-ins cannot be computed offline", () => {
    const before = dummyCredentialIdsForEmail("a@example.com");
    vi.stubEnv("SESSION_TOKEN_HMAC_KEY", "6".repeat(64));
    _resetSubkeyCacheForTests();
    _resetDummyKeyForTests();
    expect(dummyCredentialIdsForEmail("a@example.com")).not.toEqual(before);
  });

  it("does not repeat an ID within one address's list", () => {
    for (let i = 0; i < 50; i++) {
      const ids = dummyCredentialIdsForEmail(`u${i}@example.com`);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});
