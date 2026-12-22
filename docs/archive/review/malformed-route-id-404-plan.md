# Plan: malformed-route-id-404

Issue: #1119. Branch: `fix/malformed-route-id-404`.

## Project context

- Type: web app (Next.js 16 App Router API + a few server pages)
- Test infrastructure: unit + integration (real-DB scratch runner) + E2E + CI/CD
- Verification environment constraints:
  - VE1: none blocking. The dev Postgres is reachable locally; `npm run test:integration` runs on a scratch DB. Every path below is `verifiable-local` and `verifiable-CI`.
- Adversary: any HTTP client, authenticated or not, controls the path segment and query string. It gains nothing beyond a 500 and an error-log line: RLS and tenant filters still bind every query, and a malformed id names no row. The control below is a correctness/hygiene control, not a security boundary, and must not be cited as one.
- Real input corpus: `src/app/api/**/route.ts` (237 files, 112 with a dynamic segment), `src/app/[locale]/**/{page,layout}.tsx` with a dynamic segment. `src/app/s/[token]/download/route.ts` is the one dynamic route handler outside `src/app/api`; it is not wrapped and reads `tokenHash` (text), so it is outside the class.

## Objective

A client-supplied string that is not a uuid never reaches a `@db.Uuid` column. Today it does, Postgres refuses the cast, and Prisma 7 (driver adapter) throws `PrismaClientKnownRequestError` **P2007** ("invalid input syntax for type uuid") — not P2023 as the issue says. Probe (dev DB, 2026-12-22): `prisma.team.findUnique({ where: { id: "not-a-uuid" } })` → `P2007`; same for `findFirst`. Nothing maps P2007, so the route answers 500.

A malformed id must be indistinguishable from a well-formed id that names nothing: path params answer 404; query filters answer whatever that filter answers for a nonexistent id.

## Facts the design rests on

- F1: every Prisma model id is `String @id @default(uuid(4)) @db.Uuid`. Reproduce: `awk '/^model /{m=$2} /^  id /{print m": "$0}' prisma/schema.prisma`. The issue's "team password ids mix CUID v1 and UUIDv4" is stale: migrations `20260321100000_unify_all_ids_to_uuid` and `20260321110000_convert_id_columns_to_uuid_type` converted every id with `gen_random_uuid()` / `::uuid`.
- F2: every dynamic API route exports its handlers through `withRequestLog` (`src/lib/http/with-request-log.ts`). Reproduce: `for f in $(find src/app/api -name route.ts -path '*\[*'); do grep -q withRequestLog "$f" || echo "$f"; done` → empty. No gate enforces this today.
- F3: dynamic segment names under `src/app/api`: `find src/app/api -name route.ts -path '*\[*' | grep -o '\[[^]]*\]' | sort | uniq -c`. Every single segment maps to a uuid column (`[credentialId]` is `WebAuthnCredential.id`, `src/lib/tenant/member-passkey-revoke.ts`), except:
  - `scim/v2/Users/[id]`: `resolveUserId` (`src/lib/services/scim-user-service.ts`) looks the value up first as `TenantMember.userId` (uuid), then as `ScimExternalMapping.externalId` (text). A non-uuid externalId throws P2007 on the first lookup — a pre-existing 500 on a legitimate SCIM request.
  - `scim/v2/Groups/[id]`: resolved only through `ScimGroupMapping.externalGroupId` (text). A non-uuid value is legitimate.
- F4: 17 route files check a route param inline: 15 spell it `z.string().uuid().safeParse(...)` (`grep -rln 'uuid().safeParse' src/app/api`) and 2 through an alias `const uuidSchema = z.string().uuid()` (`teams/[teamId]/passwords/[id]/sa-grants/route.ts` on `entryId`, `.../sa-grants/[grantId]/route.ts` on `entryId` and `grantId`). Full derivation: `for f in $(find src/app/api -name route.ts -path '*\[*'); do grep -nE 'uuid\(\)|UUID_RE|uuidSchema|z\.uuid' "$f" | sed "s|^|$f:|"; done` and keep the hits whose argument is a route-param binding (the rest are body/query schemas). `UUID_RE` (`src/lib/constants/app.ts`) is the shared lenient predicate (8-4-4-4-12 hex, case-insensitive); `UUID_RE ⊇ z.uuid()`.
- F5: `requireTeamPermission` / `requireTeamMember` / `getTeamMembership` read the DB by `teamId`, so a per-route check "after the permission check" cannot protect `[teamId]`. This is why validation sits at the wrapper.
- F6: `src/__tests__/setup.ts` mocks `@/lib/http/with-request-log` globally as `handler => handler` for every unit test. Only three unit test files load the real wrapper (`grep -rlE 'unmock\(.*with-request-log|importActual.*with-request-log' src`): `src/lib/http/with-request-log.test.ts`, `src/lib/http/with-request-log.metric-filter.test.ts`, `src/__tests__/with-request-log.test.ts`. The integration setup does not mock it; a few integration files mock it themselves. Consequence: no unit route test can observe C1; C1 is proven by T1, T2 and C4 only.
- F7: the proxy (`src/lib/proxy/api-route.ts`) sets `Cache-Control: private, no-store` (or `no-store`) on every `/api` response path that reaches it except `PUBLIC_RECEIVER`, which has no dynamic route (pinned in `src/__tests__/proxy.test.ts`). Paths containing a `.` never reach the proxy (matcher in `proxy.ts` excludes them) — pre-existing, and the wrapper's 404 body is static, so accepted. The wrapper's 404 needs no route-local decoration.

## Technical approach

Validate path params once, at the one entry every dynamic API route already passes through (`withRequestLog`), with one predicate (`UUID_RE`), default-deny: every string param is a uuid unless the route declares otherwise. Query filters and the two server pages that read the DB by a route param are validated at their own boundary, because they have no common wrapper. Considered and rejected: catching P2007 and mapping it to 404 — it fires after step-up and rate-limit consumption, and would turn a body-field or internal-bug P2007 into a 404 that hides the bug.

## Contracts

### C1 — Path-param validation in `withRequestLog`

- Signature: `withRequestLog<H extends RouteHandler>(handler: H, options?: { readonly nonUuidParams?: readonly string[] }): H`. The logic lives in a new pure module `src/lib/http/route-params.ts`: `export function firstMalformedParam(params: Readonly<Record<string, string | string[] | undefined>>, nonUuidParams: ReadonlySet<string>): string | null`. The global test mock (F6) stays `(handler) => handler`; the extra argument is ignored there.
- Behavior: inside the existing `try`, after `request.start` is logged, if `args[1]?.params` is present the wrapper awaits it and, when `firstMalformedParam` returns a name, returns `notFound()` (`@/lib/http/api-response`) without calling the handler. The 404 goes through the normal success path: `request.end` with status 404, `X-Request-Id` set, no `request.error`. A rejecting `params` promise is logged as `request.error` and rethrown, as any handler error is today. `args[1]` absent (static routes) or `params` absent → no check. Only `string` values are checked; `string[]` and `undefined` (catch-all segments) are skipped — C4 pins that the only catch-all under `src/app/api` is `[...nextauth]`. The handler receives the original `ctx` object; its own `await params` resolves to the same values.
- Body: the canonical `{ error: "NOT_FOUND" }`; the param value is never echoed or logged beyond the `path` the wrapper already logs.
- Invariants (app-enforced; the column type already is the schema constraint, and what it produces on violation is the 500):
  - I1: for every dynamic API route, no handler runs with a string param that fails `UUID_RE`, except params named in that route's `nonUuidParams`. The exemption is per name: other params of the same route are still checked.
  - I2: the 404 for a malformed param is decided before auth, step-up, rate limiting, body parsing, or any DB read in the handler.
- Control class: fail-closed verification gate at request time. Adjudication authority: the Postgres `uuid` input parser; `UUID_RE` is a deliberate narrowing of it (Postgres also accepts brace-wrapped and hyphenless forms). The narrowing is safe because every id the app emits is canonical hyphenated (`gen_random_uuid()`, `crypto.randomUUID()`, Prisma `uuid(4)`).
- Ordering cost (accepted by the user 2026-12-22), per route class:
  - Proxy session-gated prefixes (`/api/passwords/*`, `/api/teams/*`, `/api/tenant/*`, … per CLAUDE.md): the proxy answers an unauthenticated request with 401 before the route runs, so nothing changes for them.
  - Route-handler-auth and Bearer routes (`/api/vault/*`, `/api/folders/*`, `/api/admin/*`, `/api/v1/*`, Bearer-bypass routes): an unauthenticated request with a malformed id now gets 404 where it got 401; a well-formed id still gets 401. The answer depends only on the request string, so it is no existence oracle.
- Retiring the inline checks (F4): after C1, every inline `uuid().safeParse(<route param>)` branch in the 17 files (F4) is unreachable. They are removed together with the unit test cases that exercise them (those cases run against the globally mocked wrapper and would assert behavior production can no longer produce). Only the inline branches go; an alias such as `uuidSchema` that also feeds a body schema (`sa-grants/route.ts`) stays, while one left without a use (`sa-grants/[grantId]/route.ts`'s `uuidSchema` and its `z` import) is removed. Phase 2 confirms each checked value is a route param (some are renamed on destructuring: `sessionId`, `requestId`). Observable changes, accepted:
  - `DELETE /api/vault/delegation/[id]`, malformed id: 400 `INVALID_SESSION` → 404 `NOT_FOUND`.
  - `POST /api/teams/[teamId]/members/[memberId]/{approve,reject}`, malformed memberId: 404 `MEMBER_NOT_FOUND` → 404 `NOT_FOUND`.
  - The other 14 files already answered a plain 404; the answer is unchanged, but its position moves ahead of what used to run first. For a malformed id, these no longer run: `v1/sa/grants/[entryId]` IP access restriction (and its denial audit row) and `saGrantFetchLimiter`; member `approve`/`reject` and the `sa-grants` routes' step-up and limiters; team/tenant permission checks. So an authenticated-but-unauthorized caller (403, step-up 401) with a malformed id now gets 404. Accepted: the answer depends only on the request string, a malformed id probes nothing, and every gate still runs for a well-formed id.
  - `API_ERROR.INVALID_SESSION` loses its only emitter (`vault/delegation/[id]`); it is removed from `src/lib/http/api-error-codes.ts` (constant, status map, i18n-key map), the key-count pin in `src/lib/http/api-error-codes.test.ts` (`toBe(215)` → `toBe(214)` with its history comment), `messages/{en,ja}/ApiErrors.json` and `docs/api/error-handling.md`.
  - A well-formed nonexistent id keeps each route's own not-found answer (unchanged code path).
- Forbidden patterns (checked by grep in Phase 2/3; no test enforces them):
  - `pattern: P2007` in `src/lib/http/` or `src/app/api/` — reason: mapping the DB error is the rejected design.
  - Per-route copies of C1 on a route-param binding — enforced by C4 clause 5 (AST), not by text grep.
- Consumer-flow walkthrough: Consumer = every dynamic route handler (`src/app/api/**/route.ts`) reads `{ <segment names> }` from `await params` and passes them to Prisma `where` clauses and team/tenant-auth helpers; the wrapper passes `ctx` through unchanged. Consumer = unit route tests: they never see the wrapper (F6). Consumer = integration tests that call real handlers with an unmocked wrapper: any that pass a non-uuid param fixture now get 404 (enumerate in Phase 2: `grep -rnE "params: Promise.resolve\(\{[^}]*\"[^\"]*\"" src/__tests__/db-integration` and read each; e.g. `scim-cross-tenant-users.integration.test.ts` passes `"grp-core"` to Groups `[id]`, which C2 exempts). Fixtures are converted to uuids; an assertion is never loosened to accept 404.

### C2 — SCIM `nonUuidParams` and `resolveUserId`

- `scim/v2/Users/[id]/route.ts` and `scim/v2/Groups/[id]/route.ts` export every method as `withRequestLog(handler, { nonUuidParams: ["id"] })`; their not-found answers stay SCIM-shaped (`scimError(404)`).
- `resolveUserId(tenantId, scimId, db)`: when `!UUID_RE.test(scimId)`, skip the `tenantMember` lookup and resolve through `scimExternalMapping` only (still scoped by `tenantId` and `resourceType: "User"`). Return type unchanged. A uuid-shaped value keeps the member-first order.
- Invariant I3: no SCIM user lookup passes a non-uuid string to a uuid column. A SCIM `id` containing NUL is answered SCIM 404 in every handler of both routes that reads `id`, after `authorizeScim` and `await params` and before any service call or audit `targetId` (Groups DELETE, which ignores `id` and answers 405, is unchanged): Postgres rejects `\0` in text parameters too (probe, dev DB 2026-12-22: `scimGroupMapping.findFirst({ where: { externalGroupId: "a\u0000b" } })` → `22021 invalid byte sequence for encoding "UTF8": 0x00`, a 500), and these are the only params C1 does not check. Groups reads the raw `id` only through `externalGroupId`; audit `targetId` is `String?` text.
- Control class: fail-closed by construction of the branch.
- Acceptance: SCIM GET/PUT/PATCH/DELETE `Users/<non-uuid externalId>` with a mapping resolves to the mapped user (today: 500); without a mapping → SCIM 404.

### C3 — Query-param id filters

Member set (R42), derived from `grep -rhoE 'searchParams\.get\("[a-zA-Z_]+"\)' src/app/api src/lib | sort | uniq -c`, the `nextUrl.searchParams` / local-alias `.get(` forms, and reading each key's sink. Phase 2 also greps for non-literal reads (`searchParams.get(<identifier>)`, `Object.fromEntries(...searchParams)`) and records the result here; Round 1 found none. Excluded as already validated or text sinks: `cursor` (`isValidCursorId`), `userId` (`parseActorUserId`), `entryId`/`clientId` in `vault/delegation/check` (Zod), `client_id` (`McpClient.clientId` is `VarChar(64)`), `state`, `filter`, `q`, `keyVersion`, dates, enums.

| ID | File | Key(s) | Answer for malformed (= answer for a nonexistent id) | Test file |
|----|------|--------|-------------------------------------------------------|-----------|
| Q1 | `src/app/api/passwords/route.ts` | `tag`, `folder` | 200, empty list | `src/app/api/passwords/route.test.ts` |
| Q2 | `src/app/api/v1/passwords/route.ts` | `tag`, `folder` | 200, empty list | its `route.test.ts` |
| Q3 | `src/app/api/teams/[teamId]/passwords/route.ts` | `tag`, `folder` | 200, empty list | its `route.test.ts` |
| Q4 | `src/app/api/tenant/audit-logs/route.ts` | `teamId` | 400 `validationError({ teamId })` | `src/__tests__/api/tenant/tenant-audit-logs.test.ts` |
| Q5 | `src/app/api/tenant/audit-logs/download/route.ts` | `teamId` | same as Q4 (confirm) | its `route.test.ts` |
| Q6 | `src/app/api/share-links/mine/route.ts` | `team` | what `requireTeamMember` → `handleAuthError` answers for a non-member (confirm) | its `route.test.ts` |
| Q7 | `src/app/api/tenant/access-requests/route.ts` | `serviceAccountId` | 200, empty list | its `route.test.ts` |
| Q8 | `src/app/api/share-links/route.ts` (GET) | `passwordEntryId`, `teamPasswordEntryId` | 200, empty list | `src/app/api/share-links/route.test.ts` |

- Each member checks `UUID_RE.test(value)` before the value reaches any query or auth helper and short-circuits to the table's answer.
- Order of work per member: first a test with a well-formed nonexistent id, green on base (this fixes the expected answer from the code, not from the table); then the malformed test, red on base; then the fix. A mismatch with the table is recorded in the deviation log and the table follows the code.
- Invariant I4: no `searchParams` value reaches a `@db.Uuid` column without `UUID_RE` / a Zod uuid check first. Control class: best-effort per-site validation; no common wrapper, C4 does not cover it. Known bypass: a new route adding a query filter without the check; recovery = the 500 is loud and fixed per site.

### C4 — Structural guard for C1's reach

- `src/__tests__/route-param-validation-reach.test.ts`, ts-morph without a Program, fs walk over `src/app/api` (the brackets break glob), selecting every `route.ts` whose path has a `[` segment.
- Positive control: the walk finds at least 100 files (112 today) and includes the named members `scim/v2/Users/[id]`, `teams/[teamId]/members/[memberId]/approve`, `vault/delegation/[id]` — a truncated walk fails without per-PR count churn; "every walked file is fully classified" keeps the rest self-checking.
- Per file, every export is classified, and an unclassified export fails:
  - HTTP-method binding (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`/`OPTIONS`): must be `export const <M> = withRequestLog(...)` where the outermost callee is an identifier whose import declaration's module specifier is `@/lib/http/with-request-log` (a local `withRequestLog` or one imported elsewhere fails). `export { x as GET }`, `export *`, and `export default` fail.
  - Segment config (`runtime`, `dynamic`, `revalidate`, `maxDuration`, `fetchCache`, `preferredRegion`): allowed.
  - `_`-prefixed re-exports: allowed only in `src/app/api/auth/[...nextauth]/route.ts` (its test hooks).
- The only catch-all segment is `[...nextauth]`.
- `nonUuidParams` appears exactly in the pinned SCIM Users/Groups `[id]` routes, with the exact value `["id"]` on every export there; any other file or value fails.
- No per-route copy of C1 (replaces the text forbidden-pattern grep, which missed the aliased form in F4): within each handler, no call `<x>.safeParse(<b>)`, `<x>.parse(<b>)` or `<x>.test(<b>)` whose argument `<b>` is an identifier whose symbol resolves (same-file ts-morph symbol, not name match) to a binding element (renamed or not, e.g. `{ id: requestId }`) of a destructuring whose initializer is `await` of an expression whose last segment is `params` (`await params`, `await ctx.params`). This clause is a best-effort tripwire (known misses: params reassigned through another variable, checks inside a helper in another file); the cost of a miss is dead code, not a 500.
- Control class: clauses 1–4 fail-closed verification gate (CI), bypassable only by editing the test; clause 5 best-effort tripwire as stated.
- Red proof (in-memory ts-morph sources, like `team-route-auth-reach.test.ts`'s in-memory project; never the real tree), each mutation reddening its own assertion: (1) `export const GET = handleGET`; (2) `export { handleGET as GET }`; (3) `withRequestLog` imported from another module; (4) `nonUuidParams` in a non-pinned route; (5) a second catch-all segment; (6) `const uuidSchema = z.string().uuid(); const { teamId, id: entryId, grantId } = await params; if (!uuidSchema.safeParse(entryId).success || !uuidSchema.safeParse(grantId).success) …` (the real sa-grants shape); (7) `const { id: requestId } = await ctx.params; z.string().uuid().safeParse(requestId)` — allow cases: `const { id } = parsed.data; uuidSchema.safeParse(id)` (same name, non-params binding) passes, and `z.object({ serviceAccountId: uuidSchema })` passes. Allow cases: a wrapped route passes; the SCIM route with `nonUuidParams: ["id"]` passes.

### C5 — Server pages that read the DB by a route param

Member set: `grep -rlnE 'getTeamMembership|requireTeam|withTeamTenantRls|findUnique|findFirst' 'src/app/[locale]' src/app/s` minus tests → `admin/teams/[teamId]/layout.tsx`, `dashboard/teams/[teamId]/watchtower/page.tsx`; excluded: `mcp/authorize/page.tsx` (query `client_id`, text), `s/[token]/page.tsx` (`tokenHash`). The other dynamic `[locale]` pages are client components calling the API (covered by C1).

- Both call `notFound()` (`next/navigation`) when `!UUID_RE.test(teamId)`, before any team-auth call.
- Control class: per-site validation, same limits as C3.

## Testing strategy

- T1 (C1, unit, real wrapper): `src/lib/http/route-params.test.ts` for `firstMalformedParam` — malformed string → its name; lowercase and uppercase uuid → null; exempt name skipped; with `nonUuidParams: ["id"]`, `{ id: "x", other: "bad" }` → `"other"`; `string[]` / `undefined` skipped; empty record → null. Extend `src/lib/http/with-request-log.test.ts`: malformed param → 404 `{ error: "NOT_FOUND" }`, handler not called, `request.end` logged with 404, no `request.error`, `X-Request-Id` set; valid → handler called with the same `ctx` reference and `await ctx.params` still resolves; exempt name → handler called; static route (no ctx) unaffected; rejecting `params` → `request.error` and rethrow. Existing non-uuid fixtures in the three real-wrapper files (F6; e.g. `with-request-log.test.ts` `{ id: "123" }`) are converted to uuids.
- T2 (C1 end-to-end, real DB, `src/__tests__/db-integration/`, wrapper NOT mocked — stated in the file header; `@/auth` and `createRateLimiter` mocked as in `team-key-version-guard.integration.test.ts`): `passwords/[id]` GET and `teams/[teamId]/passwords` GET, both on the session path `checkAuth` → `authOrToken` → `auth()` (no Authorization header sent).
  - Unseeded variant: malformed id, `mockAuth` returning no session → 404 `NOT_FOUND`, `mockAuth` not called (I2). On base: 401 (red, proves the ordering, not P2007).
  - Seeded variant: `mockAuth` returns a seeded user's session, malformed id → 404, `mockAuth` not called. On base: 500 P2007 (the red proof of the defect).
  - Allow pair: seeded session, well-formed nonexistent uuid → each route's existing not-found answer.
- I2 proof: T1's "handler not called" plus C4's outermost-callee check prove I2 for every route; T2 confirms it end to end on two. Proxy ordering (401 before the route on session-gated prefixes) is unchanged and already pinned in `src/__tests__/proxy.test.ts`, as is the `Cache-Control` the wrapper's 404 relies on (F7).
- T3 (C2): a new `resolveUserId` unit test in `src/lib/services/scim-user-service.test.ts` — non-uuid scimId: `tenantMember.findUnique` not called, mapping lookup called; uuid scimId: member lookup first. A real-DB case in `src/__tests__/db-integration/scim-cross-tenant-users.integration.test.ts` (add the `GET` import from `Users/[id]/route`): seed one `ScimExternalMapping` with a non-uuid externalId → GET 200 with that user; unmapped non-uuid → SCIM 404; uuid-shaped id → member-first resolution. Red on base: 500 P2007. Before writing it, confirm `scim_external_mappings` rows are removed by the file's cleanup (tenant cascade or explicit delete); add explicit cleanup if not. The file's existing Groups `[id]` call with `"grp-core"` is the real-wrapper pin of the Groups exemption. NUL case (unit, table-driven over every handler that reads `id` in both routes): with a valid SCIM token, `"a\u0000b"` → SCIM 404 and none of the Prisma mocks those tests define (`scimGroupMapping.findUnique`, `tenantMember.findUnique`, `scimExternalMapping.findFirst`, `withTenantRls`, and in Users `withBypassRls`) called — the SCIM route tests mock Prisma, not the services; red on base: those mocks are called. Pairs: an unauthenticated NUL request → 401 (check sits after `authorizeScim`); a non-NUL non-uuid id reaches the mapping mock; plus one real-DB Groups case in the integration file (red on base: 500).
- T4 (C3): per member Q1–Q8 in the table's test file — malformed value → the table's answer, and the Prisma read / `requireTeamMember` mock not called with it (RT8); well-formed value → passed through to the same mock (RT10). `UUID_RE` stays unmocked (check for partial mocks of `@/lib/constants/app`).
- T5 (C4): the structural test, its red-proof mutations and allow cases.
- T6 (C5): extend `admin/teams/[teamId]/layout.test.tsx` and `dashboard/teams/[teamId]/watchtower/page.test.tsx`. `mockNotFound` already throws. Convert the fixtures `"team-9"` / `"team-7"` and the assertions that name them to uuids. New case: valid session and resolving membership/permission mock, malformed teamId → `notFound` thrown and the team-auth helper not called (so only the uuid check can produce it); valid uuid → unchanged.
- Retired inline-check cases (C1), per file in the 17 (sa-grants: delete `sa-grants/route.test.ts` "returns 404 for a non-uuid entry id" and `sa-grants/[grantId]/route.test.ts` "returns 404 for non-uuid ids without a lookup"; keep their other-team / not-in-team / grant-not-this-entry cells; delegation: delete the `INVALID_SESSION` cell): delete only the cells that send a malformed id and assert the inline branch (e.g. `vault/delegation/[id]/route.test.ts` malformed → 400, member `approve`/`reject` malformed → `MEMBER_NOT_FOUND`, `tenant/service-accounts/[id]/tokens/[tokenId]` non-uuid describe, access-request `[id]`/`deny`/`approve` non-uuid cells, `v1/sa/grants/[entryId]` malformed cell). Keep every allow-pair cell ("valid uuid that matches no …") and every well-formed-nonexistent case. Phase 2 lists the deleted cells by name in the deviation log. The three accepted behavior changes are pinned by T1 (wrapper answer) plus C4 (reach); no per-route pin is kept, because unit route tests cannot see the wrapper (F6).
- Full `npx vitest run`, `npm run test:integration`, `npx next build`, `npm run lint`.

## Considerations & constraints

- P2007 from a body field is out of the class: body ids are Zod-validated (`.uuid()`); if a review finds one that is not, it joins this PR.
- `withRequestLog` gains a second responsibility. Kept there because it is the only wrapper with full reach (F2); the logic itself lives in `route-params.ts`.
- Circular imports (R10): `api-response.ts` imports `next/server`, `zod`, `prisma-error` and constants; nothing it imports reaches `with-request-log`.

### Scope contract

- SC1: Body-field ids — already Zod-validated; not touched.
- SC2: Pages that call APIs client-side — the API answers 404 now; nothing to change in the page.
- SC3: NUL bytes inside body text fields and SCIM filter text (any route) — a different class (content of free-text fields, not id lookup); owned by each route's Zod body schema. Anti-Deferral: worst case a 500 for a body no real client sends; fixing it means auditing every text schema app-wide, unrelated to this change's surface.

## User operation scenarios

- An admin follows a stale bookmark `/api/teams/abc/members` → 404, not 500.
- A typo in a CLI call against `/api/v1/passwords/[id]` → 404 (with a valid API key, and also without one).
- An IdP that addresses SCIM users by externalId `ext-123` → resolved, not 500.
- A dashboard filter link `?folder=garbage` → empty list.
- A user opens `/ja/admin/teams/xyz/general` → Next.js not-found page.

## Go/No-Go Gate

| ID | Subject                                              | Status  |
|----|------------------------------------------------------|---------|
| C1 | Path-param validation in withRequestLog              | locked  |
| C2 | SCIM nonUuidParams + resolveUserId                   | locked  |
| C3 | Query-param id filters Q1–Q8                         | locked  |
| C4 | Structural guard for C1 reach                        | locked  |
| C5 | Server pages by route param                          | locked  |

## Implementation Checklist

- C1: `src/lib/http/with-request-log.ts`, new `src/lib/http/route-params.ts`; tests `src/lib/http/with-request-log.test.ts`, new `src/lib/http/route-params.test.ts`; fixture fix in `src/__tests__/with-request-log.test.ts` (the third real-wrapper file `with-request-log.metric-filter.test.ts` passes no params).
- C1 retirement: the 17 F4 route files and their unit tests in every test tree; `INVALID_SESSION` in `src/lib/http/api-error-codes.ts` (×3), `src/lib/http/api-error-codes.test.ts` (count pin), `messages/{en,ja}/ApiErrors.json`, `docs/api/error-handling.md`.
- C2: `src/app/api/scim/v2/{Users,Groups}/[id]/route.ts`, `src/lib/services/scim-user-service.ts`, a shared NUL predicate under `src/lib/scim/`; tests `scim-user-service.test.ts`, both SCIM `[id]` route tests, `src/__tests__/db-integration/scim-cross-tenant-users.integration.test.ts`.
- C3: Q1–Q8 files and the test files in the C3 table.
- C4: new `src/__tests__/route-param-validation-reach.test.ts`.
- C5: `src/app/[locale]/admin/teams/[teamId]/layout.tsx`, `src/app/[locale]/dashboard/teams/[teamId]/watchtower/page.tsx` and their tests.
- T2: new `src/__tests__/db-integration/malformed-route-id.integration.test.ts`.
- Reuse: `UUID_RE` (`src/lib/constants/app.ts`), `notFound` / `validationError` / `errorResponse` (`src/lib/http/api-response.ts`), `scimError` (`src/lib/scim/response.ts`); no new uuid regex.
