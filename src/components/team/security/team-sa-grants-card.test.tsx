// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { makeSaPublicKey } from "@/__tests__/helpers/sa-public-key-fixtures";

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

type SaPublicKeyFixture = Awaited<ReturnType<typeof makeSaPublicKey>>;

let keyA: SaPublicKeyFixture;
let keyB: SaPublicKeyFixture;

function row(id: string, over: Record<string, unknown>) {
  return {
    id,
    entryId: `entry-${id}`,
    serviceAccountId: "sa1",
    serviceAccountName: "soma-host",
    status: "invalidated",
    reason: "item_key_changed",
    recipientKeyFingerprint: keyA.fingerprint,
    createdAt: "2026-12-01T00:00:00Z",
    refreshedAt: null,
    ...over,
  };
}

function account(id: string, key: SaPublicKeyFixture) {
  return {
    id,
    name: id,
    isActive: true,
    ecdhPublicKey: key.jwk,
    ecdhPublicKeyFingerprint: key.fingerprint,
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
  beforeEach(async () => {
    vi.clearAllMocks();
    mockSubmit.mockResolvedValue({ kind: "done", created: false });
    keyA = await makeSaPublicKey();
    keyB = await makeSaPublicKey();
  });

  it("offers only re-keyed rows on the key they were wrapped to, one group per SA", async () => {
    respond(
      [
        row("ok", {}),
        row("ok2", {}),
        row("skey", { reason: "sa_key_changed" }),
        row("moved", { serviceAccountId: "sa2" }),
        row("live", { status: "live", reason: null }),
      ],
      [account("sa1", keyA), account("sa2", keyB)],
    );
    render(<TeamSaGrantsCard teamId="t1" />);
    const button = await screen.findByRole("button", { name: /saGrantBulkRefresh/ });
    expect(button).toHaveTextContent('"count":2');
    expect(screen.getAllByTestId("team-sa-grant-bulk-group")).toHaveLength(1);
  });

  it("refreshes nothing until the host fingerprint is pasted, and never renders it", async () => {
    respond([row("ok", {})], [account("sa1", keyA)]);
    render(<TeamSaGrantsCard teamId="t1" />);
    const button = await screen.findByRole("button", { name: /saGrantBulkRefresh/ });
    expect(button).toBeDisabled();
    const paste = screen.getByLabelText(/saGrantPasteLabel/);

    // Enabling on the right paste proves the fingerprint has been computed, so
    // the checks below cannot pass merely because it is not there yet.
    fireEvent.change(paste, { target: { value: keyA.fingerprint } });
    await waitFor(() => expect(button).toBeEnabled());
    expect(document.body.textContent).not.toContain(keyA.fingerprint);

    fireEvent.change(paste, { target: { value: keyB.fingerprint } });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it("refreshes every grant of the SA with the pasted fingerprint once it matches", async () => {
    respond([row("ok", {}), row("ok2", {})], [account("sa1", keyA)]);
    render(<TeamSaGrantsCard teamId="t1" />);
    const button = await screen.findByRole("button", { name: /saGrantBulkRefresh/ });
    const pasted = ` ${keyA.fingerprint.toUpperCase()} `;
    fireEvent.change(screen.getByLabelText(/saGrantPasteLabel/), { target: { value: pasted } });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(2));
    expect(mockSubmit.mock.calls.map((c) => c[0].entryId)).toEqual(["entry-ok", "entry-ok2"]);
    for (const [arg] of mockSubmit.mock.calls) {
      expect(arg).toMatchObject({ pastedFingerprint: pasted, serviceAccount: { id: "sa1" } });
    }
  });

  it("names an unparseable registered key instead of blaming the paste", async () => {
    respond([row("ok", {})], [{ ...account("sa1", keyA), ecdhPublicKey: "not a key" }]);
    render(<TeamSaGrantsCard teamId="t1" />);
    expect(await screen.findByText("saGrantInvalidKey")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/saGrantPasteLabel/), { target: { value: keyA.fingerprint } });
    expect(screen.queryByText("saGrantPasteMismatch")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /saGrantBulkRefresh/ })).toBeDisabled();
  });

  it("offers no bulk refresh when no row qualifies", async () => {
    respond([row("skey", { reason: "sa_key_changed" })], [account("sa1", keyA)]);
    render(<TeamSaGrantsCard teamId="t1" />);
    expect(await screen.findAllByTestId("team-sa-grant-row")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /saGrantBulkRefresh/ })).not.toBeInTheDocument();
    expect(mockSubmit).not.toHaveBeenCalled();
  });
});
