// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { makeSaPublicKey } from "@/__tests__/helpers/sa-public-key-fixtures";

const { mockFetch, mockWrap, mockUnwrap, mockResolveTeamKey } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockWrap: vi.fn(),
  mockUnwrap: vi.fn(),
  mockResolveTeamKey: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
}));
vi.mock("@/i18n/navigation", () => ({ Link: "a" }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/url-helpers", () => ({ fetchApi: (...a: unknown[]) => mockFetch(...a) }));
vi.mock("@/lib/team/team-vault-context", () => ({
  useTeamVault: () => ({ resolveTeamKey: mockResolveTeamKey }),
}));
vi.mock("@/lib/crypto/crypto-sa-grant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crypto/crypto-sa-grant")>()),
  wrapItemKeyForServiceAccount: (...a: unknown[]) => mockWrap(...a),
}));
vi.mock("@/lib/team/team-attachment-crypto", () => ({
  unwrapItemKeyFromWrap: (...a: unknown[]) => mockUnwrap(...a),
}));
vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: vi.fn(async () => ({ ok: true })),
}));
import "@/__tests__/helpers/passkey-reauth-mocks";

import { SaGrantDialog } from "./sa-grant-dialog";
import type { SaGrantRow, TeamServiceAccount } from "@/lib/team/sa-grant-ui";

const ITEM_KEY_ID = "11111111-1111-4111-8111-111111111111";

function entryResponse(over: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      itemKeyVersion: 1,
      itemKeyId: ITEM_KEY_ID,
      encryptedItemKey: "ab",
      itemKeyIv: "cd",
      itemKeyAuthTag: "ef",
      teamKeyVersion: 1,
      ...over,
    }),
    { status: 200 },
  );
}

async function setup(opts: { entry?: Record<string, unknown>; grantFingerprint?: string | null } = {}) {
  const key = await makeSaPublicKey();
  const sa: TeamServiceAccount = {
    id: "sa1",
    name: "soma-host",
    isActive: true,
    ecdhPublicKey: key.jwk,
    ecdhPublicKeyFingerprint: key.fingerprint,
    ecdhPublicKeyRegisteredAt: "2026-12-01T00:00:00Z",
  };
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return new Response(JSON.stringify({ id: "g1" }), { status: 201 });
    return entryResponse(opts.entry);
  });
  const refreshGrant: SaGrantRow | null =
    opts.grantFingerprint === undefined || opts.grantFingerprint === null
      ? null
      : {
          id: "g1",
          serviceAccountId: "sa1",
          serviceAccountName: "soma-host",
          status: "invalidated",
          reason: "item_key_changed",
          recipientKeyFingerprint: opts.grantFingerprint,
          createdAt: "2026-12-01T00:00:00Z",
          refreshedAt: null,
        };
  const onDone = vi.fn();
  render(
    <SaGrantDialog
      open
      onOpenChange={vi.fn()}
      teamId="t1"
      entryId="e1"
      serviceAccounts={[sa]}
      refreshGrant={refreshGrant}
      onDone={onDone}
    />,
  );
  return { key, sa, onDone };
}

const posts = () => mockFetch.mock.calls.filter((c) => c[1]?.method === "POST");
const confirmButton = (name: string) => screen.getByRole("button", { name });

describe("SaGrantDialog (grant)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUnwrap.mockResolvedValue(new Uint8Array(32).fill(5));
    mockWrap.mockResolvedValue({
      ephemeralPublicKey: "{}",
      hkdfSalt: "aa",
      encryptedItemKey: "bb",
      itemKeyIv: "cc",
      itemKeyAuthTag: "dd",
      wrapVersion: 1,
    });
  });

  async function pick() {
    fireEvent.click(await screen.findByRole("radio", { name: "soma-host" }));
    return screen.findByLabelText("saGrantPasteLabel");
  }

  it("does not render the expected fingerprint before the paste matches", async () => {
    const { key } = await setup();
    const input = await pick();
    await new Promise((r) => setTimeout(r, 30));
    expect(document.body.textContent).not.toContain(key.fingerprint);
    fireEvent.change(input, { target: { value: key.fingerprint.slice(0, 20) } });
    expect(document.body.textContent).not.toContain(key.fingerprint);
  });

  it("keeps confirm disabled and computes no wrap for a wrong or partial fingerprint", async () => {
    const { key } = await setup();
    const input = await pick();
    const wrong = key.fingerprint.replace(/^./, key.fingerprint[0] === "0" ? "1" : "0");
    for (const value of ["", "0".repeat(64), wrong, key.fingerprint.slice(0, 63), key.fingerprint.slice(-16)]) {
      fireEvent.change(input, { target: { value } });
      expect(confirmButton("saGrantConfirm")).toBeDisabled();
    }
    fireEvent.click(confirmButton("saGrantConfirm"));
    expect(mockWrap).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });

  it("proceeds on the full fingerprint in any case with surrounding whitespace", async () => {
    const { key, onDone } = await setup();
    const input = await pick();
    fireEvent.change(input, { target: { value: `  ${key.fingerprint.toUpperCase()}\n` } });
    await waitFor(() => expect(confirmButton("saGrantConfirm")).toBeEnabled());
    fireEvent.click(confirmButton("saGrantConfirm"));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(mockWrap).toHaveBeenCalledTimes(1);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0][1].body)).toMatchObject({
      serviceAccountId: "sa1",
      recipientKeyFingerprint: key.fingerprint,
    });
  });

  it("explains a legacy entry and offers no service account to grant", async () => {
    await setup({ entry: { itemKeyVersion: 0, itemKeyId: null } });
    expect(await screen.findByTestId("sa-grant-legacy")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(confirmButton("saGrantConfirm")).toBeDisabled();
  });
});

describe("SaGrantDialog (service-account list)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockImplementation(async () => entryResponse());
  });

  async function account(over: Partial<TeamServiceAccount>): Promise<TeamServiceAccount> {
    const key = await makeSaPublicKey();
    return {
      id: "sa1",
      name: "soma-host",
      isActive: true,
      ecdhPublicKey: key.jwk,
      ecdhPublicKeyFingerprint: key.fingerprint,
      ecdhPublicKeyRegisteredAt: "2026-12-01T00:00:00Z",
      ...over,
    };
  }

  function renderList(
    serviceAccounts: TeamServiceAccount[],
    opts: { granted?: string[]; href?: string | null } = {},
  ) {
    render(
      <SaGrantDialog
        open
        onOpenChange={vi.fn()}
        teamId="t1"
        entryId="e1"
        serviceAccounts={serviceAccounts}
        grantedServiceAccountIds={new Set(opts.granted ?? [])}
        serviceAccountsHref={opts.href === undefined ? "/admin/teams/t1/service-accounts" : opts.href}
        onDone={vi.fn()}
      />,
    );
  }

  it("lists each ineligible account disabled, described by its own reason", async () => {
    renderList(
      [
        await account({ id: "sa-granted", name: "granted-host" }),
        await account({ id: "sa-nokey", name: "keyless-host", ecdhPublicKey: null, ecdhPublicKeyFingerprint: null }),
        await account({ id: "sa-off", name: "retired-host", isActive: false }),
        await account({ id: "sa-ok", name: "ready-host" }),
      ],
      { granted: ["sa-granted"] },
    );
    const cases = [
      ["granted-host", "saGrantIneligibleAlreadyGranted"],
      ["keyless-host", "saGrantIneligibleNoPublicKey"],
      ["retired-host", "saGrantIneligibleInactive"],
    ] as const;
    for (const [name, reason] of cases) {
      const radio = await screen.findByRole("radio", { name });
      expect(radio).toBeDisabled();
      expect(radio).toHaveAccessibleDescription(reason);
    }
    const ready = screen.getByRole("radio", { name: "ready-host" });
    expect(ready).toBeEnabled();
    expect(ready).not.toHaveAccessibleDescription();
  });

  it("selects an eligible account and asks for its fingerprint, leaving an ineligible one unselectable", async () => {
    renderList(
      [await account({ id: "sa-off", name: "retired-host", isActive: false }), await account({ id: "sa-ok", name: "ready-host" })],
    );
    // jsdom toggles a disabled radio on click; what matters is that nothing is selected for the grant.
    fireEvent.click(await screen.findByRole("radio", { name: "retired-host" }));
    expect(screen.queryByLabelText("saGrantPasteLabel")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "ready-host" }));
    expect(screen.getByRole("radio", { name: "ready-host" })).toBeChecked();
    expect(await screen.findByLabelText("saGrantPasteLabel")).toBeInTheDocument();
  });

  it("says the team has no service account and links to its Service accounts page", async () => {
    renderList([]);
    const empty = await screen.findByTestId("sa-grant-no-accounts");
    expect(empty).toHaveTextContent("saGrantNoServiceAccounts");
    expect(empty).toHaveTextContent("saGrantServiceAccountsTenantManaged");
    expect(screen.getByRole("link", { name: "saGrantOpenServiceAccounts" })).toHaveAttribute(
      "href",
      "/admin/teams/t1/service-accounts",
    );
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(confirmButton("saGrantConfirm")).toBeDisabled();
  });

  it("omits the link when no admin page path is given", async () => {
    renderList([], { href: null });
    expect(await screen.findByTestId("sa-grant-no-accounts")).toHaveTextContent("saGrantNoServiceAccounts");
    expect(screen.queryByText("saGrantOpenServiceAccounts")).not.toBeInTheDocument();
  });

  it("says every account already has access instead of listing them", async () => {
    renderList(
      [await account({ id: "sa1", name: "soma-host" }), await account({ id: "sa2", name: "batch-host", isActive: false })],
      { granted: ["sa1", "sa2"] },
    );
    expect(await screen.findByText("saGrantAllGranted")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.queryByTestId("sa-grant-no-accounts")).not.toBeInTheDocument();
    expect(confirmButton("saGrantConfirm")).toBeDisabled();
  });
});

describe("SaGrantDialog (refresh)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUnwrap.mockResolvedValue(new Uint8Array(32).fill(5));
    mockWrap.mockResolvedValue({
      ephemeralPublicKey: "{}",
      hkdfSalt: "aa",
      encryptedItemKey: "bb",
      itemKeyIv: "cc",
      itemKeyAuthTag: "dd",
      wrapVersion: 1,
    });
  });

  it("demands the fingerprint even when the SA key is the one the grant names", async () => {
    const key = await makeSaPublicKey();
    // Same key as the grant: build the dialog around it.
    mockFetch.mockImplementation(async (_u: string, init?: RequestInit) =>
      init?.method === "POST" ? new Response("{}", { status: 200 }) : entryResponse(),
    );
    const onDone = vi.fn();
    render(
      <SaGrantDialog
        open
        onOpenChange={vi.fn()}
        teamId="t1"
        entryId="e1"
        serviceAccounts={[
          {
            id: "sa1",
            name: "soma-host",
            isActive: true,
            ecdhPublicKey: key.jwk,
            ecdhPublicKeyFingerprint: key.fingerprint,
            ecdhPublicKeyRegisteredAt: null,
          },
        ]}
        refreshGrant={{
          id: "g1",
          serviceAccountId: "sa1",
          serviceAccountName: "soma-host",
          status: "invalidated",
          reason: "item_key_changed",
          recipientKeyFingerprint: key.fingerprint,
          createdAt: "2026-12-01T00:00:00Z",
          refreshedAt: null,
        }}
        onDone={onDone}
      />,
    );
    const input = await screen.findByLabelText("saGrantPasteLabel");
    expect(await screen.findByText("saGrantRefreshKeyUnchanged")).toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(key.fingerprint);
    expect(confirmButton("saGrantRefreshConfirm")).toBeDisabled();
    expect(mockWrap).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: key.fingerprint } });
    await waitFor(() => expect(confirmButton("saGrantRefreshConfirm")).toBeEnabled());
    fireEvent.click(confirmButton("saGrantRefreshConfirm"));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(mockWrap).toHaveBeenCalledTimes(1);
  });

  it("demands the fingerprint when the SA key differs, showing only the grant's old one", async () => {
    const oldFingerprint = "9".repeat(64);
    const { key } = await setup({ grantFingerprint: oldFingerprint });
    const input = await screen.findByLabelText("saGrantPasteLabel");
    await new Promise((r) => setTimeout(r, 30));
    expect(document.body.textContent).toContain(`${"9".repeat(8)}…${"9".repeat(8)}`);
    expect(document.body.textContent).not.toContain(oldFingerprint);
    expect(document.body.textContent).not.toContain(key.fingerprint);
    expect(confirmButton("saGrantRefreshConfirm")).toBeDisabled();

    fireEvent.change(input, { target: { value: oldFingerprint } });
    expect(confirmButton("saGrantRefreshConfirm")).toBeDisabled();
    expect(mockWrap).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: key.fingerprint } });
    await waitFor(() => expect(confirmButton("saGrantRefreshConfirm")).toBeEnabled());
  });
});
