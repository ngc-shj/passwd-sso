// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const { mockFetch, mockActiveVault } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockActiveVault: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/url-helpers", () => ({ fetchApi: (...a: unknown[]) => mockFetch(...a) }));
vi.mock("@/lib/vault/active-vault-context", () => ({ useActiveVault: () => mockActiveVault() }));
vi.mock("@/components/team/security/sa-grant-dialog", () => ({
  SaGrantDialog: ({ open, refreshGrant }: { open: boolean; refreshGrant?: { id: string } | null }) =>
    open ? <div data-testid="grant-dialog">{refreshGrant ? `refresh:${refreshGrant.id}` : "grant"}</div> : null,
}));
vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: vi.fn(async () => false),
}));
vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: vi.fn(async () => ({ ok: true })),
}));
import "@/__tests__/helpers/passkey-reauth-mocks";

import { MachineAccessPanel } from "./machine-access-panel";

const GRANTS = [
  {
    id: "g-live",
    serviceAccountId: "sa1",
    serviceAccountName: "soma-host",
    status: "live",
    reason: null,
    recipientKeyFingerprint: "a".repeat(64),
    createdAt: "2026-12-01T00:00:00Z",
    refreshedAt: null,
  },
  {
    id: "g-stale",
    serviceAccountId: "sa2",
    serviceAccountName: "batch-host",
    status: "invalidated",
    reason: "item_key_changed",
    recipientKeyFingerprint: "b".repeat(64),
    createdAt: "2026-12-01T00:00:00Z",
    refreshedAt: null,
  },
];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function routeFetch(deleteStatus = 204) {
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      return deleteStatus === 204 ? new Response(null, { status: 204 }) : json({ error: "x" }, deleteStatus);
    }
    if (url.endsWith("/sa-grants")) return json({ grants: GRANTS });
    return json({ serviceAccounts: [] });
  });
}

describe("MachineAccessPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockActiveVault.mockReturnValue({ type: "team", teamId: "t1", teamRole: "ADMIN" });
  });

  it("lists grants with their status and reason for an admin", async () => {
    routeFetch();
    render(<MachineAccessPanel teamId="t1" entryId="e1" />);
    expect(await screen.findAllByTestId("sa-grant-row")).toHaveLength(2);
    expect(screen.getByText("saGrantStatusLive")).toBeInTheDocument();
    expect(screen.getByText("saGrantStatusInvalidated")).toBeInTheDocument();
    expect(screen.getByText("saGrantReasonItemKeyChanged")).toBeInTheDocument();
  });

  it("shows each grant's recipient fingerprint only shortened, never the full value a paste accepts", async () => {
    routeFetch();
    render(<MachineAccessPanel teamId="t1" entryId="e1" />);
    await screen.findAllByTestId("sa-grant-row");
    expect(document.body.textContent).toContain(`${"a".repeat(8)}…${"a".repeat(8)}`);
    expect(document.body.textContent).not.toContain("a".repeat(64));
    expect(document.body.textContent).not.toContain("b".repeat(64));
  });

  it("renders nothing and requests nothing for a plain member", async () => {
    mockActiveVault.mockReturnValue({ type: "team", teamId: "t1", teamRole: "MEMBER" });
    routeFetch();
    const { container } = render(<MachineAccessPanel teamId="t1" entryId="e1" />);
    expect(container).toBeEmptyDOMElement();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("offers refresh only on a grant that needs one", async () => {
    routeFetch();
    render(<MachineAccessPanel teamId="t1" entryId="e1" />);
    const rows = await screen.findAllByTestId("sa-grant-row");
    expect(rows[0].querySelector("button")?.textContent).toBe("saGrantRevoke");
    fireEvent.click(screen.getByRole("button", { name: "saGrantRefresh" }));
    expect(screen.getByTestId("grant-dialog")).toHaveTextContent("refresh:g-stale");
  });

  it("revokes only after the confirmation, whose copy says the SA keeps what it decrypted", async () => {
    routeFetch();
    render(<MachineAccessPanel teamId="t1" entryId="e1" />);
    await screen.findAllByTestId("sa-grant-row");
    fireEvent.click(screen.getAllByRole("button", { name: "saGrantRevoke" })[0]);
    expect(await screen.findByText("saGrantRevokeBody")).toBeInTheDocument();
    expect(mockFetch.mock.calls.filter((c) => c[1]?.method === "DELETE")).toHaveLength(0);
    fireEvent.click(screen.getAllByRole("button", { name: "saGrantRevoke" }).at(-1) as HTMLElement);
    await waitFor(() =>
      expect(mockFetch.mock.calls.filter((c) => c[1]?.method === "DELETE")).toHaveLength(1),
    );
    expect(mockFetch.mock.calls.find((c) => c[1]?.method === "DELETE")?.[0]).toContain(
      "/passwords/e1/sa-grants/g-live",
    );
  });

  it("opens the reauth flow instead of failing when revoke needs a fresh session", async () => {
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return json({ error: "SESSION_STEP_UP_REQUIRED" }, 403);
      if (url.endsWith("/sa-grants")) return json({ grants: GRANTS });
      return json({ serviceAccounts: [] });
    });
    render(<MachineAccessPanel teamId="t1" entryId="e1" />);
    await screen.findAllByTestId("sa-grant-row");
    fireEvent.click(screen.getAllByRole("button", { name: "saGrantRevoke" })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: "saGrantRevoke" }).at(-1) as HTMLElement);
    expect(await screen.findByTestId("recent-session-dialog")).toBeInTheDocument();
  });
});
