// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

// ── Hoisted mocks ──────────────────────────────────────────
const { mockSetup, mockGetStrength, mockPush } = vi.hoisted(() => ({
  mockSetup: vi.fn(),
  mockGetStrength: vi.fn(),
  mockPush: vi.fn(),
}));

const { mockCanUsePasskeyRecovery, mockReauthenticateWithPasskey } = vi.hoisted(() => ({
  mockCanUsePasskeyRecovery: vi.fn(),
  mockReauthenticateWithPasskey: vi.fn(),
}));

import "@/__tests__/helpers/passkey-reauth-mocks";

vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: mockCanUsePasskeyRecovery,
}));

vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: mockReauthenticateWithPasskey,
}));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("@/lib/vault/vault-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vault/vault-context")>()),
  useVault: () => ({ setup: mockSetup }),
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  Link: "a",
}));

vi.mock("@/lib/ui/ime-guard", () => ({
  preventIMESubmit: vi.fn(),
}));

// Stub UI components to keep rendering lightweight
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...rest }: React.ComponentProps<"button">) => (
    <button {...rest}>{children}</button>
  ),
}));
vi.mock("@/components/ui/input", () => ({
  Input: (props: React.ComponentProps<"input">) => <input {...props} />,
}));
vi.mock("@/components/ui/label", () => ({
  Label: ({ children, htmlFor }: { children: React.ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
}));
vi.mock("@/components/ui/card", () => ({
  Card: ({ children, ...rest }: React.ComponentProps<"div">) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  CardHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

vi.mock("./passphrase-strength", () => ({
  getStrength: mockGetStrength,
  STRENGTH_COLORS: [] as string[],
}));

vi.mock("@/lib/validations", () => ({
  PASSPHRASE_MIN_LENGTH: 12,
}));

import { VaultSetupWizard } from "./vault-setup-wizard";
import { VaultUnlockError, VAULT_UNLOCK_INTERRUPTED, VAULT_SETUP_OUTCOME_UNKNOWN } from "@/lib/vault/vault-context";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { SessionChangedError } from "@/lib/url-helpers";
import { StepUpRequiredError } from "@/lib/http/handle-step-up-error";

// ── Tests ───────────────────────────────────────────────────

describe("VaultSetupWizard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStrength.mockReturnValue({ level: 0, labelKey: null });
  });

  it("renders info banner with contextMessage when provided", () => {
    const message = "You need to set up your vault to accept the invitation.";

    render(<VaultSetupWizard contextMessage={message} />);

    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it("does not render info banner when contextMessage is not provided", () => {
    render(<VaultSetupWizard />);

    // The info banner wraps contextMessage in a <p>; no extra paragraph outside the form
    // The blue info box is only rendered when contextMessage is truthy
    // Verify the setup title is shown but no context message banner
    expect(screen.getByText("setupTitle")).toBeInTheDocument();
    // No element with info banner content
    const allParagraphs = screen.queryAllByRole("paragraph");
    expect(allParagraphs.every(el => !el.closest(".border-blue-500\\/30"))).toBe(true);
  });

  it("does not render info banner when contextMessage is an empty string", () => {
    const { container } = render(<VaultSetupWizard contextMessage="" />);

    // The conditional is `{contextMessage && ...}`, empty string is falsy
    expect(container.querySelector(".border-blue-500\\/30")).toBeNull();
  });

  it("renders the setup form regardless of contextMessage", () => {
    render(<VaultSetupWizard contextMessage="some context" />);

    // Form elements should always be present
    expect(screen.getByLabelText("passphrase")).toBeInTheDocument();
    expect(screen.getByLabelText("confirmPassphrase")).toBeInTheDocument();
    expect(screen.getByText("setupButton")).toBeInTheDocument();
  });
});

const VALID_PASSPHRASE = "correct horse battery";

function typeInto(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("VaultSetupWizard form behavior", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStrength.mockReturnValue({ level: 0, labelKey: null });
  });

  it("shows the min-length hint while the passphrase is shorter than the minimum", () => {
    render(<VaultSetupWizard />);
    typeInto("passphrase", "short");

    expect(screen.getByText("passphraseMinLength")).toBeInTheDocument();
  });

  it("hides the min-length hint once the passphrase reaches the minimum", () => {
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);

    expect(screen.queryByText("passphraseMinLength")).toBeNull();
  });

  it("shows the strength label returned for the typed passphrase", () => {
    mockGetStrength.mockReturnValue({ level: 3, labelKey: "strengthStrong" });
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);

    expect(mockGetStrength).toHaveBeenLastCalledWith(VALID_PASSPHRASE);
    expect(screen.getByText("strengthStrong")).toBeInTheDocument();
  });

  it("shows the mismatch hint when the confirmation differs", () => {
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", `${VALID_PASSPHRASE}x`);

    expect(screen.getByText("passphraseMismatch")).toBeInTheDocument();
    expect(screen.getByText("setupButton")).toBeDisabled();
  });

  it("keeps submit disabled for a matching passphrase below the minimum length", () => {
    render(<VaultSetupWizard />);
    typeInto("passphrase", "short");
    typeInto("confirmPassphrase", "short");

    expect(screen.getByText("setupButton")).toBeDisabled();
  });

  it("calls setup with the passphrase when a valid matching pair is submitted", async () => {
    mockSetup.mockResolvedValue(undefined);
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);

    fireEvent.click(screen.getByText("setupButton"));

    await waitFor(() => expect(mockSetup).toHaveBeenCalledWith(VALID_PASSPHRASE));
    expect(screen.queryByText("setupError")).toBeNull();
  });

  it("does not call setup when the form is submitted with an invalid pair", () => {
    const { container } = render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", "different passphrase");

    const form = container.querySelector("form");
    if (!form) throw new Error("form not rendered");
    fireEvent.submit(form);

    expect(mockSetup).not.toHaveBeenCalled();
  });

  it("shows the setup error when setup rejects", async () => {
    mockSetup.mockRejectedValue(new Error("boom"));
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);

    fireEvent.click(screen.getByText("setupButton"));

    expect(await screen.findByText("setupError")).toBeInTheDocument();
    expect(screen.queryByText("sessionExpired")).toBeNull();
    expect(screen.getByText("setupButton")).not.toBeDisabled();
  });

  // A refused or ended session cannot be retried from the form: setup throws
  // UNAUTHORIZED and the wizard routes to sign-in, as the lock screen does.
  it("shows the session-expired screen and routes to sign-in when setup throws UNAUTHORIZED", async () => {
    mockSetup.mockRejectedValue(new VaultUnlockError(API_ERROR.UNAUTHORIZED));
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);

    fireEvent.click(screen.getByText("setupButton"));

    expect(await screen.findByText("sessionExpired")).toBeInTheDocument();
    expect(screen.queryByText("setupError")).toBeNull();
    expect(screen.queryByLabelText("passphrase")).toBeNull();
    fireEvent.click(screen.getByText("goToSignIn"));
    expect(mockPush).toHaveBeenCalledWith("/auth/signin");
  });

  it("shows the setup error, not the session-expired screen, for another unlock error code", async () => {
    mockSetup.mockRejectedValue(new VaultUnlockError(VAULT_UNLOCK_INTERRUPTED));
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);

    fireEvent.click(screen.getByText("setupButton"));

    expect(await screen.findByText("setupError")).toBeInTheDocument();
    expect(screen.queryByText("sessionExpired")).toBeNull();
  });

  // The vault may now exist with the passphrase just entered: a retry with
  // another one would leave this one in effect.
  it("says the setup may have completed, not that it failed, when its outcome is unknown", async () => {
    mockSetup.mockRejectedValue(new VaultUnlockError(VAULT_SETUP_OUTCOME_UNKNOWN));
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);

    fireEvent.click(screen.getByText("setupButton"));

    expect(await screen.findByText("setupOutcomeUnknown")).toBeInTheDocument();
    expect(screen.queryByText("setupError")).toBeNull();
    expect(screen.getByText("setupButton")).not.toBeDisabled();
  });

  it("says the session changed, not that setup failed, when setup is refused for a changed session", async () => {
    mockSetup.mockRejectedValue(new SessionChangedError());
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);

    fireEvent.click(screen.getByText("setupButton"));

    expect(await screen.findByText("sessionChanged")).toBeInTheDocument();
    expect(screen.queryByText("setupError")).toBeNull();
    expect(screen.queryByText("setupOutcomeUnknown")).toBeNull();
  });

  it("toggles the passphrase input between hidden and visible", () => {
    render(<VaultSetupWizard />);
    const input = screen.getByLabelText("passphrase");
    expect(input).toHaveAttribute("type", "password");

    const toggle = input.parentElement?.querySelector("button");
    if (!toggle) throw new Error("toggle not rendered");
    fireEvent.click(toggle);

    expect(input).toHaveAttribute("type", "text");
  });
});

describe("VaultSetupWizard step-up", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSetup.mockReset();
    mockGetStrength.mockReturnValue({ level: 0, labelKey: null });
    mockReauthenticateWithPasskey.mockResolvedValue({ ok: true });
  });

  function submit() {
    render(<VaultSetupWizard />);
    typeInto("passphrase", VALID_PASSPHRASE);
    typeInto("confirmPassphrase", VALID_PASSPHRASE);
    fireEvent.click(screen.getByText("setupButton"));
  }

  it("runs setup again with the same passphrase after a passkey reauth", async () => {
    mockCanUsePasskeyRecovery.mockResolvedValue(true);
    mockSetup.mockRejectedValueOnce(new StepUpRequiredError()).mockResolvedValueOnce(undefined);
    submit();
    fireEvent.click(await screen.findByTestId("passkey-reauth-action"));

    await waitFor(() => expect(mockSetup).toHaveBeenCalledTimes(2));
    expect(mockSetup.mock.calls).toEqual([[VALID_PASSPHRASE], [VALID_PASSPHRASE]]);
    expect(screen.queryByText("setupError")).toBeNull();
  });

  it("locks both inputs while setup runs, so a replay sends what was confirmed", async () => {
    let refuse: (reason: Error) => void = () => {};
    mockCanUsePasskeyRecovery.mockResolvedValue(false);
    mockSetup.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    submit();

    expect(screen.getByLabelText("passphrase")).toBeDisabled();
    expect(screen.getByLabelText("confirmPassphrase")).toBeDisabled();
    refuse(new StepUpRequiredError());
    await waitFor(() => expect(screen.getByLabelText("passphrase")).toBeEnabled());
    expect(screen.getByLabelText("confirmPassphrase")).toBeEnabled();
  });

  it("does not replay a passphrase that no longer matches its confirmation", async () => {
    mockCanUsePasskeyRecovery.mockResolvedValue(true);
    mockSetup.mockRejectedValueOnce(new StepUpRequiredError());
    submit();
    const verify = await screen.findByTestId("passkey-reauth-action");
    typeInto("passphrase", `${VALID_PASSPHRASE}x`);
    await act(async () => {
      fireEvent.click(verify);
    });

    expect(mockReauthenticateWithPasskey).toHaveBeenCalledTimes(1);
    expect(mockSetup).toHaveBeenCalledTimes(1);
  });

  it("asks for a fresh sign-in when no passkey is available", async () => {
    mockCanUsePasskeyRecovery.mockResolvedValue(false);
    mockSetup.mockRejectedValueOnce(new StepUpRequiredError());
    submit();

    expect(await screen.findByTestId("recent-session-dialog")).toBeInTheDocument();
    expect(mockSetup).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("setupError")).toBeNull();
    expect(screen.getByText("setupButton")).toBeEnabled();
  });
});
