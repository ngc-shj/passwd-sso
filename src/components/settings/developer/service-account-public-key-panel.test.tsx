// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { makeSaPublicKey } from "@/__tests__/helpers/sa-public-key-fixtures";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
  useLocale: () => "en",
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/url-helpers", () => ({ fetchApi: (...a: unknown[]) => mockFetch(...a) }));
vi.mock("@/lib/format/format-datetime", () => ({ formatDateTime: (d: string) => d }));
vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: vi.fn(async () => ({ ok: true })),
}));
import "@/__tests__/helpers/passkey-reauth-mocks";

import { ServiceAccountPublicKeyPanel } from "./service-account-public-key-panel";
import { apiPath } from "@/lib/constants";

function mockServer(current: { fp: string | null }, putStatus = 200) {
  mockFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      return putStatus === 200
        ? new Response(JSON.stringify({ fingerprint: "x", registeredAt: "t" }), { status: 200 })
        : new Response(JSON.stringify({ error: "SESSION_STEP_UP_REQUIRED" }), { status: putStatus });
    }
    if (init?.method === "DELETE") return new Response(JSON.stringify({ success: true }), { status: 200 });
    return new Response(
      JSON.stringify({
        ecdhPublicKeyFingerprint: current.fp,
        ecdhPublicKeyRegisteredAt: current.fp ? "2026-12-01" : null,
      }),
      { status: 200 },
    );
  });
}

const writes = (method: string) => mockFetch.mock.calls.filter((c) => c[1]?.method === method);

describe("ServiceAccountPublicKeyPanel", () => {
  beforeEach(() => vi.clearAllMocks());

  it("shows the fingerprint of the pasted key before registering and sends the canonical key", async () => {
    mockServer({ fp: null });
    const { jwk, fingerprint } = await makeSaPublicKey();
    render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" />);
    await screen.findByText("saKeyNone");
    const withExtras = JSON.stringify({ ...JSON.parse(jwk), key_ops: [], ext: true });
    fireEvent.change(screen.getByLabelText("saKeyPasteLabel"), { target: { value: withExtras } });
    expect(await screen.findByTestId("sa-public-key-pasted-fingerprint")).toHaveTextContent(fingerprint);
    fireEvent.click(screen.getByRole("button", { name: "saKeyRegister" }));
    await waitFor(() => expect(writes("PUT")).toHaveLength(1));
    expect(JSON.parse(writes("PUT")[0][1].body)).toEqual({ publicKeyJwk: jwk });
  });

  it("refuses a pasted private key without sending anything", async () => {
    mockServer({ fp: null });
    const { jwk } = await makeSaPublicKey();
    render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" />);
    await screen.findByText("saKeyNone");
    fireEvent.change(screen.getByLabelText("saKeyPasteLabel"), {
      target: { value: JSON.stringify({ ...JSON.parse(jwk), d: "secret" }) },
    });
    expect(await screen.findByText("saKeyPrivateSupplied")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "saKeyRegister" })).toBeDisabled();
    expect(writes("PUT")).toHaveLength(0);
  });

  it("warns that a different key invalidates every grant", async () => {
    mockServer({ fp: "c".repeat(64) });
    const { jwk } = await makeSaPublicKey();
    render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" />);
    await screen.findByTestId("sa-public-key-fingerprint");
    fireEvent.change(screen.getByLabelText("saKeyPasteLabel"), { target: { value: jwk } });
    expect(await screen.findByText("saKeyReplaceWarning")).toBeInTheDocument();
  });

  it("shows the registered fingerprint only shortened, never the full value a paste accepts", async () => {
    mockServer({ fp: "c".repeat(64) });
    render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" />);
    expect(await screen.findByTestId("sa-public-key-fingerprint")).toHaveTextContent(`${"c".repeat(8)}…${"c".repeat(8)}`);
    expect(document.body.textContent).not.toContain("c".repeat(64));
  });

  it("clears only after the warning is confirmed", async () => {
    mockServer({ fp: "c".repeat(64) });
    render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" />);
    await screen.findByTestId("sa-public-key-fingerprint");
    fireEvent.click(screen.getByRole("button", { name: "saKeyClear" }));
    expect(await screen.findByText("saKeyClearWarning")).toBeInTheDocument();
    expect(writes("DELETE")).toHaveLength(0);
    fireEvent.click(screen.getAllByRole("button", { name: "saKeyClear" }).at(-1) as HTMLElement);
    await waitFor(() => expect(writes("DELETE")).toHaveLength(1));
  });

  it("opens the reauth flow when registration needs a fresh session", async () => {
    mockServer({ fp: null }, 403);
    const { jwk } = await makeSaPublicKey();
    render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" />);
    await screen.findByText("saKeyNone");
    fireEvent.change(screen.getByLabelText("saKeyPasteLabel"), { target: { value: jwk } });
    await screen.findByTestId("sa-public-key-pasted-fingerprint");
    fireEvent.click(screen.getByRole("button", { name: "saKeyRegister" }));
    expect(await screen.findByTestId("recent-session-dialog")).toBeInTheDocument();
  });

  describe("team scope", () => {
    const TEAM = { kind: "team", teamId: "team-1" } as const;

    it("reads the key from the team view and registers it on the team path", async () => {
      mockServer({ fp: null });
      const { jwk } = await makeSaPublicKey();
      render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" scope={TEAM} />);
      await screen.findByText("saKeyNone");
      expect(mockFetch).toHaveBeenCalledWith(apiPath.teamServiceAccountById("team-1", "sa1"));
      fireEvent.change(screen.getByLabelText("saKeyPasteLabel"), { target: { value: jwk } });
      await screen.findByTestId("sa-public-key-pasted-fingerprint");
      fireEvent.click(screen.getByRole("button", { name: "saKeyRegister" }));
      await waitFor(() => expect(writes("PUT")).toHaveLength(1));
      expect(writes("PUT")[0][0]).toBe(apiPath.teamServiceAccountPublicKey("team-1", "sa1"));
      expect(mockFetch.mock.calls.some((c) => String(c[0]).startsWith("/api/tenant/"))).toBe(false);
    });

    it("clears the key on the team path", async () => {
      mockServer({ fp: "c".repeat(64) });
      render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" scope={TEAM} />);
      await screen.findByTestId("sa-public-key-fingerprint");
      fireEvent.click(screen.getByRole("button", { name: "saKeyClear" }));
      fireEvent.click(screen.getAllByRole("button", { name: "saKeyClear" }).at(-1) as HTMLElement);
      await waitFor(() => expect(writes("DELETE")).toHaveLength(1));
      expect(writes("DELETE")[0][0]).toBe(apiPath.teamServiceAccountPublicKey("team-1", "sa1"));
    });

    it("opens the reauth flow when a team registration needs a fresh session", async () => {
      mockServer({ fp: null }, 403);
      const { jwk } = await makeSaPublicKey();
      render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" scope={TEAM} />);
      await screen.findByText("saKeyNone");
      fireEvent.change(screen.getByLabelText("saKeyPasteLabel"), { target: { value: jwk } });
      await screen.findByTestId("sa-public-key-pasted-fingerprint");
      fireEvent.click(screen.getByRole("button", { name: "saKeyRegister" }));
      expect(await screen.findByTestId("recent-session-dialog")).toBeInTheDocument();
    });

    it("shows the registered key without paste, register or clear when changes are not allowed", async () => {
      mockServer({ fp: "c".repeat(64) });
      render(<ServiceAccountPublicKeyPanel serviceAccountId="sa1" scope={TEAM} canChange={false} />);
      await screen.findByTestId("sa-public-key-fingerprint");
      expect(screen.queryByLabelText("saKeyPasteLabel")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "saKeyRegister" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "saKeyClear" })).not.toBeInTheDocument();
    });
  });
});
