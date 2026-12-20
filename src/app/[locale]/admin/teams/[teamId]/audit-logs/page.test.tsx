// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import type { UseAuditLogsConfig } from "@/hooks/vault/use-audit-logs";

const { mockFetch, mockDecryptData, captured, teamVault, Pass } = vi.hoisted(() => ({
  Pass: ({ children }: { children?: ReactNode }) => children ?? null,
  mockFetch: vi.fn(),
  mockDecryptData: vi.fn(),
  captured: { config: null as UseAuditLogsConfig | null },
  teamVault: {
    getTeamEncryptionKey: vi.fn(),
    getEntryDecryptionKey: vi.fn(),
  },
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("@/lib/url-helpers", () => ({
  fetchApi: (...args: unknown[]) => mockFetch(...args),
}));

vi.mock("@/lib/team/team-vault-core", () => ({
  useTeamVaultOptional: () => teamVault,
}));

// The real crypto-team helper runs over this decryptData (plan C5 T8).
vi.mock("@/lib/crypto/crypto-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crypto/crypto-client")>()),
  decryptData: (...args: unknown[]) => mockDecryptData(...args),
}));

vi.mock("@/hooks/vault/use-audit-logs", () => ({
  useAuditLogs: (config: UseAuditLogsConfig) => {
    captured.config = config;
    return {
      logs: [], loading: false, loadingMore: false, nextCursor: null, entryNames: new Map(),
      actorTypeFilter: "ALL", setActorTypeFilter: vi.fn(), dateFrom: "", dateTo: "",
      setDateFrom: vi.fn(), setDateTo: vi.fn(), downloading: false, handleDownload: vi.fn(),
      handleLoadMore: vi.fn(), formatDate: (d: string) => d, actionLabel: (a: string) => a,
    };
  },
}));

vi.mock("@/components/ui/card", () => ({ Card: Pass, CardContent: Pass }));
vi.mock("@/components/ui/label", () => ({ Label: Pass }));
vi.mock("@/components/ui/select", () => ({
  Select: Pass, SelectContent: Pass, SelectItem: Pass, SelectTrigger: Pass, SelectValue: Pass,
}));
vi.mock("@/components/settings/account/section-card-header", () => ({ SectionCardHeader: () => null }));
vi.mock("@/components/settings/account/section-layout", () => ({ SectionLayout: Pass }));
vi.mock("@/components/audit/audit-action-filter", () => ({ AuditActionFilter: () => null }));
vi.mock("@/components/audit/audit-date-filter", () => ({ AuditDateFilter: () => null }));
vi.mock("@/components/audit/audit-download-button", () => ({ AuditDownloadButton: () => null }));
vi.mock("@/components/audit/audit-log-list", () => ({ AuditLogList: () => null }));

import TeamAdminAuditLogsPage from "./page";
import { buildTeamEntryAAD } from "@/lib/crypto/crypto-aad";
import { aadGatedDecrypt } from "@/__tests__/helpers/aad-model-decrypt";
import { AUDIT_ACTION, AUDIT_ACTION_GROUP, AUDIT_ACTION_GROUPS_TEAM } from "@/lib/constants";
import enAuditLog from "../../../../../../../messages/en/AuditLog.json";
import jaAuditLog from "../../../../../../../messages/ja/AuditLog.json";

const TEAM_ID = "team-1";
const ENTRY_ID = "entry-1";

/** A params promise React's `use` reads synchronously. */
function resolvedParams(): Promise<{ teamId: string }> {
  const value = { teamId: TEAM_ID };
  return Object.assign(Promise.resolve(value), { status: "fulfilled", value });
}

describe("TeamAdminAuditLogsPage entry names", () => {
  beforeEach(() => {
    captured.config = null;
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: false });
    mockDecryptData.mockReset();
    teamVault.getTeamEncryptionKey.mockResolvedValue({} as CryptoKey);
    teamVault.getEntryDecryptionKey.mockResolvedValue({} as CryptoKey);
  });

  // T8: an entry's title opens at the overview vaultType and its own ItemKey version.
  it.each([
    ["control: names an entry whose overview is sealed at overview / its ItemKey version", "overview", 3, "Title"],
    ["does not name an entry whose overview is sealed at the blob vaultType", "blob", 3, undefined],
    ["does not name an entry whose overview is sealed at another ItemKey version", "overview", 2, undefined],
  ] as const)("%s (T8)", async (_label, vaultType, sealedVersion, title) => {
    mockDecryptData.mockImplementation(
      aadGatedDecrypt(buildTeamEntryAAD(TEAM_ID, ENTRY_ID, vaultType, sealedVersion), JSON.stringify({ title: "Title" })),
    );
    render(<TeamAdminAuditLogsPage params={resolvedParams()} />);
    const resolve = captured.config?.resolveEntryNames;
    if (!resolve) throw new Error("useAuditLogs was not given resolveEntryNames");

    const names = await resolve({
      entryOverviews: {
        [ENTRY_ID]: {
          encryptedOverview: "ct", overviewIv: "iv", overviewAuthTag: "tag", aadVersion: 1, teamKeyVersion: 1,
          encryptedItemKey: "ek", itemKeyIv: "ekiv", itemKeyAuthTag: "ektag", itemKeyVersion: 3, itemKeyId: "ik",
        },
      },
    });

    expect(names.get(ENTRY_ID)).toBe(title);
    expect(mockDecryptData).toHaveBeenCalledTimes(1);
  });
});

describe("TeamAdminAuditLogsPage action filter", () => {
  beforeEach(() => {
    captured.config = null;
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({ ok: false });
  });

  it("offers the team's service-account group with the team-surface service-account actions", () => {
    render(<TeamAdminAuditLogsPage params={resolvedParams()} />);
    const group = captured.config?.actionGroups?.find((g) => g.value === AUDIT_ACTION_GROUP.SERVICE_ACCOUNT);

    expect(group?.label).toBe("groupServiceAccount");
    expect(group?.actions).toEqual(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.SERVICE_ACCOUNT]);
    expect(group?.actions).toContain(AUDIT_ACTION.SERVICE_ACCOUNT_TOKEN_CREATE);
  });

  it("offers every group the team audit API accepts, each with its actions, in order", () => {
    render(<TeamAdminAuditLogsPage params={resolvedParams()} />);
    const offered = captured.config?.actionGroups?.map((g) => [g.value, g.actions]);

    expect(offered).toEqual(Object.entries(AUDIT_ACTION_GROUPS_TEAM));
    for (const group of [AUDIT_ACTION_GROUP.FOLDER, AUDIT_ACTION_GROUP.HISTORY, AUDIT_ACTION_GROUP.SCIM, AUDIT_ACTION_GROUP.WEBHOOK]) {
      expect(offered?.map(([value]) => value)).toContain(group);
    }
  });

  it("labels every offered group with a message present in en and ja", () => {
    render(<TeamAdminAuditLogsPage params={resolvedParams()} />);
    const labels = captured.config?.actionGroups?.map((g) => g.label) ?? [];

    expect(labels).toHaveLength(Object.keys(AUDIT_ACTION_GROUPS_TEAM).length);
    for (const label of labels) {
      expect(enAuditLog).toHaveProperty([label]);
      expect(jaAuditLog).toHaveProperty([label]);
    }
  });
});
