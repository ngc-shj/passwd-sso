// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key,
}));
vi.mock("@/lib/url-helpers", () => ({ fetchApi: (...a: unknown[]) => mockFetch(...a) }));

import { SaLiveGrantsNotice } from "./sa-live-grants-notice";

const grants = (statuses: string[]) =>
  new Response(JSON.stringify({ grants: statuses.map((status) => ({ status })) }), { status: 200 });

describe("SaLiveGrantsNotice", () => {
  beforeEach(() => vi.clearAllMocks());

  it("counts only live grants and says rotation alone does not invalidate them", async () => {
    mockFetch.mockResolvedValue(grants(["live", "live", "invalidated", "paused"]));
    render(<SaLiveGrantsNotice teamId="t1" context="rotation" />);
    expect(await screen.findByTestId("sa-live-grants-notice")).toHaveTextContent(
      'saGrantLiveNotice:{"count":2}',
    );
  });

  it("uses the removal copy in the member-removal flow", async () => {
    mockFetch.mockResolvedValue(grants(["live"]));
    render(<SaLiveGrantsNotice teamId="t1" context="removal" />);
    expect(await screen.findByTestId("sa-live-grants-notice")).toHaveTextContent(
      "saGrantLiveNoticeRemoval",
    );
  });

  it("renders nothing without live grants or when the read fails", async () => {
    mockFetch.mockResolvedValueOnce(grants(["invalidated"]));
    const { container, rerender } = render(<SaLiveGrantsNotice teamId="t1" context="rotation" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(container).toBeEmptyDOMElement();

    mockFetch.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    rerender(<SaLiveGrantsNotice teamId="t2" context="rotation" />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });
});
