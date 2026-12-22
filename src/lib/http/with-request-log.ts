/**
 * Request logging wrapper for API route handlers.
 *
 * Wraps a Next.js route handler to automatically log:
 * - request.start  (method, path, requestId)
 * - request.end    (status, durationMs)
 * - request.error  (err, durationMs) on unhandled exceptions
 *
 * Sets X-Request-Id response header for client-side correlation.
 * Inside the handler, call `getLogger()` to get a child logger
 * that includes the requestId context.
 *
 * For dynamic routes it also answers 404, without calling the handler, when a
 * path param is not a uuid (see route-params.ts). Every dynamic API route
 * exports its handlers through this wrapper (pinned by
 * src/__tests__/route-param-validation-reach.test.ts), which is why the check
 * lives here and not in each route.
 */

import { type NextRequest } from "next/server";
import logger, { requestContext } from "@/lib/logger";
import { sanitizeErrorForSentry } from "@/lib/security/sentry-sanitize";
import { errorLogFields } from "@/lib/logger/error-fields";
import { notFound } from "@/lib/http/api-response";
import { firstMalformedParam } from "@/lib/http/route-params";

// Route handlers have varying signatures:
//   (request: NextRequest) => Promise<Response>                    — static routes
//   (request: NextRequest, context: { params: Promise<P> }) => …  — dynamic routes
// TypeScript's contravariant function params prevent a single non-any
// constraint from accepting both shapes while preserving H's concrete type.
// The `as unknown as H` cast on loggedHandler is the actual type boundary.
// `no-explicit-any` is disabled for this file in eslint.config.mjs rather than
// inline, so the exception stays on the reviewable audit surface. Verified:
// `readonly unknown[]` yields TS2345 — under strictFunctionTypes, parameter
// positions are contravariant, so widening to unknown is exactly backwards.
type RouteHandler = (...args: any[]) => Promise<Response>;

type RouteParams = Readonly<Record<string, string | string[] | undefined>>;

export type WithRequestLogOptions = {
  /** Path params that are not uuids (resolved through text columns). */
  readonly nonUuidParams?: readonly string[];
};

export function withRequestLog<H extends RouteHandler>(
  handler: H,
  options: WithRequestLogOptions = {},
): H {
  const nonUuidParams: ReadonlySet<string> = new Set(options.nonUuidParams ?? []);
  const loggedHandler = async function loggedHandler(...args: Parameters<H>) {
    const request = args[0] as NextRequest;
    const rawId = request.headers.get("x-request-id");
    const requestId =
      rawId && /^[\w\-]{1,128}$/.test(rawId) ? rawId : crypto.randomUUID();
    const start = performance.now();
    const url = new URL(request.url);

    const reqLogger = logger.child({
      requestId,
      method: request.method,
      path: url.pathname,
    });

    return requestContext.run(reqLogger, async () => {
      reqLogger.info("request.start");

      try {
        const context = args[1] as { params?: Promise<RouteParams> } | undefined;
        const params = context?.params ? await context.params : undefined;
        const response =
          params && firstMalformedParam(params, nonUuidParams) !== null
            ? notFound()
            : await handler(...args);
        const durationMs = Math.round(performance.now() - start);

        reqLogger.info({ status: response.status, durationMs }, "request.end");

        try {
          response.headers.set("X-Request-Id", requestId);
          return response;
        } catch {
          // Auth.js redirect responses have immutable headers — clone to mutate
          const cloned = new Response(response.body, response);
          cloned.headers.set("X-Request-Id", requestId);
          return cloned;
        }
      } catch (err) {
        const durationMs = Math.round(performance.now() - start);
        reqLogger.error({ error: errorLogFields(err), durationMs }, "request.error");

        // Capture to Sentry if configured (fire-and-forget)
        if (process.env.SENTRY_DSN) {
          import("@sentry/nextjs")
            .then(({ captureException }) => {
              captureException(sanitizeErrorForSentry(err), {
                tags: { requestId, method: request.method, path: url.pathname },
              });
            })
            .catch(() => {});
        }

        throw err;
      }
    });
  } as unknown as H;
  return loggedHandler;
}
