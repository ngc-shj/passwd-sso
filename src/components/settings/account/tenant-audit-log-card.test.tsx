// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

const { mockFetch, mockUseAuditLogs, mockSearchParams, mockReplace, mockPathname } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockUseAuditLogs: vi.fn(),
  mockSearchParams: { current: new URLSearchParams() },
  mockReplace: vi.fn(),
  mockPathname: "/ja/admin/tenant/audit-logs",
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockSearchParams.current,
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  usePathname: () => mockPathname,
}));

vi.mock("next-intl", () => ({
  useTranslations: () =>
    (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  useLocale: () => "en",
}));

vi.mock("@/lib/url-helpers", () => ({
  fetchApi: (...args: unknown[]) => mockFetch(...args),
}));

vi.mock("@/hooks/vault/use-audit-logs", () => ({
  useAuditLogs: (cfg: unknown) => mockUseAuditLogs(cfg),
}));

vi.mock("@/components/audit/audit-action-icons", () => ({
  ACTION_ICONS: {} as Record<string, React.ReactNode>,
  DEFAULT_AUDIT_ICON: <span data-testid="default-icon" />,
}));

vi.mock("@/components/audit/audit-action-filter", () => ({
  AuditActionFilter: () => <div data-testid="audit-action-filter" />,
}));

vi.mock("@/components/audit/audit-date-filter", () => ({
  AuditDateFilter: () => <div data-testid="audit-date-filter" />,
}));

vi.mock("@/components/audit/audit-download-button", () => ({
  AuditDownloadButton: ({ onDownload }: { onDownload: (f: "jsonl" | "csv") => void }) => (
    <button type="button" data-testid="audit-download-button" onClick={() => onDownload("jsonl")}>
      download
    </button>
  ),
}));

vi.mock("@/components/audit/audit-log-list", () => ({
  AuditLogList: ({ logs }: { logs: Array<{ id: string }> }) => (
    <div data-testid="audit-log-list">
      {logs.map((l) => (
        <div key={l.id}>{l.id}</div>
      ))}
    </div>
  ),
}));

vi.mock("@/components/audit/audit-log-item-row", () => ({
  AuditLogItemRow: ({ id }: { id: string }) => (
    <div data-testid="audit-log-item-row">{id}</div>
  ),
}));

vi.mock("@/components/audit/audit-actor-type-badge", () => ({
  AuditActorTypeBadge: () => <span data-testid="actor-badge" />,
}));

vi.mock("@/components/audit/audit-delegation-detail", () => ({
  AuditDelegationDetail: () => <span data-testid="deleg-detail" />,
}));

vi.mock("@/components/breakglass/breakglass-dialog", () => ({
  BreakGlassDialog: () => (
    <div data-testid="breakglass-dialog" />
  ),
}));

vi.mock("@/components/breakglass/breakglass-grant-list", () => ({
  BreakGlassGrantList: () => <div data-testid="breakglass-grant-list" />,
}));

// Native <select> stand-in. Radix renders no closed options in jsdom, so each
// select takes its trigger's id: the Label htmlFor association then names it,
// and a test can tell the team filter from the scope select, whose own TEAM
// item renders the same "scopeTeam" text as the team filter's label.
vi.mock("@/components/ui/select", async () => {
  const React = await import("react");
  const SelectTrigger = (_: { id?: string; className?: string; children?: React.ReactNode }) => null;
  return {
    Select: ({ children, value, onValueChange }: { children: React.ReactNode; value: string; onValueChange?: (v: string) => void }) => {
      const parts = React.Children.toArray(children) as React.ReactElement<{ id?: string; children?: React.ReactNode }>[];
      const trigger = parts.find((c) => c.type === SelectTrigger);
      const content = parts.filter((c) => c.type !== SelectTrigger);
      return (
        <select id={trigger?.props.id} value={value} onChange={(e) => onValueChange?.(e.target.value)}>
          {content}
        </select>
      );
    },
    SelectTrigger,
    SelectValue: () => null,
    SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
  };
});

import { TenantAuditLogCard } from "./tenant-audit-log-card";
import { API_PATH } from "@/lib/constants";

const baseHookReturn = {
  logs: [],
  loading: false,
  loadingMore: false,
  nextCursor: null,
  downloading: false,
  selectedActions: [],
  actionSearch: "",
  dateFrom: "",
  dateTo: "",
  filterOpen: false,
  actorTypeFilter: "ALL",
  setActionSearch: vi.fn(),
  setDateFrom: vi.fn(),
  setDateTo: vi.fn(),
  setFilterOpen: vi.fn(),
  setActorTypeFilter: vi.fn(),
  toggleAction: vi.fn(),
  setGroupSelection: vi.fn(),
  clearActions: vi.fn(),
  actionSummary: "",
  filteredActions: [],
  actionLabel: () => "",
  isActionSelected: () => false,
  formatDate: (s: string) => s,
  handleLoadMore: vi.fn(),
  handleDownload: vi.fn(),
};

describe("TenantAuditLogCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearchParams.current = new URLSearchParams();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve([]),
    });
    mockUseAuditLogs.mockReturnValue(baseHookReturn);
  });

  // Teams only for the tenant teams endpoint, so a card reading another
  // endpoint renders no team filter.
  function serveTenantTeams(teams: unknown[]) {
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(url === API_PATH.TENANT_TEAMS ? teams : []),
      }),
    );
  }

  it("renders the logs variant with title and filters", async () => {
    render(<TenantAuditLogCard variant="logs" />);
    await waitFor(() => {
      expect(screen.getByText("subTabTenantLogs")).toBeInTheDocument();
    });
    expect(screen.getByTestId("audit-action-filter")).toBeInTheDocument();
    expect(screen.getByTestId("audit-date-filter")).toBeInTheDocument();
    expect(screen.getByTestId("audit-download-button")).toBeInTheDocument();
    expect(screen.getByTestId("audit-log-list")).toBeInTheDocument();
  });

  it("renders the breakglass variant with grant list and dialog", async () => {
    render(<TenantAuditLogCard variant="breakglass" />);
    await waitFor(() => {
      expect(screen.getByTestId("breakglass-dialog")).toBeInTheDocument();
    });
    expect(screen.getByTestId("breakglass-grant-list")).toBeInTheDocument();
  });

  it("hides the team filter when the tenant has no teams", async () => {
    serveTenantTeams([]);
    render(<TenantAuditLogCard variant="logs" />);
    await screen.findByRole("combobox", { name: "scopeLabel" });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith(API_PATH.TENANT_TEAMS));
    expect(screen.queryByRole("combobox", { name: "scopeTeam" })).not.toBeInTheDocument();
  });

  it("offers every tenant team in the team filter, labelled by name and slug", async () => {
    serveTenantTeams([
      { id: "t-1", name: "Ops", slug: "ops" },
      { id: "t-2", name: "Ops", slug: "ops-eu" },
    ]);
    render(<TenantAuditLogCard variant="logs" />);

    const filter = await screen.findByRole("combobox", { name: "scopeTeam" });
    expect(within(filter).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "scopeAllTeams",
      "Ops (ops)",
      "Ops (ops-eu)",
    ]);
  });

  describe("member activity deep link", () => {
    const ACTOR = "123e4567-e89b-42d3-a456-426614174000";

    function lastConfig() {
      return mockUseAuditLogs.mock.calls.at(-1)![0] as {
        buildExtraParams: () => URLSearchParams;
        initialDateFrom?: string;
      };
    }

    it("seeds the actor filter and from date from valid params", async () => {
      mockSearchParams.current = new URLSearchParams({ actor: ACTOR, from: "2026-05-01" });
      render(<TenantAuditLogCard variant="logs" />);

      expect(lastConfig().buildExtraParams().get("userId")).toBe(ACTOR);
      expect(lastConfig().initialDateFrom).toBe("2026-05-01");
      expect(screen.getByText(/actorFilterChip/)).toBeInTheDocument();
      expect(screen.getByText("actorFilterNote")).toBeInTheDocument();
    });

    it("sends userId on both the list fetch and the download", async () => {
      const actual = await vi.importActual<typeof import("@/hooks/vault/use-audit-logs")>(
        "@/hooks/vault/use-audit-logs",
      );
      mockUseAuditLogs.mockImplementation((cfg) => actual.useAuditLogs(cfg));
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        blob: () => Promise.resolve(new Blob([""])),
        json: () => Promise.resolve({ items: [], nextCursor: null }),
      });
      mockSearchParams.current = new URLSearchParams({ actor: ACTOR, from: "2026-05-01" });
      render(<TenantAuditLogCard variant="logs" />);

      const urls = () => mockFetch.mock.calls.map((c) => String(c[0]));
      await waitFor(() =>
        expect(urls().some((u) => u.includes("/audit-logs?") && u.includes(`userId=${ACTOR}`))).toBe(true),
      );
      fireEvent.click(screen.getByTestId("audit-download-button"));
      await waitFor(() =>
        expect(urls().some((u) => u.includes("/download?") && u.includes(`userId=${ACTOR}`))).toBe(true),
      );
    });

    it("ignores malformed actor and from params", () => {
      mockSearchParams.current = new URLSearchParams({ actor: "not-a-uuid", from: "yesterday" });
      render(<TenantAuditLogCard variant="logs" />);

      expect(lastConfig().buildExtraParams().has("userId")).toBe(false);
      expect(lastConfig().initialDateFrom).toBeUndefined();
      expect(screen.queryByText(/actorFilterChip/)).not.toBeInTheDocument();
    });

    it("names the member from a loaded log", () => {
      mockSearchParams.current = new URLSearchParams({ actor: ACTOR });
      mockUseAuditLogs.mockReturnValue({
        ...baseHookReturn,
        logs: [{ id: "l1", user: { id: ACTOR, name: "Alice", email: "a@example.com" } }],
      });
      render(<TenantAuditLogCard variant="logs" />);

      expect(screen.getByText(/"name":"Alice"/)).toBeInTheDocument();
    });

    it("clears the filter and the actor URL param, keeping other params", () => {
      mockSearchParams.current = new URLSearchParams({ actor: ACTOR, from: "2026-05-01" });
      render(<TenantAuditLogCard variant="logs" />);

      fireEvent.click(screen.getByLabelText("actorFilterClear"));

      expect(lastConfig().buildExtraParams().has("userId")).toBe(false);
      expect(screen.queryByText(/actorFilterChip/)).not.toBeInTheDocument();
      expect(mockReplace).toHaveBeenCalledWith(`${mockPathname}?from=2026-05-01`);
    });

    it("replaces with the bare path when actor was the only param", () => {
      mockSearchParams.current = new URLSearchParams({ actor: ACTOR });
      render(<TenantAuditLogCard variant="logs" />);

      fireEvent.click(screen.getByLabelText("actorFilterClear"));

      expect(mockReplace).toHaveBeenCalledWith(mockPathname);
    });
  });
});
