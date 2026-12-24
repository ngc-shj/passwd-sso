/**
 * Single entry for validating a uuid path param inside a route handler.
 * Uses the same UUID_RE as withRequestLog's route-params guard, so both
 * layers agree on what a uuid is; a malformed value answers 404 rather than
 * reaching a uuid column and surfacing as a 500 (Prisma P2007).
 */

import type { NextResponse } from "next/server";
import { UUID_RE } from "@/lib/constants/app";
import { notFound } from "@/lib/http/api-response";

export type UuidParamResult =
  | { ok: true; id: string }
  | { ok: false; response: NextResponse };

export function parseUuidParam(value: string): UuidParamResult {
  if (!UUID_RE.test(value)) return { ok: false, response: notFound() };
  return { ok: true, id: value };
}
