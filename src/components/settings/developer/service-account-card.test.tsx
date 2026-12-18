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
import type { ReactNode } from "react";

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
  ServiceAccountPublicKeyPanel: ({ serviceAccountId }: { serviceAccountId: string }) => (
    <div data-testid="sa-public-key-panel-stub">{serviceAccountId}</div>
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
  }: {
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
    id?: string;
  }) => (
    <input
      type="checkbox"
      role="switch"
      id={id}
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
import { API_PATH } from "@/lib/constants";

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
      expect(screen.queryByTestId("copy-button")).not.toBeInTheDocument();
    });

    it("shows the secret with its copy button when the body is readable", async () => {
      setupFetchAccounts([activeSa]);
      await submitTokenCreate();
      expect(await screen.findByDisplayValue("sa_plaintext_token_value")).toBeInTheDocument();
      expect(screen.getByTestId("copy-button")).toHaveAttribute("data-value", "sa_plaintext_token_value");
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
