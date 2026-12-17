import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeSaPublicKey } from "@/__tests__/helpers/sa-public-key-fixtures";

const { mockFetch, mockWrap, mockUnwrap } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockWrap: vi.fn(),
  mockUnwrap: vi.fn(),
}));

vi.mock("@/lib/url-helpers", () => ({ fetchApi: (...a: unknown[]) => mockFetch(...a) }));
vi.mock("@/lib/crypto/crypto-sa-grant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crypto/crypto-sa-grant")>()),
  wrapItemKeyForServiceAccount: (...a: unknown[]) => mockWrap(...a),
}));
vi.mock("@/lib/team/team-attachment-crypto", () => ({
  unwrapItemKeyFromWrap: (...a: unknown[]) => mockUnwrap(...a),
}));

import { SaGrantClientError, submitSaGrant, SA_GRANT_CLIENT_FAILURE } from "./sa-grant-client";

const ITEM_KEY_ID = "11111111-1111-4111-8111-111111111111";
const ENTRY = {
  itemKeyVersion: 1,
  itemKeyId: ITEM_KEY_ID,
  encryptedItemKey: "ab",
  itemKeyIv: "cd",
  itemKeyAuthTag: "ef",
  teamKeyVersion: 1,
};

function entryResponse(over: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ ...ENTRY, ...over }), { status: 200 });
}

describe("submitSaGrant", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUnwrap.mockResolvedValue(new Uint8Array(32).fill(7));
    mockWrap.mockResolvedValue({
      ephemeralPublicKey: "{}",
      hkdfSalt: "aa",
      encryptedItemKey: "bb",
      itemKeyIv: "cc",
      itemKeyAuthTag: "dd",
      wrapVersion: 1,
    });
  });

  /** `pasted` defaults to the key's own fingerprint, as the host prints it. */
  async function input(pasted?: string, over: Record<string, unknown> = {}) {
    const key = await makeSaPublicKey();
    return {
      key,
      args: {
        teamId: "t1",
        entryId: "e1",
        serviceAccount: { id: "sa1", ecdhPublicKey: key.jwk },
        pastedFingerprint: pasted ?? key.fingerprint,
        resolveKey: vi.fn(),
        onStepUp: vi.fn(async () => {}),
        stepUpArg: undefined,
        ...over,
      },
    };
  }

  it("computes no wrap and sends nothing when the pasted fingerprint differs", async () => {
    const { args } = await input("0".repeat(64));
    await expect(submitSaGrant(args)).rejects.toMatchObject({
      failure: SA_GRANT_CLIENT_FAILURE.FINGERPRINT_MISMATCH,
    });
    expect(mockWrap).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("computes no wrap when nothing was pasted, even for a refresh onto the grant's own key", async () => {
    const { args } = await input("");
    await expect(submitSaGrant(args)).rejects.toMatchObject({
      failure: SA_GRANT_CLIENT_FAILURE.FINGERPRINT_MISMATCH,
    });
    expect(mockWrap).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("wraps and POSTs the computed fingerprint when the paste matches in any case", async () => {
    const { key, args } = await input("x");
    args.pastedFingerprint = ` ${key.fingerprint.toUpperCase()} `;
    mockFetch
      .mockResolvedValueOnce(entryResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "g" }), { status: 201 }));
    const result = await submitSaGrant(args);
    expect(result).toEqual({ kind: "done", created: true });
    expect(mockWrap).toHaveBeenCalledTimes(1);
    const post = mockFetch.mock.calls[1];
    expect(post[1].method).toBe("POST");
    expect(JSON.parse(post[1].body)).toMatchObject({
      serviceAccountId: "sa1",
      itemKeyId: ITEM_KEY_ID,
      recipientKeyFingerprint: key.fingerprint,
    });
  });

  it("zeroes the unwrapped ItemKey after wrapping", async () => {
    const { args } = await input();
    const itemKey = new Uint8Array(32).fill(7);
    mockUnwrap.mockResolvedValue(itemKey);
    mockFetch
      .mockResolvedValueOnce(entryResponse())
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await submitSaGrant(args);
    expect(Array.from(itemKey).every((b) => b === 0)).toBe(true);
  });

  it("refuses a legacy entry before unwrapping anything", async () => {
    const { args } = await input();
    mockFetch.mockResolvedValueOnce(entryResponse({ itemKeyVersion: 0 }));
    await expect(submitSaGrant(args)).rejects.toMatchObject({
      failure: SA_GRANT_CLIENT_FAILURE.LEGACY_ENTRY,
    });
    expect(mockUnwrap).not.toHaveBeenCalled();
    expect(mockWrap).not.toHaveBeenCalled();
  });

  it("refuses an entry whose ItemKey has no identity yet", async () => {
    const { args } = await input();
    mockFetch.mockResolvedValueOnce(entryResponse({ itemKeyId: null }));
    await expect(submitSaGrant(args)).rejects.toBeInstanceOf(SaGrantClientError);
    expect(mockWrap).not.toHaveBeenCalled();
  });

  it("reports step-up through onStepUp and does not treat it as a failure", async () => {
    const { args } = await input();
    mockFetch
      .mockResolvedValueOnce(entryResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "SESSION_STEP_UP_REQUIRED" }), { status: 403 }),
      );
    const result = await submitSaGrant(args);
    expect(result).toEqual({ kind: "stepUp" });
    expect(args.onStepUp).toHaveBeenCalledTimes(1);
  });

  it("returns the response of a refused POST", async () => {
    const { args } = await input();
    mockFetch
      .mockResolvedValueOnce(entryResponse())
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "SA_GRANT_STALE_INPUT" }), { status: 409 }),
      );
    const result = await submitSaGrant(args);
    expect(result.kind).toBe("failed");
    expect(args.onStepUp).not.toHaveBeenCalled();
  });
});
