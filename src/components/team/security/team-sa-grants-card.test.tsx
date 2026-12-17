// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const { mockFetch, mockSubmit } = vi.hoisted(() => ({ mockFetch: vi.fn(), mockSubmit: vi.fn() }));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/url-helpers", () => ({ fetchApi: (...a: unknown[]) => mockFetch(...a) }));
vi.mock("@/lib/team/team-vault-context", () => ({
  useTeamVault: () => ({ resolveTeamKey: vi.fn() }),
}));
vi.mock("@/lib/team/sa-grant-client", () => ({
  submitSaGrant: (...a: unknown[]) => mockSubmit(...a),
}));
vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: vi.fn(async () => ({ ok: true })),
}));
import "@/__tests__/helpers/passkey-reauth-mocks";

import { TeamSaGrantsCard } from "./team-sa-grants-card";

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

function row(id: string, over: Record<string, unknown>) {
  return {
    id,
    entryId: `entry-${id}`,
    serviceAccountId: "sa1",
    serviceAccountName: "soma-host",
    status: "invalidated",
    reason: "item_key_changed",
    recipientKeyFingerprint: FP_A,
    createdAt: "2026-12-01T00:00:00Z",
    refreshedAt: null,
    ...over,
  };
}

function account(id: string, fp: string) {
  return {
    id,
    name: id,
    isActive: true,
    ecdhPublicKey: "{}",
    ecdhPublicKeyFingerprint: fp,
    ecdhPublicKeyRegisteredAt: null,
  };
}

function respond(grants: unknown[], accounts: unknown[]) {
  mockFetch.mockImplementation(async (url: string) =>
    new Response(JSON.stringify(url.endsWith("/sa-grants") ? { grants } : { serviceAccounts: accounts }), {
      status: 200,
    }),
  );
}

describe("TeamSaGrantsCard bulk refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSubmit.mockResolvedValue({ kind: "done", created: false });
  });

  it("refreshes only re-keyed rows on the key they were wrapped to, with no fingerprint paste", async () => {
    respond(
      [
        row("ok", {}),
        row("skey", { reason: "sa_key_changed" }),
        row("moved", { serviceAccountId: "sa2" }),
        row("live", { status: "live", reason: null }),
      ],
      [account("sa1", FP_A), account("sa2", FP_B)],
    );
    render(<TeamSaGrantsCard teamId="t1" />);
    const button = await screen.findByRole("button", { name: /saGrantBulkRefresh/ });
    expect(button).toHaveTextContent('"count":1');
    fireEvent.click(button);
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(1));
    expect(mockSubmit.mock.calls[0][0]).toMatchObject({
      entryId: "entry-ok",
      pastedFingerprint: null,
      serviceAccount: { id: "sa1" },
    });
  });

  it("disables the bulk refresh when no row qualifies", async () => {
    respond([row("skey", { reason: "sa_key_changed" })], [account("sa1", FP_A)]);
    render(<TeamSaGrantsCard teamId="t1" />);
    const button = await screen.findByRole("button", { name: /saGrantBulkRefresh/ });
    expect(button).toBeDisabled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
