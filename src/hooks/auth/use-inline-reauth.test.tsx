// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const { mockCanUsePasskeyRecovery, mockReauthenticateWithPasskey, mockToastError } =
  vi.hoisted(() => ({
    mockCanUsePasskeyRecovery: vi.fn(),
    mockReauthenticateWithPasskey: vi.fn(),
    mockToastError: vi.fn(),
  }));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("sonner", () => ({
  toast: { error: mockToastError },
}));

vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: mockCanUsePasskeyRecovery,
}));

vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: mockReauthenticateWithPasskey,
}));

import { useInlineReauth } from "./use-inline-reauth";

// Minimal harness: a button per scenario that calls triggerOnStaleError with a
// retry arg, plus the passkey dialog's onAction (the reauth confirm) wired to a
// button so the test can drive the WebAuthn success path.
function Harness({ onSuccess }: { onSuccess: (arg: string) => Promise<void> }) {
  const reauth = useInlineReauth<string>(onSuccess);
  return (
    <div>
      <button onClick={() => void reauth.triggerOnStaleError("target-A")}>trigger-A</button>
      <button onClick={() => void reauth.triggerOnStaleError("target-B")}>trigger-B</button>
      <button onClick={() => void reauth.reauthDialogProps.onAction()}>confirm</button>
      <button onClick={() => reauth.reauthDialogProps.onOpenChange(false)}>dismiss</button>
      <span data-testid="reauth-open">{String(reauth.reauthDialogProps.open)}</span>
      <span data-testid="recent-session-open">
        {String(reauth.recentSessionDialogProps.open)}
      </span>
      <span data-testid="reauth-error">{reauth.reauthDialogProps.errorMessage ?? ""}</span>
    </div>
  );
}

describe("useInlineReauth retry argument", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Passkey path so onAction drives the reauth ceremony.
    mockCanUsePasskeyRecovery.mockResolvedValue(true);
    mockReauthenticateWithPasskey.mockResolvedValue({ ok: true });
  });

  it("replays onSuccess with the exact arg passed to triggerOnStaleError", async () => {
    const onSuccess = vi.fn(async () => {});
    render(<Harness onSuccess={onSuccess} />);

    fireEvent.click(screen.getByText("trigger-A"));
    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    });

    fireEvent.click(screen.getByText("confirm"));
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledWith("target-A");
    });
  });

  it("uses the latest arg when triggerOnStaleError is re-invoked before confirm", async () => {
    const onSuccess = vi.fn(async () => {});
    render(<Harness onSuccess={onSuccess} />);

    fireEvent.click(screen.getByText("trigger-A"));
    fireEvent.click(screen.getByText("trigger-B"));
    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    });

    fireEvent.click(screen.getByText("confirm"));
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledWith("target-B");
    });
  });

  it("clears the retry arg on dialog dismissal (no stale replay)", async () => {
    const onSuccess = vi.fn(async () => {});
    render(<Harness onSuccess={onSuccess} />);

    fireEvent.click(screen.getByText("trigger-A"));
    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    });

    // Dismiss, then a fresh confirm must not replay the cleared target.
    fireEvent.click(screen.getByText("dismiss"));
    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() => {
      expect(mockReauthenticateWithPasskey).toHaveBeenCalled();
    });
    // onSuccess fires with the cleared arg (undefined), never the stale "target-A".
    expect(onSuccess).not.toHaveBeenCalledWith("target-A");
  });
});

describe("useInlineReauth reauth failure mapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanUsePasskeyRecovery.mockResolvedValue(true);
  });

  async function openReauthDialog(onSuccess: (arg: string) => Promise<void>) {
    render(<Harness onSuccess={onSuccess} />);
    fireEvent.click(screen.getByText("trigger-A"));
    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    });
  }

  it("routes PASSKEY_REAUTH_UNAVAILABLE to the recent-session dialog", async () => {
    mockReauthenticateWithPasskey.mockResolvedValue({
      ok: false,
      error: "PASSKEY_REAUTH_UNAVAILABLE",
    });
    const onSuccess = vi.fn(async () => {});
    await openReauthDialog(onSuccess);

    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("recent-session-open")).toHaveTextContent("true");
    expect(mockToastError).toHaveBeenCalledWith("reauthUnavailable");
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("routes an expired session (UNAUTHORIZED) to the recent-session dialog", async () => {
    mockReauthenticateWithPasskey.mockResolvedValue({
      ok: false,
      error: "UNAUTHORIZED",
    });
    const onSuccess = vi.fn(async () => {});
    await openReauthDialog(onSuccess);

    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("recent-session-open")).toHaveTextContent("true");
    expect(mockToastError).toHaveBeenCalledWith("reauthSessionExpired");
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("routes PASSKEY_REAUTH_CREDENTIAL_MISMATCH to the recent-session dialog", async () => {
    mockReauthenticateWithPasskey.mockResolvedValue({
      ok: false,
      error: "PASSKEY_REAUTH_CREDENTIAL_MISMATCH",
    });
    const onSuccess = vi.fn(async () => {});
    await openReauthDialog(onSuccess);

    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("recent-session-open")).toHaveTextContent("true");
    expect(mockToastError).toHaveBeenCalledWith("reauthCredentialMismatch");
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("keeps the ceremony dialog open and shows reauthCancelled on cancellation", async () => {
    mockReauthenticateWithPasskey.mockResolvedValue({
      ok: false,
      error: "AUTHENTICATION_CANCELLED",
    });
    const onSuccess = vi.fn(async () => {});
    await openReauthDialog(onSuccess);

    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("reauth-error")).toHaveTextContent("reauthCancelled");
    });
    expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    expect(screen.getByTestId("recent-session-open")).toHaveTextContent("false");
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it("keeps the ceremony dialog open and shows reauthFailed on a generic failure", async () => {
    mockReauthenticateWithPasskey.mockResolvedValue({
      ok: false,
      error: "PASSKEY_REAUTH_FAILED",
    });
    const onSuccess = vi.fn(async () => {});
    await openReauthDialog(onSuccess);

    fireEvent.click(screen.getByText("confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("reauth-error")).toHaveTextContent("reauthFailed");
    });
    expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    expect(screen.getByTestId("recent-session-open")).toHaveTextContent("false");
    expect(mockToastError).not.toHaveBeenCalled();
  });
});

describe("useInlineReauth replay after the caller changed during the ceremony", () => {
  let finish: (result: { ok: true }) => void;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCanUsePasskeyRecovery.mockResolvedValue(true);
    mockReauthenticateWithPasskey.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
  });

  async function startCeremony(onSuccess: (arg: string) => Promise<void>) {
    const utils = render(<Harness onSuccess={onSuccess} />);
    fireEvent.click(screen.getByText("trigger-A"));
    await waitFor(() => {
      expect(screen.getByTestId("reauth-open")).toHaveTextContent("true");
    });
    fireEvent.click(screen.getByText("confirm"));
    return utils;
  }

  it("replays nothing once the component has unmounted", async () => {
    const onSuccess = vi.fn(async () => {});
    const { unmount } = await startCeremony(onSuccess);
    unmount();
    await act(async () => finish({ ok: true }));
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("replays through the handler of the latest render", async () => {
    const before = vi.fn(async () => {});
    const after = vi.fn(async () => {});
    const { rerender } = await startCeremony(before);
    rerender(<Harness onSuccess={after} />);
    await act(async () => finish({ ok: true }));
    expect(after).toHaveBeenCalledWith("target-A");
    expect(before).not.toHaveBeenCalled();
  });
});
