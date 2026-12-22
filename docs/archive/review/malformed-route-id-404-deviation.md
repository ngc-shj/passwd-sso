# Coding Deviation Log: malformed-route-id-404

## C1 retirement (commit "drop per-route uuid checks")
- Unused `notFound` imports removed in `tenant/service-accounts/[id]/public-key/route.ts` and `teams/[teamId]/service-accounts/[saId]/public-key/route.ts` (lint side-fix).
- Deleted cells: delegation "returns 400 for invalid UUID"; v1 SA grants "answers 404 for a non-uuid entry id without a lookup"; member approve/reject "returns 404 for a malformed memberId (not a uuid)"; access-request `[id]`/`deny`/`approve` "returns 404 for a non-uuid id …"; tenant SA `[id]` describe "a non-uuid id"; tenant SA tokens describe "a non-uuid id"; tenant SA token `[tokenId]` describe "a non-uuid id"; tenant SA public-key "returns 404 for a non-uuid id without a lookup"; team SA `[saId]` describe "a non-uuid saId"; team SA tokens describe "a non-uuid saId"; team SA token `[tokenId]` `it.each` "answers 404 for a non-uuid %s …"; team SA public-key "answers 404 for a non-UUID id before step-up"; sa-grants "returns 404 for a non-uuid entry id"; sa-grants `[grantId]` "returns 404 for non-uuid ids without a lookup". Kept allow-pair cells in access-request `[id]`/`deny`/`approve` were renamed to drop "(allow pair of the non-uuid cell)".
- The v1 SA grants limiter comment ("bounds probing for entry ids too") still holds for well-formed ids; left as is.

## C3 / C5 (commit "refuse malformed ids in query filters and team server pages")
- Q4/Q5: one check inside the shared `validateTenantAuditTeam` (`src/lib/audit/tenant-audit-filter.ts`, its only two callers are Q4/Q5) instead of two per-route checks; extra helper unit case in `tenant-audit-filter.test.ts`.
- Q8 tests live in `src/__tests__/api/share-links/route.test.ts` (the co-located `route.test.ts` the plan named holds only POST tests).
- Q6 second test tree `src/__tests__/api/share-links/mine.test.ts`: `team-1` fixture converted to a uuid (R19 side-fix).
- Non-uuid fixtures (`team-1`, `tag-123`, `folder-abc`, …) in the touched tests converted to uuids; the converted well-formed cases are the allow pairs.
- Process: for Q6–Q8 the fix was written before running the malformed test on base; base red was then proven for every new case via scratch-alias runs (all controls green, every base run red only on the new cases).
- C5: the check runs right after `await params`, before `auth()` (the plan said before any team-auth call; both pages already answered `notFound()` for no session, so the observable answer is the same).
- Non-literal query-read grep (C3 obligation): none in `src/app/api`/`src/lib`; `Object.fromEntries(new URLSearchParams(...))` in `mcp/token` and `mcp/revoke` reads a form body through Zod.

## C2 / T2 / T3 (commits "resolve SCIM users by a non-uuid externalId", "pin withRequestLog's reach")
- NUL predicate: `hasNulByte` in new `src/lib/scim/path-id.ts`. In SCIM PUT/PATCH the body parse still runs before the NUL check (a bad body on a NUL id answers 400; a NUL id with a valid body answers 404).
- `Users/[id]/route.test.ts`: 39 existing cells used `"user-1"` as the path id and now resolved through the mapping (404); a uuid `USER_PATH_ID` replaces it (fixture, assertions unchanged).
- Integration red proofs ran through a scratch copy of `scripts/run-integration-tests.mjs` (it hardcodes its vitest config) with a scratch config aliasing base copies; control 19/19 green, red 7/19 failed (T2 unseeded 401, T2 seeded P2007, T3 mapped/unmapped P2007, Groups NUL 22021).

## Discovered in-class defect: a well-formed teamId naming no team answered 500 (fixed in this PR)
- Found by T2's allow pair: `withTeamTenantRls` throws `TENANT_NOT_RESOLVED` when no team has the id, and only `teams/[teamId]` and `teams/[teamId]/policy` mapped it to 404; every other team route answered 500. This is the issue's class (an id that names nothing → 500) for the well-formed half.
- Fix: `getTeamMembership` (`src/lib/auth/access/team-auth.ts`) answers null — "no member" — when the team does not exist, so `requireTeamMember`/`requireTeamPermission` throw their usual 404 and the C5 pages their `notFound()`. The two routes' own handlers stay: they also cover a team deleted after the membership check.
- Tests: two `getTeamMembership` unit cases (null on `TENANT_NOT_RESOLVED`, rethrow otherwise); T2 integration case "a well-formed id that names no team" → 404. Red on base (scratch runner aliasing base `team-auth.ts`): `Error: TENANT_NOT_RESOLVED`.

## Verification notes
- Full integration suite (twice, before and after review(1)): 185/188 files pass; the 3 failing files are the audit-anchor publisher suites, failing with `28P01` because the local cluster's `passwd_anchor_publisher` password is not the tests' default `passwd_anchor_publisher_pass` (CI sets it in `ci-integration.yml`; `.env` has no `PASSWD_ANCHOR_PUBLISHER_PASSWORD`). Environment, not this branch — the branch does not touch the anchor publisher.
- R35 Tier-1: the admin layout change requires `malformed-route-id-404-manual-test.md`; API steps executed on the dev server, browser steps left for the reviewer.
