import { describe, it, expect } from "vitest";
import { parseUuidParam } from "@/lib/http/uuid-param";

const VALID_ID = "3f2a9c4e-8b1d-4e6f-a2c3-5d7e9f0b1a2c";

describe("parseUuidParam", () => {
  it("returns the id when it is a uuid", () => {
    expect(parseUuidParam(VALID_ID)).toEqual({ ok: true, id: VALID_ID });
  });

  it("accepts an upper-case uuid", () => {
    const upper = VALID_ID.toUpperCase();
    expect(parseUuidParam(upper)).toEqual({ ok: true, id: upper });
  });

  it.each(["", "not-a-uuid", `${VALID_ID}x`, VALID_ID.replaceAll("-", "")])(
    "answers 404 for %j",
    async (value) => {
      const result = parseUuidParam(value);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.response.status).toBe(404);
      expect((await result.response.json()).error).toBe("NOT_FOUND");
    },
  );
});
