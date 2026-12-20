// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import {
  JIT_TOKEN_TTL_MIN,
  JIT_TOKEN_TTL_MAX,
} from "@/lib/validations/common";

const { mockFetch, mockToast, mockCanUsePasskeyRecovery, mockReauthenticateWithPasskey } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
  mockToast: { success: vi.fn(), error: vi.fn() },
  mockCanUsePasskeyRecovery: vi.fn(),
  mockReauthenticateWithPasskey: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useTranslations: () =>
    (key: string, params?: Record<string, string | number>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  useLocale: () => "en",
}));

vi.mock("sonner", () => ({ toast: mockToast }));

vi.mock("@/lib/url-helpers", () => ({
  fetchApi: (...args: unknown[]) => mockFetch(...args),
}));

import "@/__tests__/helpers/passkey-reauth-mocks";

vi.mock("@/lib/auth/webauthn/can-use-passkey-recovery", () => ({
  canUsePasskeyRecovery: mockCanUsePasskeyRecovery,
}));

vi.mock("@/lib/auth/webauthn/passkey-reauth-client", () => ({
  reauthenticateWithPasskey: mockReauthenticateWithPasskey,
}));

import { TenantTokenPolicyCard } from "./tenant-token-policy-card";

function setupGet(data: Record<string, unknown>) {
  mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
    if (!init || init.method === undefined || init.method === "GET") {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(data),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({}),
    });
  });
}

describe("TenantTokenPolicyCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCanUsePasskeyRecovery.mockResolvedValue(false);
  });

  it("disables save button when no changes (R26)", async () => {
    setupGet({
      saTokenMaxExpiryDays: null,
      jitTokenDefaultTtlSec: null,
      jitTokenMaxTtlSec: null,
    });
    render(<TenantTokenPolicyCard />);
    const save = await screen.findByRole("button", {
      name: "tokenPolicySave",
    });
    expect(save).toBeDisabled();
  });

  it("R23: blur clamps JIT default TTL above MAX down to MAX", async () => {
    setupGet({
      saTokenMaxExpiryDays: null,
      jitTokenDefaultTtlSec: 3600,
      jitTokenMaxTtlSec: null,
    });
    render(<TenantTokenPolicyCard />);
    await screen.findByRole("button", { name: "tokenPolicySave" });
    const input = document.getElementById(
      "jit-token-default-ttl",
    ) as HTMLInputElement;
    fireEvent.change(input, {
      target: { value: String(JIT_TOKEN_TTL_MAX + 100) },
    });
    expect(input.value).toBe(String(JIT_TOKEN_TTL_MAX + 100));
    fireEvent.blur(input);
    await waitFor(() => {
      expect(input.value).toBe(String(JIT_TOKEN_TTL_MAX));
    });
  });

  it("R23: blur clamps JIT default TTL below MIN up to MIN", async () => {
    setupGet({
      saTokenMaxExpiryDays: null,
      jitTokenDefaultTtlSec: 3600,
      jitTokenMaxTtlSec: null,
    });
    render(<TenantTokenPolicyCard />);
    await screen.findByRole("button", { name: "tokenPolicySave" });
    const input = document.getElementById(
      "jit-token-default-ttl",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.blur(input);
    await waitFor(() => {
      expect(input.value).toBe(String(JIT_TOKEN_TTL_MIN));
    });
  });

  it("rejects when JIT default exceeds JIT max with cross-field validation error", async () => {
    setupGet({
      saTokenMaxExpiryDays: null,
      jitTokenDefaultTtlSec: 3600,
      jitTokenMaxTtlSec: 7200,
    });
    render(<TenantTokenPolicyCard />);
    const save = await screen.findByRole("button", {
      name: "tokenPolicySave",
    });
    const def = document.getElementById(
      "jit-token-default-ttl",
    ) as HTMLInputElement;
    fireEvent.change(def, { target: { value: "9000" } });
    fireEvent.click(save);
    await waitFor(() => {
      expect(
        screen.getByText("jitTokenDefaultExceedsMax"),
      ).toBeInTheDocument();
    });
  });

  it("shows the recent-session dialog on a SESSION_STEP_UP_REQUIRED save denial, without a generic error toast", async () => {
    mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
      if (!init || init.method === undefined || init.method === "GET") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              saTokenMaxExpiryDays: null,
              jitTokenDefaultTtlSec: null,
              jitTokenMaxTtlSec: null,
            }),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 403,
        json: () => Promise.resolve({ error: "SESSION_STEP_UP_REQUIRED" }),
      });
    });
    render(<TenantTokenPolicyCard />);
    const save = await screen.findByRole("button", {
      name: "tokenPolicySave",
    });

    // No `await` between the toggle and the save click: the revealed field
    // renders synchronously off the same state update, and yielding here
    // would let the test's unstable-`t` mock retrigger fetchPolicy's
    // `useEffect` (its useCallback deps include `t`) and clobber the toggle
    // before save fires — a mock-only race (real next-intl memoizes `t`).
    fireEvent.click(screen.getByLabelText("saTokenMaxExpiryEnabled"));
    const daysInput = screen.getByLabelText("saTokenMaxExpiryDays");
    fireEvent.change(daysInput, { target: { value: "365" } });
    fireEvent.click(save);

    expect(await screen.findByTestId("recent-session-dialog")).toBeInTheDocument();
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  describe("team service-account management switch", () => {
    const patches = () =>
      mockFetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === "PATCH");

    it("reflects the loaded policy and states what stays available when off", async () => {
      setupGet({ allowTeamServiceAccountManagement: true });
      render(<TenantTokenPolicyCard />);
      const toggle = await screen.findByLabelText("allowTeamServiceAccountManagement");
      expect(toggle).toHaveAttribute("aria-checked", "true");
      expect(screen.getByText("allowTeamServiceAccountManagementOffNote")).toBeInTheDocument();
    });

    it("defaults to off when the policy omits it", async () => {
      setupGet({});
      render(<TenantTokenPolicyCard />);
      const toggle = await screen.findByLabelText("allowTeamServiceAccountManagement");
      expect(toggle).toHaveAttribute("aria-checked", "false");
    });

    it("sends the switched value in the policy PATCH", async () => {
      setupGet({ allowTeamServiceAccountManagement: false });
      render(<TenantTokenPolicyCard />);
      const save = await screen.findByRole("button", { name: "tokenPolicySave" });
      // No await between the toggle and the save: see the step-up test above.
      fireEvent.click(screen.getByLabelText("allowTeamServiceAccountManagement"));
      fireEvent.click(save);

      await waitFor(() => expect(patches()).toHaveLength(1));
      const body = JSON.parse(String((patches()[0][1] as RequestInit).body));
      expect(body.allowTeamServiceAccountManagement).toBe(true);
    });
  });
});
