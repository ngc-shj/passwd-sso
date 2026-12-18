// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));

vi.mock("../entry/attachment-section", () => ({
  // Surface readOnly so C4 can assert attachments stay editable when only the
  // body-footer Edit button is suppressed.
  AttachmentSection: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-testid="attachment-section" data-readonly={String(!!readOnly)} />
  ),
}));

vi.mock("@/components/team/forms/team-attachment-section", () => ({
  TeamAttachmentSection: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-testid="team-attachment-section" data-readonly={String(!!readOnly)} />
  ),
}));

vi.mock("@/components/team/security/machine-access-panel", () => ({
  MachineAccessPanel: ({ teamId, entryId }: { teamId: string; entryId: string }) => (
    <div data-testid="machine-access-panel">{teamId}/{entryId}</div>
  ),
}));

vi.mock("../entry/entry-history-section", () => ({
  EntryHistorySection: ({ canRestore }: { canRestore?: boolean }) => (
    <div data-testid="history-section" data-can-restore={String(canRestore)} />
  ),
}));

vi.mock("@/lib/url-helpers", () => ({
  fetchApi: vi.fn().mockResolvedValue({ ok: true, json: async () => [] }),
}));

vi.mock("@/hooks/vault/use-reprompt", () => ({
  useReprompt: () => ({
    requireVerification: (_id: string, _r: boolean, cb: () => void) => cb(),
    createGuardedGetter:
      (_id: string, _r: boolean, getter: () => string) => () =>
        Promise.resolve(getter()),
    repromptDialog: null,
  }),
}));

vi.mock("./sections/ssh-key-section", () => ({
  SshKeySection: () => <div data-testid="ssh-section" />,
}));

vi.mock("./sections/bank-account-section", () => ({
  BankAccountSection: () => <div data-testid="bank-section" />,
}));

vi.mock("./sections/software-license-section", () => ({
  SoftwareLicenseSection: () => <div data-testid="software-section" />,
}));

vi.mock("./sections/passkey-section", () => ({
  PasskeySection: () => <div data-testid="passkey-section" />,
}));

vi.mock("./sections/identity-section", () => ({
  IdentitySection: () => <div data-testid="identity-section" />,
}));

vi.mock("./sections/credit-card-section", () => ({
  CreditCardSection: () => <div data-testid="credit-card-section" />,
}));

vi.mock("./sections/secure-note-section", () => ({
  SecureNoteSection: () => <div data-testid="secure-note-section" />,
}));

vi.mock("./sections/login-section", () => ({
  LoginSection: () => <div data-testid="login-section" />,
}));

import { PasswordDetailInline } from "./password-detail-inline";
import type { InlineDetailData } from "@/types/entry";
import { ENTRY_TYPE } from "@/lib/constants";

const baseData: InlineDetailData = {
  id: "e1",
  requireReprompt: false,
  password: "",
  url: null,
  urlHost: null,
  notes: null,
  customFields: [],
  passwordHistory: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
};

describe("PasswordDetailInline", () => {
  it("renders LoginSection by default for LOGIN entry type", () => {
    render(<PasswordDetailInline data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }} />);
    expect(screen.getByTestId("login-section")).toBeInTheDocument();
  });

  it("renders SecureNoteSection for SECURE_NOTE entry type", () => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.SECURE_NOTE }}
      />,
    );
    expect(screen.getByTestId("secure-note-section")).toBeInTheDocument();
  });

  it("renders CreditCardSection for CREDIT_CARD entry type", () => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.CREDIT_CARD }}
      />,
    );
    expect(screen.getByTestId("credit-card-section")).toBeInTheDocument();
  });

  it("renders SshKeySection for SSH_KEY entry type", () => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.SSH_KEY }}
      />,
    );
    expect(screen.getByTestId("ssh-section")).toBeInTheDocument();
  });

  it("hides history and attachments when readOnly is true", () => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }}
        readOnly={true}
      />,
    );
    expect(screen.queryByTestId("history-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("attachment-section")).not.toBeInTheDocument();
  });

  it.each([
    ["without onEdit (not the user's entry to write)", undefined, "false", "true"],
    ["with onEdit", () => {}, "true", "false"],
  ])("team entry %s: history restore and attachment upload follow it (#1014)", (_label, onEdit, canRestore, attachmentsReadOnly) => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }}
        teamId="team-1"
        onEdit={onEdit}
      />,
    );
    expect(screen.getByTestId("history-section")).toHaveAttribute("data-can-restore", canRestore);
    expect(screen.getByTestId("team-attachment-section")).toHaveAttribute("data-readonly", attachmentsReadOnly);
  });

  it("shows the Edit button only when onEdit is provided", async () => {
    const onEdit = vi.fn();
    const user = userEvent.setup();

    const { rerender } = render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }}
      />,
    );
    expect(screen.queryByRole("button", { name: /edit/i })).not.toBeInTheDocument();

    rerender(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }}
        onEdit={onEdit}
      />,
    );

    const editBtn = screen.getByRole("button", { name: /edit/i });
    await user.click(editBtn);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  // ── C4: 3-pane suppresses the body-footer Edit button (header owns it) but keeps
  // onEdit flowing so attachments/history stay editable (INV-C4.2). ──────────────
  it("C4: showEditButton={false} hides the footer Edit but keeps attachments editable", () => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }}
        onEdit={vi.fn()}
        showEditButton={false}
      />,
    );
    // Footer Edit button suppressed (Edit lives in the pane header).
    expect(screen.queryByRole("button", { name: /edit/i })).not.toBeInTheDocument();
    // onEdit still flows → attachments remain editable (not read-only).
    expect(screen.getByTestId("attachment-section")).toHaveAttribute("data-readonly", "false");
  });

  it("renders TeamAttachmentSection when teamId is provided", () => {
    render(
      <PasswordDetailInline
        data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }}
        teamId="team-1"
      />,
    );
    expect(screen.getByTestId("team-attachment-section")).toBeInTheDocument();
    expect(screen.queryByTestId("attachment-section")).not.toBeInTheDocument();
  });

  it("renders the machine-access panel for a team entry only, never read-only or personal", () => {
    const { rerender } = render(
      <PasswordDetailInline data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }} teamId="team-1" />,
    );
    expect(screen.getByTestId("machine-access-panel")).toHaveTextContent(`team-1/${baseData.id}`);

    rerender(
      <PasswordDetailInline data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }} teamId="team-1" readOnly />,
    );
    expect(screen.queryByTestId("machine-access-panel")).not.toBeInTheDocument();

    rerender(<PasswordDetailInline data={{ ...baseData, entryType: ENTRY_TYPE.LOGIN }} />);
    expect(screen.queryByTestId("machine-access-panel")).not.toBeInTheDocument();
  });
});
