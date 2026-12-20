// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { API_PATH } from "@/lib/constants";

const { mockFetchApi } = vi.hoisted(() => ({ mockFetchApi: vi.fn() }));

vi.mock("@/lib/url-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/url-helpers")>()),
  fetchApi: mockFetchApi,
}));

import { tenantTeamOptionLabel, useTenantTeamOptions } from "./use-tenant-team-options";

const OPS = { id: "team-1", name: "Ops", slug: "ops" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe("useTenantTeamOptions", () => {
  beforeEach(() => {
    mockFetchApi.mockReset();
  });

  it("loads the tenant's teams from the tenant teams endpoint", async () => {
    mockFetchApi.mockImplementation(async () => json([OPS]));
    const { result } = renderHook(() => useTenantTeamOptions());

    await waitFor(() => expect(result.current.teams).toEqual([OPS]));
    expect(result.current.loadFailed).toBe(false);
    expect(mockFetchApi).toHaveBeenCalledWith(API_PATH.TENANT_TEAMS);
  });

  it("drops elements that are not team options", async () => {
    mockFetchApi.mockImplementation(async () => json([OPS, { id: "team-2", name: "No slug" }, null]));
    const { result } = renderHook(() => useTenantTeamOptions());

    await waitFor(() => expect(result.current.teams).toEqual([OPS]));
  });

  it.each([
    ["a non-ok response", async () => json({ error: "FORBIDDEN" }, 403)],
    ["a non-array body", async () => json({ teams: [OPS] })],
    ["a network error", async () => { throw new TypeError("network"); }],
  ])("reports a failed load on %s", async (_case, impl) => {
    mockFetchApi.mockImplementation(impl);
    const { result } = renderHook(() => useTenantTeamOptions());

    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.teams).toEqual([]);
  });
});

describe("useTenantTeamOptions reload", () => {
  beforeEach(() => {
    mockFetchApi.mockReset();
  });

  it("refetches the teams and clears an earlier failure", async () => {
    mockFetchApi.mockImplementationOnce(async () => json({}, 500));
    const { result } = renderHook(() => useTenantTeamOptions());
    await waitFor(() => expect(result.current.loadFailed).toBe(true));

    mockFetchApi.mockImplementationOnce(async () => json([OPS]));
    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.teams).toEqual([OPS]);
    expect(result.current.loadFailed).toBe(false);
  });
});

describe("useTenantTeamOptions failed reload and overlapping loads", () => {
  beforeEach(() => {
    mockFetchApi.mockReset();
  });

  it("drops the earlier list when a reload fails", async () => {
    mockFetchApi.mockImplementationOnce(async () => json([OPS]));
    const { result } = renderHook(() => useTenantTeamOptions());
    await waitFor(() => expect(result.current.teams).toEqual([OPS]));

    mockFetchApi.mockImplementationOnce(async () => json({}, 500));
    await act(async () => {
      await result.current.reload();
    });

    expect(result.current.loadFailed).toBe(true);
    expect(result.current.teams).toEqual([]);
  });

  it("applies only the latest load when an older one answers last", async () => {
    let answerMount: (r: Response) => void = () => {};
    mockFetchApi.mockImplementationOnce(() => new Promise<Response>((resolve) => { answerMount = resolve; }));
    const { result } = renderHook(() => useTenantTeamOptions());

    const PAY = { id: "team-2", name: "Payments", slug: "payments" };
    mockFetchApi.mockImplementationOnce(async () => json([PAY]));
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.teams).toEqual([PAY]);

    await act(async () => {
      answerMount(json([OPS]));
    });
    expect(result.current.teams).toEqual([PAY]);
  });
});

describe("tenantTeamOptionLabel", () => {
  it("labels a team by name and slug", () => {
    expect(tenantTeamOptionLabel(OPS)).toBe("Ops (ops)");
  });
});

describe("useTenantTeamOptions disabled", () => {
  beforeEach(() => {
    mockFetchApi.mockReset();
  });

  it("fetches nothing on mount or on reload when not enabled", async () => {
    mockFetchApi.mockImplementation(async () => json([OPS]));
    const { result } = renderHook(() => useTenantTeamOptions({ enabled: false }));

    await act(async () => {
      await result.current.reload();
    });

    expect(mockFetchApi).not.toHaveBeenCalled();
    expect(result.current.teams).toEqual([]);
    expect(result.current.loadFailed).toBe(false);
  });
});
