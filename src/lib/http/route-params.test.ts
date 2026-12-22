import { describe, it, expect } from "vitest";
import { firstMalformedParam } from "@/lib/http/route-params";

const VALID_ID = "3f2a9c4e-8b1d-4e6f-a2c3-5d7e9f0b1a2c";
const NONE: ReadonlySet<string> = new Set();

describe("firstMalformedParam", () => {
  it("returns the name of a param that is not a uuid", () => {
    expect(firstMalformedParam({ teamId: VALID_ID, id: "pw-1" }, NONE)).toBe("id");
  });

  it("returns null when every param is a uuid, in either case", () => {
    expect(firstMalformedParam({ teamId: VALID_ID, id: VALID_ID.toUpperCase() }, NONE)).toBeNull();
  });

  it("refuses a uuid with surrounding text or without hyphens", () => {
    expect(firstMalformedParam({ id: `${VALID_ID}x` }, NONE)).toBe("id");
    expect(firstMalformedParam({ id: VALID_ID.replaceAll("-", "") }, NONE)).toBe("id");
  });

  it("skips a name listed as non-uuid but still checks the others", () => {
    const exempt = new Set(["id"]);
    expect(firstMalformedParam({ id: "ext-123" }, exempt)).toBeNull();
    expect(firstMalformedParam({ id: "ext-123", other: "bad" }, exempt)).toBe("other");
  });

  it("skips catch-all values", () => {
    expect(firstMalformedParam({ nextauth: ["signin"], rest: undefined }, NONE)).toBeNull();
  });

  it("returns null for no params", () => {
    expect(firstMalformedParam({}, NONE)).toBeNull();
  });
});
