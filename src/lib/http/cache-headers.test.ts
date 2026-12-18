import { describe, it, expect } from "vitest";
import { withNoStore } from "./cache-headers";

describe("withNoStore", () => {
  it("sets Cache-Control: no-store on the response it returns", () => {
    const res = new Response(null, { status: 429, headers: { "Cache-Control": "public, max-age=60" } });
    expect(withNoStore(res)).toBe(res);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});
