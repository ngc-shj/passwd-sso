/**
 * Tests for withRequestLog.
 *
 * The global test setup (src/__tests__/setup.ts) mocks @/lib/with-request-log
 * with a passthrough. This file uses vi.importActual to load the real
 * implementation and vi.mock for @/lib/logger.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Un-mock withRequestLog for this file so the real implementation is tested.
vi.unmock("@/lib/http/with-request-log");

// Hoisted mocks for @/lib/logger used by the real withRequestLog implementation.
const mocks = vi.hoisted(() => {
  const info = vi.fn();
  const error = vi.fn();
  const warn = vi.fn();
  const reqLogger = { info, error, warn };

  // child() must return the reqLogger spy object.
  const child = vi.fn(function () {
    return reqLogger;
  });

  // requestContext.run must invoke fn() and return its result.
  const run = vi.fn(function (_logger: unknown, fn: () => unknown) {
    return fn();
  });

  const captureException = vi.fn();

  return { reqLogger, child, run, captureException };
});

vi.mock("@/lib/logger", () => ({
  default: { child: mocks.child },
  requestContext: { run: mocks.run },
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: mocks.captureException,
}));

// Import the REAL withRequestLog (not the global passthrough mock).
import { withRequestLog } from "@/lib/http/with-request-log";

const VALID_ID = "3f2a9c4e-8b1d-4e6f-a2c3-5d7e9f0b1a2c";

function makeRequest(
  method = "GET",
  url = "http://localhost/api/test",
  headers: Record<string, string> = {},
): Request {
  return new Request(url, { method, headers });
}

describe("withRequestLog", () => {
  beforeEach(() => {
    // Only clear call history — do not reset implementations.
    mocks.child.mockClear();
    mocks.run.mockClear();
    mocks.reqLogger.info.mockClear();
    mocks.reqLogger.error.mockClear();
    mocks.reqLogger.warn.mockClear();
    mocks.captureException.mockClear();
  });

  it("returns the handler response on success", async () => {
    const handler = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    const wrapped = withRequestLog(handler);
    const res = await wrapped(makeRequest());
    expect(res.status).toBe(200);
  });

  it("calls handler with forwarded arguments", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const wrapped = withRequestLog(handler);
    const req = makeRequest("POST", "http://localhost/api/test");
    const context = { params: Promise.resolve({ id: VALID_ID }) };
    await wrapped(req, context);
    expect(handler).toHaveBeenCalledWith(req, context);
  });

  it("uses X-Request-Id header if valid", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    const req = makeRequest("GET", "http://localhost/api/test", {
      "x-request-id": "valid-request-id-123",
    });
    const res = await wrapped(req);
    expect(res.headers.get("X-Request-Id")).toBe("valid-request-id-123");
  });

  it("generates a UUID when X-Request-Id is missing", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    const req = makeRequest();
    const res = await wrapped(req);
    const id = res.headers.get("X-Request-Id");
    expect(typeof id).toBe("string");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("generates a UUID when X-Request-Id is invalid (contains <)", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    const req = makeRequest("GET", "http://localhost/api/test", {
      "x-request-id": "<script>alert(1)</script>",
    });
    const res = await wrapped(req);
    const id = res.headers.get("X-Request-Id");
    // Should be a UUID, not the injected value
    expect(id).not.toBe("<script>alert(1)</script>");
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("generates a UUID when X-Request-Id exceeds 128 chars", async () => {
    const longId = "a".repeat(129);
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    const req = makeRequest("GET", "http://localhost/api/test", {
      "x-request-id": longId,
    });
    const res = await wrapped(req);
    const id = res.headers.get("X-Request-Id");
    expect(id).not.toBe(longId);
  });

  it("logs request.start and request.end on success", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    await wrapped(makeRequest());
    expect(mocks.reqLogger.info).toHaveBeenCalledWith("request.start");
    expect(mocks.reqLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ status: 200, durationMs: expect.any(Number) }),
      "request.end",
    );
  });

  it("logs request.error and rethrows on unhandled exception", async () => {
    const err = new Error("handler failure");
    const handler = vi.fn().mockRejectedValue(err);
    const wrapped = withRequestLog(handler);
    await expect(wrapped(makeRequest())).rejects.toThrow("handler failure");
    expect(mocks.reqLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        error: { name: "Error", code: "unknown" },
        durationMs: expect.any(Number),
      }),
      "request.error",
    );
  });

  it("creates child logger with requestId, method, and path", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    await wrapped(makeRequest("GET", "http://localhost/api/passwords"));
    expect(mocks.child).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: expect.any(String),
        method: "GET",
        path: "/api/passwords",
      }),
    );
  });

  it("sets X-Request-Id on response", async () => {
    const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const wrapped = withRequestLog(handler);
    const req = makeRequest("GET", "http://localhost/api/test", {
      "x-request-id": "my-req-id",
    });
    const res = await wrapped(req);
    expect(res.headers.get("X-Request-Id")).toBe("my-req-id");
  });

  it("handles immutable response headers by cloning the response", async () => {
    // Simulate a response with immutable headers (like Auth.js redirect)
    const immutableResponse = new Response(null, { status: 302, headers: { Location: "/login" } });
    // Make headers.set throw to simulate immutable headers
    Object.defineProperty(immutableResponse.headers, "set", {
      value: () => { throw new TypeError("immutable"); },
      configurable: true,
    });
    const handler = vi.fn().mockResolvedValue(immutableResponse);
    const wrapped = withRequestLog(handler);
    const res = await wrapped(makeRequest());
    // Should still return a response with X-Request-Id (via clone path)
    expect(res.headers.get("X-Request-Id")).toBeTruthy();
  });

  it("captures exception to Sentry when SENTRY_DSN is set", async () => {
    // vi.stubEnv, not direct mutation: setup.ts wires an afterEach unstub, so
    // the restore happens even when the assertions below throw. The manual
    // save/restore this replaced put the restore AFTER the expects, so a
    // failure leaked the fake DSN into every later test in the run.
    vi.stubEnv("SENTRY_DSN", "https://fake@sentry.io/123");

    const err = new Error("sentry test error");
    const handler = vi.fn().mockRejectedValue(err);
    const wrapped = withRequestLog(handler);

    await expect(wrapped(makeRequest("POST", "http://localhost/api/test"))).rejects.toThrow(
      "sentry test error",
    );

    // Wait for the fire-and-forget dynamic import to resolve
    await vi.waitFor(() => {
      expect(mocks.captureException).toHaveBeenCalledOnce();
    });

    const [capturedErr, capturedContext] = mocks.captureException.mock.calls[0];
    expect(capturedErr).toBeInstanceOf(Error);
    expect(capturedContext).toMatchObject({
      tags: expect.objectContaining({
        method: "POST",
        path: "/api/test",
      }),
    });
  });

  it("does not capture to Sentry when SENTRY_DSN is not set", async () => {
    // `undefined` DELETES the variable rather than setting it to the empty
    // string — the distinction the code branches on.
    vi.stubEnv("SENTRY_DSN", undefined);

    const err = new Error("no sentry");
    const handler = vi.fn().mockRejectedValue(err);
    const wrapped = withRequestLog(handler);

    await expect(wrapped(makeRequest())).rejects.toThrow("no sentry");

    // Give any async work time to settle
    await new Promise((r) => setTimeout(r, 10));

    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  describe("path-param validation", () => {
    function ctx(params: Record<string, string | string[] | undefined>) {
      return { params: Promise.resolve(params) };
    }

    it("answers 404 without calling the handler when a param is not a uuid", async () => {
      const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      const wrapped = withRequestLog(handler);
      const res = await wrapped(makeRequest(), ctx({ id: "not-a-uuid" }));
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "NOT_FOUND" });
      expect(handler).not.toHaveBeenCalled();
    });

    it("logs the 404 as request.end, not request.error, and sets X-Request-Id", async () => {
      const handler = vi.fn();
      const wrapped = withRequestLog(handler);
      const res = await wrapped(
        makeRequest("GET", "http://localhost/api/test", { "x-request-id": "rid-1" }),
        ctx({ teamId: "team-1" }),
      );
      expect(mocks.reqLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ status: 404 }),
        "request.end",
      );
      expect(mocks.reqLogger.error).not.toHaveBeenCalled();
      expect(res.headers.get("X-Request-Id")).toBe("rid-1");
    });

    it("calls the handler with the same context when every param is a uuid", async () => {
      const handler = vi.fn(async (_req: Request, c: { params: Promise<{ teamId: string; id: string }> }) => {
        const { id } = await c.params;
        return Response.json({ id });
      });
      const wrapped = withRequestLog(handler);
      const req = makeRequest();
      const context = { params: Promise.resolve({ teamId: VALID_ID, id: VALID_ID.toUpperCase() }) };
      const res = await wrapped(req, context);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: VALID_ID.toUpperCase() });
      expect(handler.mock.calls[0][1]).toBe(context);
    });

    it("answers 404 when any one of several params is malformed", async () => {
      const handler = vi.fn();
      const wrapped = withRequestLog(handler);
      const res = await wrapped(makeRequest(), ctx({ teamId: VALID_ID, id: "pw-1" }));
      expect(res.status).toBe(404);
      expect(handler).not.toHaveBeenCalled();
    });

    it("passes a param named in nonUuidParams through", async () => {
      const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      const wrapped = withRequestLog(handler, { nonUuidParams: ["id"] });
      const res = await wrapped(makeRequest(), ctx({ id: "ext-123" }));
      expect(res.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
    });

    it("still checks params not named in nonUuidParams", async () => {
      const handler = vi.fn();
      const wrapped = withRequestLog(handler, { nonUuidParams: ["id"] });
      const res = await wrapped(makeRequest(), ctx({ id: "ext-123", other: "bad" }));
      expect(res.status).toBe(404);
      expect(handler).not.toHaveBeenCalled();
    });

    it("does not check catch-all params", async () => {
      const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      const wrapped = withRequestLog(handler);
      const res = await wrapped(makeRequest(), ctx({ nextauth: ["signin", "google"], rest: undefined }));
      expect(res.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
    });

    it("calls the handler of a static route (no context)", async () => {
      const handler = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
      const wrapped = withRequestLog(handler);
      const res = await wrapped(makeRequest());
      expect(res.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
    });

    it("logs request.error and rethrows when params rejects", async () => {
      const handler = vi.fn();
      const wrapped = withRequestLog(handler);
      await expect(
        wrapped(makeRequest(), { params: Promise.reject(new Error("params failure")) }),
      ).rejects.toThrow("params failure");
      expect(mocks.reqLogger.error).toHaveBeenCalledWith(expect.anything(), "request.error");
      expect(handler).not.toHaveBeenCalled();
    });
  });
});
