// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";

const { mockFetch, mockToast, mockCanUsePasskeyRecovery, mockReauthenticateWithPasskey } = vi.hoisted(() => ({
  mockCanUsePasskeyRecovery: vi.fn(),
  mockReauthenticateWithPasskey: vi.fn(),
  mockFetch: vi.fn(),
  mockToast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params && "count" in params ? `${key}:${String(params.count)}`
      : params && "name" in params ? `${key}:${String(params.name)}`
      : key,
  useLocale: () => "en",
}));

vi.mock("sonner", () => ({
  toast: mockToast,
}));

vi.mock("@/lib/url-helpers", () => ({
  fetchApi: (...args: unknown[]) => mockFetch(...args),
}));

vi.mock("@/lib/format/format-datetime", () => ({
  formatDateTime: (date: string) => date,
}));

vi.mock("@/components/passwords/shared/copy-button", () => ({
  CopyButton: ({ getValue }: { getValue: () => string }) => (
    <button data-testid="copy-button" data-value={getValue()}>
      Copy
    </button>
  ),
}));

import "@/__tests__/helpers/passkey-reauth-mocks";

vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: mockCanUsePasskeyRecovery,
}));

vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: mockReauthenticateWithPasskey,
}));

// The public-key panel has its own tests (service-account-public-key-panel.test.tsx);
// its textarea would collide with this file's empty-display-value queries.
vi.mock("@/components/settings/developer/service-account-public-key-panel", () => ({
  ServiceAccountPublicKeyPanel: ({
    serviceAccountId,
    scope,
    canChange,
  }: {
    serviceAccountId: string;
    scope?: { kind: string; teamId?: string };
    canChange?: boolean;
  }) => (
    <div
      data-testid="sa-public-key-panel-stub"
      data-scope={scope?.kind === "team" ? `team:${scope.teamId}` : (scope?.kind ?? "")}
      data-can-change={String(canChange)}
    >
      {serviceAccountId}
    </div>
  ),
}));

vi.mock("@/components/settings/account/section-card-header", () => ({
  SectionCardHeader: ({ title, description, action }: { title: string; description: string; action?: ReactNode }) => (
    <div data-testid="section-card-header"><span>{title}</span><span>{description}</span>{action}</div>
  ),
}));

vi.mock("@/components/ui/card", () => ({
  Card: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="card" className={className}>
      {children}
    </div>
  ),
  CardHeader: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="card-header" className={className}>{children}</div>
  ),
  CardContent: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="card-content" className={className}>{children}</div>
  ),
  CardTitle: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="card-title" className={className}>{children}</div>
  ),
  CardDescription: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div data-testid="card-description" className={className}>{children}</div>
  ),
}));

vi.mock("@/components/ui/input", () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input {...props} />
  ),
}));

vi.mock("@/components/ui/label", () => ({
  Label: ({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
}));

vi.mock("@/components/ui/badge", () => ({
  Badge: ({
    children,
    variant,
    title,
  }: {
    children: ReactNode;
    variant?: string;
    title?: string;
  }) => (
    <span data-testid="badge" data-variant={variant} title={title}>
      {children}
    </span>
  ),
}));

vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
  }: {
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={checked}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
      data-testid="checkbox"
    />
  ),
}));

vi.mock("@/components/ui/switch", () => ({
  Switch: ({
    checked,
    onCheckedChange,
    id,
    disabled,
  }: {
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
    id?: string;
    disabled?: boolean;
  }) => (
    <input
      type="checkbox"
      role="switch"
      id={id}
      disabled={disabled}
      checked={checked}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
      data-testid="switch"
    />
  ),
}));

vi.mock("@/components/ui/collapsible", async () => {
  const { mockCollapsibleSmart } = await import(
    "@/components/__tests__/mocks/collapsible-smart-mock"
  );
  return mockCollapsibleSmart();
});

vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogTrigger: ({
    children,
    asChild: _asChild,
  }: {
    children: ReactNode;
    asChild?: boolean;
  }) => <div data-testid="alert-trigger">{children}</div>,
  AlertDialogContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="alert-content">{children}</div>
  ),
  AlertDialogHeader: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogTitle: ({ children }: { children: ReactNode }) => (
    <h2>{children}</h2>
  ),
  AlertDialogDescription: ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  ),
  AlertDialogFooter: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogCancel: ({ children }: { children: ReactNode }) => (
    <button>{children}</button>
  ),
  AlertDialogAction: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => (
    <button data-testid="alert-action" onClick={onClick}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    children,
    open,
  }: {
    children: ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) =>
    open ? <div data-testid="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="dialog-content">{children}</div>
  ),
  DialogHeader: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DialogTitle: ({ children }: { children: ReactNode }) => (
    <h2>{children}</h2>
  ),
  DialogFooter: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: React.ComponentProps<"button">) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
}));

// Native <select> stand-in that takes its trigger's id, so the dialog's
// Label htmlFor association is what names it (as in the audit-card test).
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  const SelectTrigger = (_: { id?: string; className?: string; children?: ReactNode }) => null;
  return {
    Select: ({ children, value, onValueChange }: { children: ReactNode; value: string; onValueChange?: (v: string) => void }) => {
      const parts = React.Children.toArray(children) as React.ReactElement<{ id?: string }>[];
      const trigger = parts.find((c) => c.type === SelectTrigger);
      return (
        <select id={trigger?.props.id} value={value} onChange={(e) => onValueChange?.(e.target.value)}>
          {parts.filter((c) => c.type !== SelectTrigger)}
        </select>
      );
    },
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
    SelectItem: ({ value, children }: { children: ReactNode; value: string }) => (
      <option value={value}>{children}</option>
    ),
  };
});

import { ServiceAccountCard } from "./service-account-card";
import { API_PATH, apiPath } from "@/lib/constants";

const sampleAccounts = [
  {
    id: "sa-1",
    name: "deploy-bot",
    description: "CI deploy bot",
    isActive: true,
    createdAt: "2025-01-01T00:00:00Z",
  },
  {
    id: "sa-2",
    name: "read-only-agent",
    description: null,
    isActive: false,
    createdAt: "2025-01-02T00:00:00Z",
  },
];

const sampleTokens = [
  {
    id: "tok-1",
    name: "prod-token",
    prefix: "sa_abc",
    scope: ["passwords:read", "passwords:list"],
    expiresAt: "2026-01-01T00:00:00Z",
    lastUsedAt: null,
    revokedAt: null,
  },
];

// After migration to InactiveItemsSection, the smart Collapsible mock
// (collapsible-smart-mock.tsx) honors the controlled `open` prop. The
// inactive section starts closed; tests that need to see inactive content
// must click the trigger first. Per-SA detail Collapsibles are also gated
// by `open` (showing the SA's tokens / createToken button) — the `expandSa`
// helper handles those.
async function expandInactiveSection() {
  const trigger = screen.getByText(/saInactive\s*\(\d+\)/);
  await act(async () => {
    fireEvent.click(trigger);
  });
}

async function expandSa(name: string) {
  // Each SA's detail Collapsible trigger is a button containing the SA name.
  // The text node renders inside the trigger button; clicking the text bubbles
  // to the button and the smart mock fires onOpenChange.
  const nameNode = screen.getByText(name);
  await act(async () => {
    fireEvent.click(nameNode);
  });
}

const sampleTeams = [
  { id: "team-ops", name: "Ops", slug: "ops" },
  { id: "team-pay", name: "Payments", slug: "payments" },
];

function setupFetchAccounts(accounts: Record<string, unknown>[] = sampleAccounts) {
  mockFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (!init?.method || init.method === "GET") {
      if (url === API_PATH.TENANT_TEAMS) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(sampleTeams) });
      }
      if (url.includes("/tokens")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ tokens: sampleTokens }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ serviceAccounts: accounts }),
      });
    }
    if (init.method === "POST") {
      if (url.includes("/tokens")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ token: "sa_plaintext_token_value" }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ id: "sa-new", name: "new-account" }),
      });
    }
    if (init.method === "PUT") {
      return Promise.resolve({ ok: true });
    }
    if (init.method === "DELETE") {
      return Promise.resolve({ ok: true });
    }
    return Promise.resolve({ ok: false });
  });
}

describe("ServiceAccountCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanUsePasskeyRecovery.mockResolvedValue(false);
    mockReauthenticateWithPasskey.mockResolvedValue({ ok: true, verifiedAt: "2026-05-10T00:00:00Z" });
  });

  it("shows spinner while loading", async () => {
    // Never resolves so loading stays true
    mockFetch.mockImplementation(() => new Promise(() => {}));

    render(<ServiceAccountCard />);

    // Loader2 renders as SVG; check via animate-spin class
    const spinner = document.querySelector(".animate-spin");
    expect(spinner).toBeInTheDocument();
  });

  it("shows empty state when no service accounts", async () => {
    setupFetchAccounts([]);

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("noServiceAccounts")).toBeInTheDocument();
    });
  });

  it("renders service account list with names and active/inactive badges", async () => {
    setupFetchAccounts();

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("deploy-bot")).toBeInTheDocument();
    });

    await expandInactiveSection();

    expect(screen.getByText("read-only-agent")).toBeInTheDocument();

    const badges = screen.getAllByTestId("badge");
    expect(badges.some((b) => b.textContent === "saActive")).toBe(true);
    expect(badges.some((b) => b.textContent === "saInactive")).toBe(true);
  });

  it("notes a token whose creator lost access only for false, and not on a revoked one", async () => {
    const token = (id: string, name: string, extra: Record<string, unknown>) => ({ ...sampleTokens[0], id, name, ...extra });
    const tokens = [
      token("t-false", "orphaned-token", { creatorAuthorized: false }),
      token("t-true", "healthy-token", { creatorAuthorized: true }),
      token("t-null", "legacy-token", { creatorAuthorized: null }),
      token("t-absent", "older-server-token", {}),
      token("t-revoked", "revoked-token", { creatorAuthorized: false, revokedAt: "2025-12-01T00:00:00Z" }),
    ];
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(url.includes("/tokens") ? { tokens } : { serviceAccounts: sampleAccounts }),
      }),
    );

    await act(async () => {
      render(<ServiceAccountCard />);
    });
    await waitFor(() => expect(screen.getByText("deploy-bot")).toBeInTheDocument());
    await expandSa("deploy-bot");
    await waitFor(() => expect(screen.getByText("orphaned-token")).toBeInTheDocument());

    const rowOf = (name: string) => screen.getByText(name).closest(".border") as HTMLElement;
    expect(within(rowOf("orphaned-token")).getByText("tokenCreatorUnauthorized")).toBeInTheDocument();
    for (const name of ["healthy-token", "legacy-token", "older-server-token", "revoked-token"]) {
      expect(within(rowOf(name)).queryByText("tokenCreatorUnauthorized")).not.toBeInTheDocument();
    }
    expect(screen.getAllByText("tokenCreatorUnauthorized")).toHaveLength(1);
  });

  it("shows the ID of an expanded active and inactive service account with a copy button", async () => {
    setupFetchAccounts();
    await act(async () => {
      render(<ServiceAccountCard />);
    });
    await waitFor(() => expect(screen.getByText("deploy-bot")).toBeInTheDocument());
    expect(screen.queryByTestId("sa-id-row")).not.toBeInTheDocument();

    await expandSa("deploy-bot");
    let row = screen.getByTestId("sa-id-row");
    expect(row).toHaveTextContent("saIdLabel");
    expect(within(row).getByText("sa-1")).toBeInTheDocument();
    expect(within(row).getByTestId("copy-button")).toHaveAttribute("data-value", "sa-1");

    await expandSa("deploy-bot");
    await expandInactiveSection();
    await expandSa("read-only-agent");
    row = screen.getByTestId("sa-id-row");
    expect(within(row).getByText("sa-2")).toBeInTheDocument();
    expect(within(row).getByTestId("copy-button")).toHaveAttribute("data-value", "sa-2");
  });

  it("creates SA — calls fetchApi POST with correct body", async () => {
    setupFetchAccounts([]);

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("noServiceAccounts")).toBeInTheDocument();
    });

    // Open create dialog
    const createBtn = screen.getByText("createServiceAccount");
    await act(async () => {
      fireEvent.click(createBtn);
    });

    const submitBtn = screen.getByText("create");
    expect(submitBtn).toBeDisabled();

    // Fill in name
    const nameInput = screen.getByPlaceholderText("saNamePlaceholder");
    fireEvent.change(nameInput, { target: { value: "my-new-sa" } });

    expect(submitBtn).not.toBeDisabled();

    // Submit
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      const postCalls = mockFetch.mock.calls.filter(
        (c: unknown[]) => (c[1] as Record<string, unknown>)?.method === "POST"
      );
      expect(postCalls.length).toBe(1);
      const body = JSON.parse(
        (postCalls[0][1] as Record<string, unknown>).body as string
      );
      expect(body.name).toBe("my-new-sa");
      expect(body).not.toHaveProperty("teamId");
    });
  });

  async function openCreateDialog() {
    await act(async () => {
      render(<ServiceAccountCard />);
    });
    await screen.findByText("noServiceAccounts");
    await act(async () => {
      fireEvent.click(screen.getByText("createServiceAccount"));
    });
  }

  it("creates SA bound to the selected team", async () => {
    setupFetchAccounts([]);
    await openCreateDialog();

    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), { target: { value: "ops-bot" } });
    fireEvent.change(screen.getByRole("combobox", { name: "saTeam" }), { target: { value: "team-ops" } });
    await act(async () => {
      fireEvent.click(screen.getByText("create"));
    });

    const post = mockFetch.mock.calls.find((c: unknown[]) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse((post?.[1] as RequestInit).body as string)).toEqual({ name: "ops-bot", teamId: "team-ops" });
  });

  it("offers every tenant team as a binding target, labelled by name and slug", async () => {
    setupFetchAccounts([]);
    await openCreateDialog();

    const options = within(screen.getByRole("combobox", { name: "saTeam" })).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["saTeamNone", "Ops (ops)", "Payments (payments)"]);
    expect(screen.queryByText("saTeamsLoadFailed")).not.toBeInTheDocument();
  });

  it("drops a team chosen before the dialog was cancelled", async () => {
    setupFetchAccounts([]);
    await openCreateDialog();
    fireEvent.change(screen.getByRole("combobox", { name: "saTeam" }), { target: { value: "team-ops" } });
    fireEvent.click(screen.getByText("cancel"));
    await act(async () => {
      fireEvent.click(screen.getByText("createServiceAccount"));
    });

    expect(screen.getByRole("combobox", { name: "saTeam" })).toHaveValue("__none__");
    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), { target: { value: "plain-bot" } });
    await act(async () => {
      fireEvent.click(screen.getByText("create"));
    });
    const post = mockFetch.mock.calls.find((c: unknown[]) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(JSON.parse((post?.[1] as RequestInit).body as string)).not.toHaveProperty("teamId");
  });

  it("says when the team list could not be loaded", async () => {
    mockFetch.mockImplementation((url: string) =>
      url === API_PATH.TENANT_TEAMS
        ? Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) })
        : Promise.resolve({ ok: true, json: () => Promise.resolve({ serviceAccounts: [] }) }),
    );
    await openCreateDialog();

    expect(await screen.findByText("saTeamsLoadFailed")).toBeInTheDocument();
  });

  function failCreateWith404() {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ error: "NOT_FOUND" }) });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(url === API_PATH.TENANT_TEAMS ? sampleTeams : { serviceAccounts: [] }),
      });
    });
  }

  const teamLoads = () => mockFetch.mock.calls.filter((c: unknown[]) => c[0] === API_PATH.TENANT_TEAMS).length;

  it("reloads the teams each time the create dialog opens", async () => {
    setupFetchAccounts([]);
    await act(async () => {
      render(<ServiceAccountCard />);
    });
    await screen.findByText("noServiceAccounts");
    const atMount = teamLoads();
    await act(async () => {
      fireEvent.click(screen.getByText("createServiceAccount"));
    });

    expect(teamLoads()).toBe(atMount + 1);
  });

  it("reports a team that disappeared before creation, clears it and reloads the teams", async () => {
    failCreateWith404();
    await openCreateDialog();
    const beforeCreate = teamLoads();

    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), { target: { value: "ops-bot" } });
    fireEvent.change(screen.getByRole("combobox", { name: "saTeam" }), { target: { value: "team-ops" } });
    await act(async () => {
      fireEvent.click(screen.getByText("create"));
    });

    expect(mockToast.error).toHaveBeenCalledWith("saTeamNotFound");
    // The vanished team is cleared without assuming "no team": creating waits
    // for a new choice (a native select shows its first option for a value
    // none of its options carries, so the value itself is not observable here).
    expect(screen.getByText("create")).toBeDisabled();
    expect(teamLoads()).toBe(beforeCreate + 1);
  });

  it("does not let a retry after a vanished team create an unbound account until no team is chosen deliberately", async () => {
    failCreateWith404();
    await openCreateDialog();
    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), { target: { value: "ops-bot" } });
    fireEvent.change(screen.getByRole("combobox", { name: "saTeam" }), { target: { value: "team-ops" } });
    await act(async () => {
      fireEvent.click(screen.getByText("create"));
    });
    const posts = () => mockFetch.mock.calls.filter((c: unknown[]) => (c[1] as RequestInit | undefined)?.method === "POST");
    expect(posts()).toHaveLength(1);

    expect(screen.getByText("create")).toBeDisabled();
    fireEvent.change(screen.getByRole("combobox", { name: "saTeam" }), { target: { value: "__none__" } });
    expect(screen.getByText("create")).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByText("create"));
    });
    expect(posts()).toHaveLength(2);
    expect(JSON.parse((posts()[1][1] as RequestInit).body as string)).not.toHaveProperty("teamId");
  });

  it("reports a 404 without a team as a plain creation failure", async () => {
    failCreateWith404();
    await openCreateDialog();

    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), { target: { value: "plain-bot" } });
    await act(async () => {
      fireEvent.click(screen.getByText("create"));
    });

    expect(mockToast.error).toHaveBeenCalledWith("saCreateFailed");
    expect(mockToast.error).not.toHaveBeenCalledWith("saTeamNotFound");
  });

  it("shows the bound team of an active and an inactive service account", async () => {
    setupFetchAccounts([
      { ...sampleAccounts[0], team: { name: "Ops", slug: "ops" } },
      { ...sampleAccounts[0], id: "sa-3", name: "unbound-bot", team: null },
      { ...sampleAccounts[1], team: { name: "Payments", slug: "payments" } },
    ]);

    await act(async () => {
      render(<ServiceAccountCard />);
    });
    await screen.findByText("deploy-bot");
    const badges = () => screen.getAllByTestId("badge").map((b) => b.textContent);
    // The title carries the full label once the badge truncates it.
    const teamBadge = (text: string) => screen.getAllByTestId("badge").find((b) => b.textContent === text);
    expect(badges().filter((b) => b?.startsWith("saBoundTeam"))).toEqual(["saBoundTeam:Ops (ops)"]);
    expect(teamBadge("saBoundTeam:Ops (ops)")).toHaveAttribute("title", "Ops (ops)");

    await expandInactiveSection();
    expect(badges()).toContain("saBoundTeam:Payments (payments)");
    expect(teamBadge("saBoundTeam:Payments (payments)")).toHaveAttribute("title", "Payments (payments)");
  });

  it("shows name conflict error on 409 SA_NAME_CONFLICT", async () => {
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ serviceAccounts: [] }),
        });
      }
      if (init.method === "POST") {
        return Promise.resolve({
          ok: false,
          status: 409,
          json: () => Promise.resolve({ error: "SA_NAME_CONFLICT" }),
        });
      }
      return Promise.resolve({ ok: false });
    });

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("noServiceAccounts")).toBeInTheDocument();
    });

    const createBtn = screen.getByText("createServiceAccount");
    await act(async () => {
      fireEvent.click(createBtn);
    });

    const nameInput = screen.getByPlaceholderText("saNamePlaceholder");
    fireEvent.change(nameInput, { target: { value: "duplicate-sa" } });

    const submitBtn = screen.getByText("create");
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      expect(screen.getByText("saNameConflict")).toBeInTheDocument();
    });
  });

  it("clears the create form when the dialog is closed with Cancel", async () => {
    setupFetchAccounts([]);
    await act(async () => {
      render(<ServiceAccountCard />);
    });
    await waitFor(() => {
      expect(screen.getByText("noServiceAccounts")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("createServiceAccount"));
    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), {
      target: { value: "abandoned-sa" },
    });
    fireEvent.change(screen.getByPlaceholderText("saDescriptionPlaceholder"), {
      target: { value: "abandoned description" },
    });
    fireEvent.click(within(screen.getByTestId("dialog")).getByText("cancel"));
    expect(screen.queryByTestId("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("createServiceAccount"));

    expect(screen.getByPlaceholderText("saNamePlaceholder")).toHaveValue("");
    expect(screen.getByPlaceholderText("saDescriptionPlaceholder")).toHaveValue("");
  });

  it("token create button is disabled for inactive service account", async () => {
    setupFetchAccounts([
      {
        id: "sa-inactive",
        name: "inactive-sa",
        description: null,
        isActive: false,
        createdAt: "2025-01-01T00:00:00Z",
      },
    ]);

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await expandInactiveSection();

    await waitFor(() => {
      expect(screen.getByText("inactive-sa")).toBeInTheDocument();
    });

    // Per-SA detail must also be expanded so the (disabled) createToken
    // button inside CollapsibleContent renders.
    await expandSa("inactive-sa");

    const tokenBtns = screen
      .getAllByRole("button")
      .filter((b) => b.textContent?.includes("createToken"));
    expect(tokenBtns.length).toBeGreaterThan(0);
    expect(tokenBtns[0]).toBeDisabled();
  });

  it("bounds the token expiry input to the days the server accepts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
    try {
      setupFetchAccounts([
        { id: "sa-active", name: "active-sa", description: null, isActive: true, createdAt: "2025-01-01T00:00:00Z" },
      ]);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await waitFor(() => expect(screen.getByText("active-sa")).toBeInTheDocument());
      await expandSa("active-sa");
      const tokenBtn = screen.getAllByRole("button").find((b) => b.textContent?.includes("createToken"));
      await act(async () => {
        fireEvent.click(tokenBtn!);
      });

      const dateInput = document.querySelector('input[type="date"]');
      // Tomorrow (UTC) up to the last UTC day whose 23:59:59Z is within 365 days.
      expect(dateInput?.getAttribute("min")).toBe("2026-11-18");
      expect(dateInput?.getAttribute("max")).toBe("2027-11-16");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a typed expiry outside min..max with its own message, sending nothing, and sends the max day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
    try {
      setupFetchAccounts([
        { id: "sa-active", name: "active-sa", description: null, isActive: true, createdAt: "2025-01-01T00:00:00Z" },
      ]);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await waitFor(() => expect(screen.getByText("active-sa")).toBeInTheDocument());
      await expandSa("active-sa");
      const tokenBtn = screen.getAllByRole("button").find((b) => b.textContent?.includes("createToken"));
      await act(async () => {
        fireEvent.click(tokenBtn!);
      });
      fireEvent.change(screen.getByPlaceholderText("tokenNamePlaceholder"), { target: { value: "my-token" } });
      fireEvent.click(screen.getAllByTestId("checkbox")[0]);
      const dateInput = document.querySelector('input[type="date"]')!;
      const postBodies = () =>
        mockFetch.mock.calls
          .filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")
          .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { expiresAt: string });
      const submit = async (day: string) => {
        fireEvent.change(dateInput, { target: { value: day } });
        const createTokenBtn = screen.getAllByRole("button").find((b) => b.textContent === "create" && !b.hasAttribute("disabled"));
        await act(async () => {
          fireEvent.click(createTokenBtn!);
        });
      };

      // Past the max, and today (one day below the min): refused, nothing sent.
      for (const day of ["2027-11-17", "2026-11-17"]) {
        await submit(day);
        expect(screen.getByText("tokenExpiresAtOutOfRange"), day).toBeInTheDocument();
        expect(postBodies(), day).toEqual([]);
      }
      // The max day itself is sent, as its UTC end.
      await submit("2027-11-16");
      expect(screen.queryByText("tokenExpiresAtOutOfRange")).not.toBeInTheDocument();
      expect(postBodies()).toEqual([expect.objectContaining({ expiresAt: "2027-11-16T23:59:59.000Z" })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows plaintext token once after creation, token gone after dialog close", async () => {
    setupFetchAccounts([
      {
        id: "sa-active",
        name: "active-sa",
        description: null,
        isActive: true,
        createdAt: "2025-01-01T00:00:00Z",
      },
    ]);

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("active-sa")).toBeInTheDocument();
    });

    // Per-SA detail panel must be expanded so the createToken button
    // inside CollapsibleContent renders.
    await expandSa("active-sa");

    // Open token create dialog
    const tokenBtns = screen
      .getAllByRole("button")
      .filter((b) => b.textContent?.includes("createToken"));
    expect(tokenBtns.length).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.click(tokenBtns[0]);
    });

    // Fill token name
    const tokenNameInput = screen.getByPlaceholderText("tokenNamePlaceholder");
    fireEvent.change(tokenNameInput, { target: { value: "my-token" } });

    // Select first scope checkbox
    const scopeCheckboxes = screen.getAllByTestId("checkbox");
    expect(scopeCheckboxes.length).toBeGreaterThan(0);
    fireEvent.click(scopeCheckboxes[0]);

    // Set expiry date: the dialog's own earliest day, valid whatever today is
    const dateInput = screen.getByDisplayValue("");
    fireEvent.change(dateInput, { target: { value: dateInput.getAttribute("min") } });

    // Submit token creation
    const createTokenBtn = screen
      .getAllByRole("button")
      .find((b) => b.textContent === "create" && !b.hasAttribute("disabled"));
    expect(createTokenBtn).toBeDefined();
    await act(async () => {
      fireEvent.click(createTokenBtn!);
    });

    // Token plaintext should now be visible
    await waitFor(() => {
      expect(
        screen.getByDisplayValue("sa_plaintext_token_value")
      ).toBeInTheDocument();
    });

    // Click OK to close the dialog
    const okBtn = screen.getByRole("button", { name: "OK" });
    await act(async () => {
      fireEvent.click(okBtn);
    });

    // Token should no longer be visible
    expect(
      screen.queryByDisplayValue("sa_plaintext_token_value")
    ).not.toBeInTheDocument();
  });

  describe("when the created token's response body cannot be read", () => {
    const activeSa = {
      id: "sa-active",
      name: "active-sa",
      description: null,
      isActive: true,
      createdAt: "2025-01-01T00:00:00Z",
    };

    function setupUnreadableTokenCreate() {
      setupFetchAccounts([activeSa]);
      const listOrOther = mockFetch.getMockImplementation();
      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url.includes("/tokens")) {
          return Promise.resolve({
            ok: true,
            status: 201,
            json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")),
          });
        }
        return listOrOther?.(url, init);
      });
    }

    async function submitTokenCreate() {
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await screen.findByText("active-sa");
      await expandSa("active-sa");
      const tokenBtn = screen
        .getAllByRole("button")
        .find((b) => b.textContent?.includes("createToken"));
      if (!tokenBtn) throw new Error("createToken button not rendered");
      await act(async () => {
        fireEvent.click(tokenBtn);
      });
      fireEvent.change(screen.getByPlaceholderText("tokenNamePlaceholder"), {
        target: { value: "my-token" },
      });
      fireEvent.click(screen.getAllByTestId("checkbox")[0]);
      const dateInput = screen.getByDisplayValue("");
      fireEvent.change(dateInput, { target: { value: dateInput.getAttribute("min") } });
      const submit = screen
        .getAllByRole("button")
        .find((b) => b.textContent === "create" && !b.hasAttribute("disabled"));
      if (!submit) throw new Error("create button not rendered");
      await act(async () => {
        fireEvent.click(submit);
      });
    }

    // The expanded row's SA ID has its own copy button; only the others are the token's.
    const tokenCopyButtons = () =>
      screen.queryAllByTestId("copy-button").filter((b) => !b.closest('[data-testid="sa-id-row"]'));

    const tokenListCalls = () =>
      mockFetch.mock.calls.filter(
        ([url, init]) => String(url).includes("/tokens") && (!init?.method || init.method === "GET"),
      );

    it("says the token was created but cannot be shown", async () => {
      setupUnreadableTokenCreate();
      await submitTokenCreate();
      expect(await screen.findByText("tokenCreatedSecretUnavailable")).toBeInTheDocument();
      expect(mockToast.error).not.toHaveBeenCalled();
    });

    it("still completes the creation (success toast and token list refresh)", async () => {
      setupUnreadableTokenCreate();
      await submitTokenCreate();
      await screen.findByText("tokenCreatedSecretUnavailable");
      expect(mockToast.success).toHaveBeenCalledWith("tokenCreated");
      // Once when the detail panel opened, once after the creation.
      expect(tokenListCalls()).toHaveLength(2);
    });

    it("shows no secret and offers nothing to copy", async () => {
      setupUnreadableTokenCreate();
      await submitTokenCreate();
      await screen.findByText("tokenCreatedSecretUnavailable");
      expect(screen.queryByText("tokenSecret")).not.toBeInTheDocument();
      expect(tokenCopyButtons()).toHaveLength(0);
    });

    it("shows the secret with its copy button when the body is readable", async () => {
      setupFetchAccounts([activeSa]);
      await submitTokenCreate();
      expect(await screen.findByDisplayValue("sa_plaintext_token_value")).toBeInTheDocument();
      expect(tokenCopyButtons()).toHaveLength(1);
      expect(tokenCopyButtons()[0]).toHaveAttribute("data-value", "sa_plaintext_token_value");
      expect(screen.queryByText("tokenCreatedSecretUnavailable")).not.toBeInTheDocument();
    });
  });

  it("opens RecentSessionRequiredDialog when SESSION_STEP_UP_REQUIRED is returned on token create", async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        if (url.includes("/tokens")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ tokens: sampleTokens }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            serviceAccounts: [
              {
                id: "sa-active",
                name: "active-sa",
                description: null,
                isActive: true,
                createdAt: "2025-01-01T00:00:00Z",
              },
            ],
          }),
        });
      }
      if (init.method === "POST" && url.includes("/tokens")) {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: () => Promise.resolve({ error: "SESSION_STEP_UP_REQUIRED" }),
        });
      }
      return Promise.resolve({ ok: false });
    });

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("active-sa")).toBeInTheDocument();
    });

    await expandSa("active-sa");

    const tokenBtns = screen
      .getAllByRole("button")
      .filter((b) => b.textContent?.includes("createToken"));
    await act(async () => {
      fireEvent.click(tokenBtns[0]);
    });

    fireEvent.change(screen.getByPlaceholderText("tokenNamePlaceholder"), {
      target: { value: "my-token" },
    });
    fireEvent.click(screen.getAllByTestId("checkbox")[0]);
    const dateInput = screen.getByDisplayValue("");
    fireEvent.change(dateInput, { target: { value: dateInput.getAttribute("min") } });

    const createTokenBtn = screen
      .getAllByRole("button")
      .find((b) => b.textContent === "create" && !b.hasAttribute("disabled"));
    await act(async () => {
      fireEvent.click(createTokenBtn!);
    });

    await waitFor(() => {
      expect(screen.getByTestId("recent-session-dialog")).toBeInTheDocument();
    });
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it("falls back to local tokenCreateFailed for an unrecognized API error code", async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        if (url.includes("/tokens")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ tokens: sampleTokens }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            serviceAccounts: [
              {
                id: "sa-active",
                name: "active-sa",
                description: null,
                isActive: true,
                createdAt: "2025-01-01T00:00:00Z",
              },
            ],
          }),
        });
      }
      if (init.method === "POST" && url.includes("/tokens")) {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.resolve({ error: "BOGUS_NOT_IN_ALLOWLIST" }),
        });
      }
      return Promise.resolve({ ok: false });
    });

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("active-sa")).toBeInTheDocument();
    });

    await expandSa("active-sa");

    const tokenBtns = screen
      .getAllByRole("button")
      .filter((b) => b.textContent?.includes("createToken"));
    await act(async () => {
      fireEvent.click(tokenBtns[0]);
    });

    fireEvent.change(screen.getByPlaceholderText("tokenNamePlaceholder"), {
      target: { value: "my-token" },
    });
    fireEvent.click(screen.getAllByTestId("checkbox")[0]);
    const dateInput = screen.getByDisplayValue("");
    fireEvent.change(dateInput, { target: { value: dateInput.getAttribute("min") } });

    const createTokenBtn = screen
      .getAllByRole("button")
      .find((b) => b.textContent === "create" && !b.hasAttribute("disabled"));
    await act(async () => {
      fireEvent.click(createTokenBtn!);
    });

    await waitFor(() => {
      expect(mockToast.error).toHaveBeenCalledWith("tokenCreateFailed");
    });
  });

  describe("reactivation note", () => {
    const INACTIVE = {
      id: "sa-inactive",
      name: "inactive-sa",
      description: null,
      isActive: false,
      createdAt: "2025-01-01T00:00:00Z",
    };

    async function openInactiveEdit(detail: () => Promise<unknown>) {
      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if (!init?.method || init.method === "GET") {
          if (url.endsWith("/sa-inactive")) return detail();
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ serviceAccounts: [INACTIVE] }),
          });
        }
        return Promise.resolve({ ok: false });
      });
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await expandInactiveSection();
      const row = screen.getByText("inactive-sa").closest("button")?.parentElement?.parentElement;
      const editButton = within(row as HTMLElement)
        .getAllByRole("button")
        .find((b) => b.textContent?.trim() === "");
      await act(async () => {
        fireEvent.click(editButton as HTMLElement);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("switch"));
      });
    }

    it("states how many paused grants reactivation resumes", async () => {
      await openInactiveEdit(() =>
        Promise.resolve({ ok: true, json: () => Promise.resolve({ resumableGrantCount: 3 }) }),
      );
      expect(await screen.findByText("saReactivateNoteCount:3")).toBeInTheDocument();
      expect(mockFetch).toHaveBeenCalledWith(expect.stringMatching(/\/sa-inactive$/));
    });

    it("falls back to the generic note when the count cannot be loaded", async () => {
      await openInactiveEdit(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
      expect(await screen.findByText("saReactivateNote")).toBeInTheDocument();
      expect(screen.queryByText(/saReactivateNoteCount/)).not.toBeInTheDocument();
    });
  });

  it("edits SA — opens RecentSessionRequiredDialog when SESSION_STEP_UP_REQUIRED is returned", async () => {
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ serviceAccounts: sampleAccounts }),
        });
      }
      if (init.method === "PUT") {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: () => Promise.resolve({ error: "SESSION_STEP_UP_REQUIRED" }),
        });
      }
      return Promise.resolve({ ok: false });
    });

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("deploy-bot")).toBeInTheDocument();
    });

    // Pencil (edit) button is the first icon-only button per SA row.
    const allButtons = screen.getAllByRole("button");
    const editButtons = allButtons.filter((b) => {
      const testId = b.getAttribute("data-testid");
      return !testId && b.closest("[data-testid='alert-trigger']") === null &&
        !b.textContent?.includes("createServiceAccount") &&
        !b.textContent?.includes("cancel") &&
        !b.textContent?.includes("delete") &&
        b.textContent?.trim() === "";
    });
    expect(editButtons.length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(editButtons[0]);
    });

    await waitFor(() => {
      expect(screen.getByText("editServiceAccount")).toBeInTheDocument();
    });

    const nameInput = screen.getByDisplayValue("deploy-bot");
    fireEvent.change(nameInput, { target: { value: "renamed-bot" } });

    const saveBtn = screen.getAllByRole("button").find(
      (b) => b.textContent?.includes("save")
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      fireEvent.click(saveBtn!);
    });

    await waitFor(() => {
      expect(screen.getByTestId("recent-session-dialog")).toBeInTheDocument();
    });
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it("deletes SA — opens RecentSessionRequiredDialog when SESSION_STEP_UP_REQUIRED is returned", async () => {
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ serviceAccounts: sampleAccounts }),
        });
      }
      if (init.method === "DELETE") {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: () => Promise.resolve({ error: "SESSION_STEP_UP_REQUIRED" }),
        });
      }
      return Promise.resolve({ ok: false });
    });

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("deploy-bot")).toBeInTheDocument();
    });

    const alertActions = screen.getAllByTestId("alert-action");
    expect(alertActions.length).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.click(alertActions[0]);
    });

    await waitFor(() => {
      expect(screen.getByTestId("recent-session-dialog")).toBeInTheDocument();
    });
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it("revokes token — opens RecentSessionRequiredDialog when SESSION_STEP_UP_REQUIRED is returned", async () => {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        if (url.includes("/tokens")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ tokens: sampleTokens }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            serviceAccounts: [
              {
                id: "sa-active",
                name: "active-sa",
                description: null,
                isActive: true,
                createdAt: "2025-01-01T00:00:00Z",
              },
            ],
          }),
        });
      }
      if (init.method === "DELETE" && url.includes("/tokens/")) {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: () => Promise.resolve({ error: "SESSION_STEP_UP_REQUIRED" }),
        });
      }
      return Promise.resolve({ ok: false });
    });

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("active-sa")).toBeInTheDocument();
    });

    await expandSa("active-sa");

    await waitFor(() => {
      expect(screen.getByText("prod-token")).toBeInTheDocument();
    });

    // The revoke-token AlertDialogAction is the confirm button inside the
    // token row's own AlertDialog (distinct from the SA-level delete one).
    const alertActions = screen.getAllByTestId("alert-action");
    expect(alertActions.length).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.click(alertActions[alertActions.length - 1]);
    });

    await waitFor(() => {
      expect(screen.getByTestId("recent-session-dialog")).toBeInTheDocument();
    });
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  describe("token list load", () => {
    type TokenReply = () => Promise<unknown>;
    const ok = (body: unknown): TokenReply => () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    const failures: [string, TokenReply][] = [
      ["answers an error", () => Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: "INTERNAL_ERROR" }) })],
      ["cannot be reached", () => Promise.reject(new Error("network"))],
    ];

    /** The token GETs answer from `replies` in order (the last one repeats). */
    function setupTokenReplies(replies: TokenReply[], accounts: Record<string, unknown>[] = [sampleAccounts[0]]) {
      setupFetchAccounts(accounts);
      const base = mockFetch.getMockImplementation();
      let n = 0;
      mockFetch.mockImplementation((url: string, init?: RequestInit) => {
        if ((!init?.method || init.method === "GET") && url.includes("/tokens")) {
          return replies[Math.min(n++, replies.length - 1)]();
        }
        return base?.(url, init);
      });
    }

    const tokenGets = () =>
      mockFetch.mock.calls.filter((c) => String(c[0]).includes("/tokens") && !(c[1] as RequestInit | undefined)?.method).length;

    async function renderAndExpand() {
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await waitFor(() => expect(screen.getByText("deploy-bot")).toBeInTheDocument());
      await expandSa("deploy-bot");
    }

    it.each(failures)("says the tokens could not be loaded, not that there are none, when the token GET %s", async (_case, failure) => {
      setupTokenReplies([failure]);
      await renderAndExpand();

      expect(await screen.findByText("tokenListLoadFailed")).toBeInTheDocument();
      expect(screen.queryByText("noTokens")).not.toBeInTheDocument();
    });

    it.each(failures)("says the tokens of an inactive account could not be loaded when the token GET %s", async (_case, failure) => {
      setupTokenReplies([failure], sampleAccounts);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await waitFor(() => expect(screen.getByText("deploy-bot")).toBeInTheDocument());
      await expandInactiveSection();
      await expandSa("read-only-agent");

      expect(await screen.findByText("tokenListLoadFailed")).toBeInTheDocument();
      expect(screen.queryByText("noTokens")).not.toBeInTheDocument();
    });

    it("sends exactly one token GET for an expand, even under StrictMode", async () => {
      setupTokenReplies([ok({ tokens: sampleTokens })]);
      await act(async () => {
        render(<StrictMode><ServiceAccountCard /></StrictMode>);
      });
      await waitFor(() => expect(screen.getByText("deploy-bot")).toBeInTheDocument());
      await expandSa("deploy-bot");

      expect(await screen.findByText("prod-token")).toBeInTheDocument();
      expect(tokenGets()).toBe(1);
    });

    it("shows the newer token list when an older fetch for the same account answers last", async () => {
      const older = Promise.withResolvers<unknown>();
      const newer = Promise.withResolvers<unknown>();
      setupTokenReplies([() => older.promise, () => newer.promise]);
      await renderAndExpand();
      // Collapse and expand again while the first GET is outstanding: the
      // account has no tokens yet, so the second expand fetches again.
      await expandSa("deploy-bot");
      await expandSa("deploy-bot");
      expect(tokenGets()).toBe(2);

      const tokensReply = (name: string) => ({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ tokens: [{ ...sampleTokens[0], id: `tok-${name}`, name }] }),
      });
      await act(async () => {
        newer.resolve(tokensReply("newer-token"));
      });
      await act(async () => {
        older.resolve(tokensReply("older-token"));
      });

      expect(screen.getByText("newer-token")).toBeInTheDocument();
      expect(screen.queryByText("older-token")).not.toBeInTheDocument();
    });

    it("fetches the tokens again on the next expand after a failure", async () => {
      setupTokenReplies([failures[0][1], ok({ tokens: sampleTokens })]);
      await renderAndExpand();
      expect(await screen.findByText("tokenListLoadFailed")).toBeInTheDocument();

      await expandSa("deploy-bot");
      await expandSa("deploy-bot");

      expect(await screen.findByText("prod-token")).toBeInTheDocument();
      expect(screen.queryByText("tokenListLoadFailed")).not.toBeInTheDocument();
      expect(tokenGets()).toBe(2);
    });

    it("says there are no tokens for an empty list (allow pair of the failure cells)", async () => {
      setupTokenReplies([ok({ tokens: [] })]);
      await renderAndExpand();

      expect(await screen.findByText("noTokens")).toBeInTheDocument();
      expect(screen.queryByText("tokenListLoadFailed")).not.toBeInTheDocument();
    });
  });

  describe("edit body (tenant surface)", () => {
    const TEAM_DEACTIVATED = {
      id: "sa-team-off",
      name: "paused-bot",
      description: null,
      isActive: false,
      deactivatedVia: "TEAM",
      createdAt: "2025-01-01T00:00:00Z",
    };
    const putBodies = () =>
      mockFetch.mock.calls
        .filter((c) => (c[1] as RequestInit | undefined)?.method === "PUT")
        .map((c) => JSON.parse(String((c[1] as RequestInit).body)));

    async function openEdit(name: string) {
      const row = screen.getByText(name, { normalizer: (t) => t }).closest(".border") as HTMLElement;
      await act(async () => {
        fireEvent.click(within(row).getByRole("button", { name: "editServiceAccount" }));
      });
    }

    it("shows a team deactivation's badge on the tenant list", async () => {
      setupFetchAccounts([TEAM_DEACTIVATED]);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await expandInactiveSection();
      const row = screen.getByText("paused-bot").closest(".border") as HTMLElement;
      expect(within(row).getByText("saDeactivatedViaTeam")).toBeInTheDocument();
    });

    it("renames a team-deactivated account without sending isActive", async () => {
      setupFetchAccounts([TEAM_DEACTIVATED]);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await expandInactiveSection();
      await openEdit("paused-bot");
      fireEvent.change(screen.getByDisplayValue("paused-bot"), { target: { value: "paused-bot-2" } });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "save" }));
      });

      expect(putBodies()).toEqual([{ name: "paused-bot-2" }]);
    });

    it("sends isActive alone for a toggle-only edit", async () => {
      setupFetchAccounts([{ ...sampleAccounts[0], name: " padded ", description: "" }]);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await waitFor(() => expect(screen.getByText(" padded ", { normalizer: (t) => t })).toBeInTheDocument());
      await openEdit(" padded ");
      fireEvent.click(screen.getByRole("switch"));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "save" }));
      });

      expect(putBodies()).toEqual([{ isActive: false }]);
    });

    it("offers no save, and sends nothing, when an edit is undone", async () => {
      setupFetchAccounts([sampleAccounts[0]]);
      await act(async () => {
        render(<ServiceAccountCard />);
      });
      await waitFor(() => expect(screen.getByText("deploy-bot")).toBeInTheDocument());
      await openEdit("deploy-bot");
      fireEvent.click(screen.getByRole("switch"));
      fireEvent.click(screen.getByRole("switch"));

      expect(screen.getByRole("button", { name: "save" })).toBeDisabled();
    });
  });

  it("deletes SA — click delete, confirm in AlertDialog, verifies DELETE call", async () => {
    setupFetchAccounts();

    await act(async () => {
      render(<ServiceAccountCard />);
    });

    await waitFor(() => {
      expect(screen.getByText("deploy-bot")).toBeInTheDocument();
    });

    // AlertDialogAction buttons trigger delete
    const alertActions = screen.getAllByTestId("alert-action");
    expect(alertActions.length).toBeGreaterThan(0);
    await act(async () => {
      fireEvent.click(alertActions[0]);
    });

    await waitFor(() => {
      const deleteCalls = mockFetch.mock.calls.filter(
        (c: unknown[]) =>
          (c[1] as Record<string, unknown>)?.method === "DELETE"
      );
      expect(deleteCalls.length).toBe(1);
    });
  });
});

describe("ServiceAccountCard team scope", () => {
  const TEAM_ID = "team-ops";
  const TEAM_SCOPE = { kind: "team", teamId: TEAM_ID } as const;
  const ACTIVE = {
    id: "sa-1",
    name: "ops-backup",
    description: null,
    isActive: true,
    createdAt: "2025-01-01T00:00:00Z",
    hasTenantFootprint: false,
    deactivatedVia: null,
  };
  const account = (overrides: Record<string, unknown>) => ({ ...ACTIVE, ...overrides });

  type Reply = { ok: boolean; status?: number; json: () => Promise<unknown> };
  const reply = (body: unknown, status = 200): Promise<Reply> =>
    Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });

  function setupTeam(
    accounts: Record<string, unknown>[],
    options: {
      managementEnabled?: boolean;
      tokens?: Record<string, unknown>[];
      write?: (url: string, init: RequestInit) => Promise<Reply> | undefined;
    } = {},
  ) {
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") {
        return options.write?.(url, init) ?? reply({ id: "sa-new", token: "sa_plain" }, 201);
      }
      if (url === apiPath.teamServiceAccountsManage(TEAM_ID)) {
        return reply({ managementEnabled: options.managementEnabled ?? true, serviceAccounts: accounts });
      }
      if (url.endsWith("/tokens")) return reply(options.tokens ?? []);
      return reply({});
    });
  }

  const writes = (method: string) =>
    mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === method);

  async function renderTeam() {
    await act(async () => {
      render(<ServiceAccountCard scope={TEAM_SCOPE} />);
    });
  }

  function rowOf(name: string): HTMLElement {
    return screen.getByText(name).closest(".border") as HTMLElement;
  }

  async function openEditOf(name: string) {
    await act(async () => {
      fireEvent.click(within(rowOf(name)).getByRole("button", { name: "editServiceAccount" }));
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanUsePasskeyRecovery.mockResolvedValue(false);
    mockReauthenticateWithPasskey.mockResolvedValue({ ok: true, verifiedAt: "2026-05-10T00:00:00Z" });
  });

  it("lists from the team manage path and never fetches the tenant teams or a tenant path", async () => {
    setupTeam([ACTIVE]);
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());

    await act(async () => {
      fireEvent.click(screen.getByText("createServiceAccount"));
    });

    expect(mockFetch).toHaveBeenCalledWith(apiPath.teamServiceAccountsManage(TEAM_ID));
    expect(mockFetch).not.toHaveBeenCalledWith(API_PATH.TENANT_TEAMS);
    expect(mockFetch.mock.calls.some((c) => String(c[0]).startsWith("/api/tenant/"))).toBe(false);
    expect(screen.queryByLabelText("saTeam")).not.toBeInTheDocument();
  });

  it("creates on the team manage path without a teamId in the body", async () => {
    setupTeam([]);
    await renderTeam();
    await act(async () => {
      fireEvent.click(screen.getByText("createServiceAccount"));
    });
    fireEvent.change(screen.getByPlaceholderText("saNamePlaceholder"), { target: { value: "ops-backup" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "create" }));
    });

    expect(writes("POST")).toHaveLength(1);
    expect(writes("POST")[0][0]).toBe(apiPath.teamServiceAccountsManage(TEAM_ID));
    expect(JSON.parse(String((writes("POST")[0][1] as RequestInit).body))).toEqual({ name: "ops-backup" });
  });

  it("offers only the team-issuable token scopes and issues on the team tokens path", async () => {
    setupTeam([ACTIVE]);
    await renderTeam();
    await expandSa("ops-backup");
    await act(async () => {
      fireEvent.click(screen.getByText("createToken"));
    });

    const offered = screen.getAllByTestId("checkbox").map((c) => c.parentElement?.textContent);
    expect(offered).toEqual(["vault:status", "grants:read"]);

    fireEvent.change(screen.getByPlaceholderText("tokenNamePlaceholder"), { target: { value: "nightly" } });
    fireEvent.click(screen.getAllByTestId("checkbox")[1]);
    const dateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: dateInput.min } });
    await act(async () => {
      fireEvent.click(screen.getAllByRole("button").find((b) => b.textContent === "create" && !b.hasAttribute("disabled")) as HTMLElement);
    });

    expect(writes("POST")[0][0]).toBe(apiPath.teamServiceAccountTokens(TEAM_ID, "sa-1"));
    expect(JSON.parse(String((writes("POST")[0][1] as RequestInit).body)).scope).toEqual(["grants:read"]);
  });

  it("passes the team scope to the key panel", async () => {
    setupTeam([ACTIVE]);
    await renderTeam();
    await expandSa("ops-backup");

    const panel = screen.getByTestId("sa-public-key-panel-stub");
    expect(panel).toHaveAttribute("data-scope", `team:${TEAM_ID}`);
    expect(panel).toHaveAttribute("data-can-change", "true");
  });

  it("shows the team account's ID with a copy button in its expanded row", async () => {
    setupTeam([ACTIVE]);
    await renderTeam();
    await expandSa("ops-backup");

    const row = screen.getByTestId("sa-id-row");
    expect(row).toHaveTextContent("saIdLabel");
    expect(within(row).getByText("sa-1")).toBeInTheDocument();
    expect(within(row).getByTestId("copy-button")).toHaveAttribute("data-value", "sa-1");
  });

  it("says the tokens of an inactive team account could not be loaded when the team token GET fails", async () => {
    setupTeam([ACTIVE, account({ id: "sa-2", name: "old-sync", isActive: false, deactivatedVia: "TEAM" })]);
    const base = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: RequestInit) =>
      (!init?.method || init.method === "GET") && url.endsWith("/tokens")
        ? reply({ error: "INTERNAL_ERROR" }, 500)
        : base?.(url, init));
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
    await expandInactiveSection();
    await expandSa("old-sync");

    expect(await screen.findByText("tokenListLoadFailed")).toBeInTheDocument();
    expect(screen.queryByText("noTokens")).not.toBeInTheDocument();
    expect(mockFetch).toHaveBeenCalledWith(apiPath.teamServiceAccountTokens(TEAM_ID, "sa-2"));
  });

  describe("with team management turned off", () => {
    it("shows the notice and only the containment actions", async () => {
      setupTeam([ACTIVE, account({ id: "sa-2", name: "old-sync", isActive: false, deactivatedVia: "TEAM" })], {
        managementEnabled: false,
        tokens: [{ ...sampleTokens[0], issuedVia: "TEAM" }],
      });
      await renderTeam();
      await waitFor(() => expect(screen.getByText("saTeamManagementDisabledNotice")).toBeInTheDocument());

      expect(screen.queryByText("createServiceAccount")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "deleteServiceAccount" })).not.toBeInTheDocument();
      expect(within(rowOf("ops-backup")).getByRole("button", { name: "editServiceAccount" })).toBeInTheDocument();

      await expandSa("ops-backup");
      await waitFor(() => expect(screen.getByText("prod-token")).toBeInTheDocument());
      expect(screen.queryByText("createToken")).not.toBeInTheDocument();
      expect(screen.getByText("revokeToken")).toBeInTheDocument();
      expect(screen.getByTestId("sa-public-key-panel-stub")).toHaveAttribute("data-can-change", "false");

      await expandInactiveSection();
      expect(within(rowOf("old-sync")).queryByRole("button", { name: "editServiceAccount" })).not.toBeInTheDocument();
    });

    it("deactivates with isActive alone, the name and description locked", async () => {
      setupTeam([ACTIVE], { managementEnabled: false, write: () => reply({}) });
      await renderTeam();
      await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
      await openEditOf("ops-backup");

      expect(screen.getByDisplayValue("ops-backup")).toBeDisabled();
      expect(screen.getByText("saTeamDeactivateOnly")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("switch"));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "save" }));
      });

      expect(writes("PUT")[0][0]).toBe(apiPath.teamServiceAccountById(TEAM_ID, "sa-1"));
      expect(JSON.parse(String((writes("PUT")[0][1] as RequestInit).body))).toEqual({ isActive: false });
    });

    it("deactivates an account whose stored name is padded with exactly { isActive: false }", async () => {
      setupTeam([account({ name: " padded ", description: "" })], { managementEnabled: false, write: () => reply({}) });
      await renderTeam();
      await waitFor(() => expect(screen.getByText(" padded ", { normalizer: (t) => t })).toBeInTheDocument());
      await act(async () => {
        fireEvent.click(within(screen.getByText(" padded ", { normalizer: (t) => t }).closest(".border") as HTMLElement)
          .getByRole("button", { name: "editServiceAccount" }));
      });
      fireEvent.click(screen.getByRole("switch"));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "save" }));
      });

      expect(writes("PUT")).toHaveLength(1);
      expect(JSON.parse(String((writes("PUT")[0][1] as RequestInit).body))).toEqual({ isActive: false });
    });

    it("revokes a token on the team token path", async () => {
      setupTeam([ACTIVE], { managementEnabled: false, tokens: sampleTokens, write: () => reply({}) });
      await renderTeam();
      await expandSa("ops-backup");
      await waitFor(() => expect(screen.getByText("prod-token")).toBeInTheDocument());
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "revokeToken" }));
      });

      expect(writes("DELETE")[0][0]).toBe(apiPath.teamServiceAccountTokenById(TEAM_ID, "sa-1", "tok-1"));
    });
  });

  it("sends only the edited description of an account whose stored name is padded", async () => {
    setupTeam([account({ name: " padded ", description: "" })], { write: () => reply({}) });
    await renderTeam();
    const nameNode = await screen.findByText(" padded ", { normalizer: (t) => t });
    await act(async () => {
      fireEvent.click(within(nameNode.closest(".border") as HTMLElement).getByRole("button", { name: "editServiceAccount" }));
    });
    fireEvent.change(screen.getByPlaceholderText("saDescriptionPlaceholder"), { target: { value: " nightly backup " } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "save" }));
    });

    expect(JSON.parse(String((writes("PUT")[0][1] as RequestInit).body))).toEqual({ description: "nightly backup" });
  });

  it("sends a real rename while management is on", async () => {
    setupTeam([ACTIVE], { write: () => reply({}) });
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
    await openEditOf("ops-backup");
    fireEvent.change(screen.getByDisplayValue("ops-backup"), { target: { value: "ops-restore" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "save" }));
    });

    expect(JSON.parse(String((writes("PUT")[0][1] as RequestInit).body))).toEqual({ name: "ops-restore" });
  });

  it("closes the edit without a PUT when the policy turned off under an edited description leaves nothing to send", async () => {
    // The first save is refused (policy off meanwhile) and the list reloads
    // with management off: the edited description is now locked, so a second
    // save reaches handleEdit with nothing it may send.
    let enabled = true;
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        enabled = false;
        return reply({ error: "SA_TEAM_MANAGEMENT_DISABLED" }, 403);
      }
      if (url === apiPath.teamServiceAccountsManage(TEAM_ID)) {
        return reply({ managementEnabled: enabled, serviceAccounts: [ACTIVE] });
      }
      return reply([]);
    });
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
    await openEditOf("ops-backup");
    fireEvent.change(screen.getByPlaceholderText("saDescriptionPlaceholder"), { target: { value: "nightly" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "save" }));
    });
    expect(writes("PUT")).toHaveLength(1);
    await waitFor(() => expect(screen.getByPlaceholderText("saDescriptionPlaceholder")).toBeDisabled());
    const save = screen.getByRole("button", { name: "save" });
    expect(save).toBeEnabled();
    expect(screen.getByRole("heading", { name: "editServiceAccount" })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(save);
    });

    expect(writes("PUT")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "editServiceAccount" })).not.toBeInTheDocument();
  });

  describe("before the manage list has answered", () => {
    it("offers no management control and no disabled notice while it loads", async () => {
      mockFetch.mockImplementation(() => new Promise(() => {}));
      await renderTeam();

      // Positive controls: the card rendered and its manage GET is in flight.
      expect(screen.getByText("saCardTitle")).toBeInTheDocument();
      expect(mockFetch.mock.calls.some((c) => c[0] === apiPath.teamServiceAccountsManage(TEAM_ID))).toBe(true);
      expect(screen.queryByText("createServiceAccount")).not.toBeInTheDocument();
      expect(screen.queryByText("saTeamManagementDisabledNotice")).not.toBeInTheDocument();
      expect(screen.queryByText("saListLoadFailed")).not.toBeInTheDocument();
    });

    it.each([
      ["answers an error", () => reply({ error: "INTERNAL_ERROR" }, 500)],
      ["cannot be reached", () => Promise.reject(new Error("network"))],
    ])("says the list could not be loaded, with no management control, when it %s", async (_case, failure) => {
      mockFetch.mockImplementation(failure);
      await renderTeam();

      expect(await screen.findByText("saListLoadFailed")).toBeInTheDocument();
      expect(screen.queryByText("createServiceAccount")).not.toBeInTheDocument();
      expect(screen.queryByText("saTeamManagementDisabledNotice")).not.toBeInTheDocument();
      expect(screen.queryByText("noServiceAccounts")).not.toBeInTheDocument();
    });

    it("leaves the tenant card as it was when its list fails", async () => {
      mockFetch.mockImplementation((url: string) =>
        url === API_PATH.TENANT_TEAMS ? reply(sampleTeams) : reply({ error: "INTERNAL_ERROR" }, 500),
      );
      await act(async () => {
        render(<ServiceAccountCard />);
      });

      expect(await screen.findByText("createServiceAccount")).toBeInTheDocument();
      expect(screen.queryByText("saListLoadFailed")).not.toBeInTheDocument();
    });
  });

  it("disables delete and reactivation of an account with a tenant footprint, with the reason", async () => {
    setupTeam([account({ id: "sa-2", name: "jit-bot", isActive: false, hasTenantFootprint: true, deactivatedVia: "TEAM" })]);
    await renderTeam();
    await expandInactiveSection();

    expect(within(rowOf("jit-bot")).getByRole("button", { name: "deleteServiceAccount" })).toBeDisabled();
    expect(within(rowOf("jit-bot")).getByText("saTeamFootprintNote")).toBeInTheDocument();

    await openEditOf("jit-bot");
    expect(screen.getByRole("switch")).toBeDisabled();
  });

  it.each([
    ["a tenant admin", "TENANT", "saReactivateBlockedTenant"],
    ["an account inactive before sources were recorded", null, "saReactivateBlockedTenant"],
    ["containment", "CONTAINMENT", "saReactivateBlockedContainment"],
  ])("disables reactivation of an account deactivated by %s", async (_case, deactivatedVia, reason) => {
    setupTeam([account({ id: "sa-2", name: "paused-bot", isActive: false, deactivatedVia })]);
    await renderTeam();
    await expandInactiveSection();
    expect(within(rowOf("paused-bot")).getByText(reason)).toBeInTheDocument();

    await openEditOf("paused-bot");
    expect(screen.getByRole("switch")).toBeDisabled();
  });

  it("lets the team reactivate an account the team deactivated", async () => {
    setupTeam([account({ id: "sa-2", name: "paused-bot", isActive: false, deactivatedVia: "TEAM" })]);
    await renderTeam();
    await expandInactiveSection();
    expect(within(rowOf("paused-bot")).getByRole("button", { name: "deleteServiceAccount" })).not.toBeDisabled();

    await openEditOf("paused-bot");
    expect(screen.getByRole("switch")).not.toBeDisabled();
    expect(screen.getByText("saDeactivatedViaTeam")).toBeInTheDocument();
  });

  it("replays a team edit on the team path after step-up reauth", async () => {
    mockCanUsePasskeyRecovery.mockResolvedValue(true);
    let puts = 0;
    setupTeam([ACTIVE], {
      write: () => (++puts === 1 ? reply({ error: "SESSION_STEP_UP_REQUIRED" }, 403) : reply({})),
    });
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
    await openEditOf("ops-backup");
    fireEvent.change(screen.getByDisplayValue("ops-backup"), { target: { value: "ops-backup-2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "save" }));
    });
    await waitFor(() => expect(screen.getByTestId("passkey-reauth-dialog")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByTestId("passkey-reauth-action"));
    });

    await waitFor(() => expect(writes("PUT")).toHaveLength(2));
    for (const [url, init] of writes("PUT")) {
      expect(url).toBe(apiPath.teamServiceAccountById(TEAM_ID, "sa-1"));
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({ name: "ops-backup-2" });
    }
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it("shows a refusal's own message and reloads when the policy was turned off meanwhile", async () => {
    setupTeam([ACTIVE], { write: () => reply({ error: "SA_TEAM_MANAGEMENT_DISABLED" }, 403) });
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
    const listCalls = () => mockFetch.mock.calls.filter((c) => c[0] === apiPath.teamServiceAccountsManage(TEAM_ID)).length;
    const before = listCalls();
    await act(async () => {
      fireEvent.click(within(rowOf("ops-backup")).getByRole("button", { name: "deleteServiceAccount" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "delete" }));
    });

    expect(writes("DELETE")[0][0]).toBe(apiPath.teamServiceAccountById(TEAM_ID, "sa-1"));
    expect(mockToast.error).toHaveBeenCalledWith("saTeamManagementDisabled");
    expect(mockToast.error).not.toHaveBeenCalledWith("saDeleteFailed");
    await waitFor(() => expect(listCalls()).toBe(before + 1));
  });

  it("shows the footprint refusal's own message for a delete", async () => {
    setupTeam([ACTIVE], { write: () => reply({ error: "SA_TENANT_FOOTPRINT" }, 403) });
    await renderTeam();
    await waitFor(() => expect(screen.getByText("ops-backup")).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "delete" }));
    });

    expect(mockToast.error).toHaveBeenCalledWith("saTenantFootprint");
  });

  it("labels each token's issuer and revocation reason, with the creator note per issuer", async () => {
    const tok = (id: string, name: string, extra: Record<string, unknown>) => ({ ...sampleTokens[0], id, name, ...extra });
    setupTeam([ACTIVE], {
      tokens: [
        tok("t1", "team-lost", { issuedVia: "TEAM", creatorAuthorized: false }),
        tok("t2", "tenant-lost", { issuedVia: "TENANT", creatorAuthorized: false }),
        tok("t3", "auto-revoked", { issuedVia: "TEAM", revokedAt: "2026-01-01T00:00:00Z", revokedReason: "CREATOR_AUTHORITY_LOST" }),
        tok("t4", "legacy-revoked", { issuedVia: "TENANT", revokedAt: "2026-01-01T00:00:00Z", revokedReason: null }),
      ],
    });
    await renderTeam();
    await expandSa("ops-backup");
    await waitFor(() => expect(screen.getByText("team-lost")).toBeInTheDocument());

    expect(within(rowOf("team-lost")).getByText("tokenIssuedViaTeam")).toBeInTheDocument();
    expect(within(rowOf("team-lost")).getByText("tokenCreatorUnauthorizedTeam")).toBeInTheDocument();
    expect(within(rowOf("tenant-lost")).getByText("tokenIssuedViaTenant")).toBeInTheDocument();
    expect(within(rowOf("tenant-lost")).getByText("tokenCreatorUnauthorized")).toBeInTheDocument();
    expect(within(rowOf("auto-revoked")).getByText("tokenRevokedReasonCreatorAuthorityLost")).toBeInTheDocument();
    expect(within(rowOf("legacy-revoked")).getByText("tokenRevoked")).toBeInTheDocument();
    expect(within(rowOf("legacy-revoked")).queryByText(/^tokenRevokedReason/)).not.toBeInTheDocument();
  });
});
