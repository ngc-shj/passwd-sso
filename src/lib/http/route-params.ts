/**
 * Path-param validation for dynamic API routes.
 *
 * Every dynamic segment under src/app/api names a `@db.Uuid` column, so a
 * value that is not a uuid can never name a row; passed to Prisma it makes
 * Postgres refuse the cast (P2007) and the route answer 500. withRequestLog
 * calls this before the handler and answers 404 instead. A route whose
 * segment legitimately holds other values (SCIM ids, resolved through text
 * columns) names it in `nonUuidParams`.
 *
 * UUID_RE is narrower than Postgres's uuid parser (no braces, no hyphenless
 * form); every id the app emits is canonical, so nothing it issued is refused.
 */

import { UUID_RE } from "@/lib/constants/app";

/**
 * The name of the first string param that is not a uuid, or null. Catch-all
 * values (`string[]`, or `undefined` for an empty optional catch-all) are not
 * checked.
 */
export function firstMalformedParam(
  params: Readonly<Record<string, string | string[] | undefined>>,
  nonUuidParams: ReadonlySet<string>,
): string | null {
  for (const [name, value] of Object.entries(params)) {
    if (typeof value !== "string" || nonUuidParams.has(name)) continue;
    if (!UUID_RE.test(value)) return name;
  }
  return null;
}
