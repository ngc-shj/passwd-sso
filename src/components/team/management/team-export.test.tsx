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

import { render, screen, fireEvent, act } from "@testing-library/react";
import { mockTeamMismatch } from "@/__tests__/helpers/mock-app-navigation";
import type { encryptExport } from "@/lib/crypto/export-crypto";

const SENTINEL_NOT_A_SECRET_ZJYK = "SENTINEL_NOT_A_SECRET_ZJYK";

const { mockFetch, mockToast, encryptExportMock } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
  encryptExportMock: vi.fn<typeof encryptExport>(
    async () =>
      ({ ciphertext: "ct", iv: "iv", authTag: "tag" }) as unknown as Awaited<
        ReturnType<typeof encryptExport>
      >,
  ),
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
}));

vi.mock("sonner", () => ({ toast: mockToast }));

vi.mock("@/lib/url-helpers", () => ({
  fetchApi: (...args: unknown[]) => mockFetch(...args),
}));

vi.mock("@/lib/crypto/export-crypto", () => ({
  encryptExport: encryptExportMock,
}));

vi.mock("@/lib/team/team-vault-context", () => ({
  useTeamVault: () => ({
    getEntryDecryptionKey: vi.fn(async () => ({})),
  }),
}));

vi.mock("@/lib/crypto/crypto-client", () => ({
  decryptData: vi.fn(async () => JSON.stringify({ title: "secret-title", password: "p" })),
}));

vi.mock("@/lib/crypto/crypto-aad", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/crypto/crypto-aad")>()),
  buildTeamEntryAAD: vi.fn(() => "aad"),
}));

vi.mock("@/lib/folder/folder-path", () => ({
  buildFolderPath: vi.fn(() => ""),
}));

vi.mock("@/components/layout/page-pane", () => ({
  PagePane: ({ children, header }: { children: React.ReactNode; header: React.ReactNode }) => (
    <div>
      {header}
      {children}
    </div>
  ),
}));

vi.mock("@/components/layout/page-title-card", () => ({
  PageTitleCard: ({ title }: { title: string }) => <div data-testid="title">{title}</div>,
}));

vi.mock("@/components/passwords/export/export-options-panel", () => ({
  ExportOptionsPanel: ({
    onExportProfileChange,
    onExport,
    passwordError,
    exportPassword,
    onExportPasswordChange,
    onConfirmPasswordChange,
    confirmPassword,
    passwordProtect,
    onPasswordProtectChange,
  }: {
    onExportProfileChange: (p: "compatible" | "passwd-sso") => void;
    onExport: (format: "csv" | "json") => void;
    passwordError: string;
    exportPassword: string;
    onExportPasswordChange: (v: string) => void;
    onConfirmPasswordChange: (v: string) => void;
    confirmPassword: string;
    passwordProtect: boolean;
    onPasswordProtectChange: (v: boolean) => void;
  }) => (
    <div>
      <button type="button" data-testid="profile-passwd-sso" onClick={() => onExportProfileChange("passwd-sso")}>
        profile
      </button>
      <input
        data-testid="exp-pw"
        value={exportPassword}
        onChange={(e) => onExportPasswordChange(e.target.value)}
      />
      <input
        data-testid="exp-confirm"
        value={confirmPassword}
        onChange={(e) => onConfirmPasswordChange(e.target.value)}
      />
      <input
        data-testid="exp-protect"
        type="checkbox"
        checked={passwordProtect}
        onChange={(e) => onPasswordProtectChange(e.target.checked)}
      />
      {passwordError && <span data-testid="error">{passwordError}</span>}
      <button onClick={() => onExport("json")} data-testid="export-json">
        export
      </button>
      <button onClick={() => onExport("csv")} data-testid="export-csv">
        export csv
      </button>
    </div>
  ),
}));

vi.mock("@/lib/format/export-format-common", () => ({
  TEAM_EXPORT_OPTIONS: {},
  formatExportContent: vi.fn(() => "{}"),
  formatExportDate: vi.fn(() => "2026-05-04"),
}));

import { TeamExportPagePanel } from "./team-export";
import { decryptData } from "@/lib/crypto/crypto-client";
import { buildTeamEntryAAD } from "@/lib/crypto/crypto-aad";
import { formatExportContent } from "@/lib/format/export-format-common";
import { aadGatedDecrypt, aadModelDecrypt } from "@/__tests__/helpers/aad-model-decrypt";

describe("TeamExportPagePanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(buildTeamEntryAAD).mockImplementation(() => "aad" as unknown as Uint8Array);
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
  });

  it("renders nothing when teamId is missing", () => {
    const { container } = render(<TeamExportPagePanel />);
    // PagePane wraps content; the inner Content returns null when teamId missing
    // The header still shows
    expect(container).toBeDefined();
    expect(screen.queryByTestId("export-json")).toBeNull();
  });

  it("renders export panel when teamId provided", () => {
    render(<TeamExportPagePanel teamId="team-1" />);
    expect(screen.getByTestId("export-json")).toBeInTheDocument();
  });

  it("rejects short export password", async () => {
    render(<TeamExportPagePanel teamId="team-1" />);
    const pwInput = screen.getByTestId("exp-pw");
    fireEvent.change(pwInput, { target: { value: "short" } });
    fireEvent.change(screen.getByTestId("exp-confirm"), { target: { value: "short" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("export-json"));
    });
    expect(screen.getByTestId("error")).toHaveTextContent("passwordTooShort");
  });

  it("rejects mismatched confirm password", async () => {
    render(<TeamExportPagePanel teamId="team-1" />);
    fireEvent.change(screen.getByTestId("exp-pw"), { target: { value: "longpassword1" } });
    fireEvent.change(screen.getByTestId("exp-confirm"), { target: { value: "different" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("export-json"));
    });
    expect(screen.getByTestId("error")).toHaveTextContent("passwordMismatch");
  });

  // §Sec-2: secret input must NOT leak into rendered DOM on error
  it("does not leak the export password sentinel into the DOM on validation failure", async () => {
    render(<TeamExportPagePanel teamId="team-1" />);
    fireEvent.change(screen.getByTestId("exp-pw"), {
      target: { value: SENTINEL_NOT_A_SECRET_ZJYK },
    });
    fireEvent.change(screen.getByTestId("exp-confirm"), { target: { value: "different" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("export-json"));
    });
    // Error rendered, but sentinel value not in any error message
    expect(screen.getByTestId("error")).toBeInTheDocument();
    // The sentinel only exists inside the input value; it must not appear in
    // any other rendered text node.
    const allText = document.body.textContent ?? "";
    // Input values aren't part of textContent, so the sentinel should be absent.
    expect(allText).not.toContain(SENTINEL_NOT_A_SECRET_ZJYK);
  });

  // D67: a live team entry is read at AAD 1 whatever aadVersion the server
  // reports; an entry that does not open is skipped, not exported.
  it.each([
    ["refuses a no-AAD blob the server labels aadVersion 0", 0, "noaad-blob", 0],
    ["control: exports an aadVersion-1 blob sealed with the entry AAD", 1, "blob", 1],
  ])("%s (strict team entry AAD)", async (_label, aadVersion, ciphertext, exported) => {
    // jsdom has no object URLs; the download step needs both.
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/passwords/e1")) {
        return {
          ok: true,
          json: async () => ({ id: "e1", entryType: "LOGIN", encryptedBlob: ciphertext, blobIv: "iv", blobAuthTag: "tag", aadVersion, itemKeyVersion: 0 }),
        };
      }
      if (url.includes("/passwords")) return { ok: true, json: async () => [{ id: "e1", entryType: "LOGIN" }] };
      return { ok: true, json: async () => [] };
    });
    vi.mocked(decryptData).mockImplementationOnce(aadModelDecrypt(JSON.stringify({ title: "t", password: "p" })));

    render(<TeamExportPagePanel teamId="team-1" />);
    fireEvent.change(screen.getByTestId("exp-pw"), { target: { value: "longpassword1" } });
    fireEvent.change(screen.getByTestId("exp-confirm"), { target: { value: "longpassword1" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("export-json"));
    });

    // The entry AAD at its own ItemKey version (0 here), never chosen by aadVersion.
    expect(vi.mocked(buildTeamEntryAAD)).toHaveBeenCalledWith("team-1", "e1", "blob", 0);
    expect(vi.mocked(buildTeamEntryAAD)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(decryptData)).toHaveBeenCalledWith(expect.objectContaining({ ciphertext }), expect.anything(), "aad");
    expect(vi.mocked(formatExportContent).mock.calls[0]?.[0]).toHaveLength(exported);
  });

  // T8: the blob opens at the blob vaultType and the entry's own ItemKey version.
  it.each([
    ["control: exports a blob sealed at blob / the entry's ItemKey version", "blob", 3, 1],
    ["skips a blob sealed at the overview vaultType", "overview", 3, 0],
    ["skips a blob sealed at another ItemKey version", "blob", 2, 0],
  ] as const)("%s (T8)", async (_label, vaultType, sealedVersion, exported) => {
    const { buildTeamEntryAAD: realBuild } =
      await vi.importActual<typeof import("@/lib/crypto/crypto-aad")>("@/lib/crypto/crypto-aad");
    vi.mocked(buildTeamEntryAAD).mockImplementation(realBuild);
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    mockFetch.mockImplementation(async (url: string) => {
      if (url.endsWith("/passwords/e1")) {
        return {
          ok: true,
          json: async () => ({ id: "e1", entryType: "LOGIN", encryptedBlob: "blob", blobIv: "iv", blobAuthTag: "tag", aadVersion: 1, itemKeyVersion: 3 }),
        };
      }
      if (url.includes("/passwords")) return { ok: true, json: async () => [{ id: "e1", entryType: "LOGIN" }] };
      return { ok: true, json: async () => [] };
    });
    vi.mocked(decryptData).mockImplementationOnce(
      aadGatedDecrypt(realBuild("team-1", "e1", vaultType, sealedVersion), JSON.stringify({ title: "t", password: "p" })),
    );

    render(<TeamExportPagePanel teamId="team-1" />);
    fireEvent.change(screen.getByTestId("exp-pw"), { target: { value: "longpassword1" } });
    fireEvent.change(screen.getByTestId("exp-confirm"), { target: { value: "longpassword1" } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("export-json"));
    });

    expect(vi.mocked(decryptData)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(formatExportContent).mock.calls[0]?.[0]).toHaveLength(exported);
  });

  describe("SSH key entries", () => {
    const OPENSSH_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nstored\n-----END OPENSSH PRIVATE KEY-----";

    async function exportSshContent(
      blobs: Record<string, unknown>[],
      profile: "compatible" | "passwd-sso",
      format: "json" | "csv",
    ): Promise<string> {
      const actual = await vi.importActual<typeof import("@/lib/format/export-format-common")>(
        "@/lib/format/export-format-common",
      );
      vi.mocked(formatExportContent).mockImplementationOnce((entries, format, exportProfile) =>
        actual.formatExportContent(entries, format, exportProfile, actual.TEAM_EXPORT_OPTIONS),
      );
      URL.createObjectURL = vi.fn(() => "blob:x");
      URL.revokeObjectURL = vi.fn();
      mockFetch.mockImplementation(async (url: string) => {
        const m = url.match(/\/passwords\/(e\d)$/);
        if (m) {
          return {
            ok: true,
            json: async () => ({ id: m[1], entryType: "SSH_KEY", encryptedBlob: "blob", blobIv: "iv", blobAuthTag: "tag", aadVersion: 1, itemKeyVersion: 0 }),
          };
        }
        if (url.includes("/passwords")) {
          return { ok: true, json: async () => blobs.map((_, i) => ({ id: `e${i}`, entryType: "SSH_KEY" })) };
        }
        return { ok: true, json: async () => [] };
      });
      for (const blob of blobs) {
        vi.mocked(decryptData).mockImplementationOnce(async () => JSON.stringify(blob));
      }

      render(<TeamExportPagePanel teamId="team-1" />);
      if (profile === "passwd-sso") fireEvent.click(screen.getByTestId("profile-passwd-sso"));
      fireEvent.change(screen.getByTestId("exp-pw"), { target: { value: "longpassword1" } });
      fireEvent.change(screen.getByTestId("exp-confirm"), { target: { value: "longpassword1" } });
      await act(async () => {
        fireEvent.click(screen.getByTestId(`export-${format}`));
      });
      const content = encryptExportMock.mock.calls[0]?.[0];
      expect(content).toBeDefined();
      return content ?? "";
    }

    async function exportSshEntries(
      blobs: Record<string, unknown>[],
      profile: "compatible" | "passwd-sso",
    ) {
      return JSON.parse(await exportSshContent(blobs, profile, "json"));
    }

    const opensshBlob = { title: "ssh", privateKey: OPENSSH_KEY, publicKey: "ssh-ed25519 AAAA", keyType: "ed25519" };
    const ageBlob = { title: "age", privateKey: "AGE-SECRET-KEY-1ABC", publicKey: "age1abc", keyType: "age" };

    it("exports the stored privateKey for a team OpenSSH entry in passwd-sso JSON", async () => {
      const parsed = await exportSshEntries([opensshBlob], "passwd-sso");
      expect(parsed.entries[0].sshKey.privateKey).toBe(OPENSSH_KEY);
    });

    it("exports null privateKey for a team OpenSSH entry in compatible JSON", async () => {
      const parsed = await exportSshEntries([opensshBlob], "compatible");
      expect(parsed.entries[0].sshKey.privateKey).toBeNull();
    });

    it("excludes the age entry from a compatible team export and shows the exportAgeExcluded toast", async () => {
      const parsed = await exportSshEntries([ageBlob, opensshBlob], "compatible");
      expect(parsed.entries.map((e: { name: string }) => e.name)).toEqual(["ssh"]);
      expect(mockToast.warning).toHaveBeenCalledWith('exportAgeExcluded:{"count":"1"}');
      expect(mockToast.warning).not.toHaveBeenCalledWith(expect.stringContaining("exportSkipped"));
    });

    it("counts every excluded age entry in the team exportAgeExcluded toast", async () => {
      const parsed = await exportSshEntries([ageBlob, { ...ageBlob, title: "age 2" }, opensshBlob], "compatible");
      expect(parsed.entries.map((e: { name: string }) => e.name)).toEqual(["ssh"]);
      expect(mockToast.warning).toHaveBeenCalledWith('exportAgeExcluded:{"count":"2"}');
    });

    it("keeps the age entry in a passwd-sso team export and shows no age toast", async () => {
      const parsed = await exportSshEntries([ageBlob, opensshBlob], "passwd-sso");
      expect(parsed.entries.map((e: { name: string }) => e.name)).toEqual(["age", "ssh"]);
      expect(parsed.entries[0].sshKey).toMatchObject({ keyType: "age", privateKey: ageBlob.privateKey });
      expect(mockToast.warning).not.toHaveBeenCalledWith(expect.stringContaining("exportAgeExcluded"));
    });

    it("excludes the age entry from a compatible team CSV export", async () => {
      const csv = await exportSshContent([ageBlob, opensshBlob], "compatible", "csv");
      const [written, format] = vi.mocked(formatExportContent).mock.calls[0] ?? [];
      expect(format).toBe("csv");
      expect((written as { title: string }[]).map((e) => e.title)).toEqual(["ssh"]);
      expect(csv).not.toContain(ageBlob.privateKey);
      expect(mockToast.warning).toHaveBeenCalledWith('exportAgeExcluded:{"count":"1"}');
    });

    it("reports the written entry count in the team audit log", async () => {
      await exportSshEntries([ageBlob, opensshBlob], "compatible");
      const auditCall = mockFetch.mock.calls.find(
        (call) => (call[1] as RequestInit | undefined)?.method === "POST",
      );
      expect(JSON.parse((auditCall?.[1] as RequestInit).body as string).entryCount).toBe(1);
    });
  });

  // §Sec-3: cross-tenant rendering does not crash
  it("renders without crash under cross-tenant context", () => {
    const ctx = mockTeamMismatch({ actorTeamId: "team-a", resourceTeamId: "team-b" });
    expect(ctx.useTeamVault().currentTeamId).not.toBe(ctx.teamId);
    render(<TeamExportPagePanel teamId={ctx.teamId} />);
    expect(screen.getByTestId("export-json")).toBeInTheDocument();
  });
});
