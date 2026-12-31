# Plan: step-up route table gate (replaces PR #1141)

## Project context

- Type: web app; this change is a CI static gate plus its data and doc.
- Test infrastructure: unit + integration + E2E + CI/CD.
- Verification environment constraints: none. Everything runs locally with node; the CI wiring is the
  existing `static-checks` job, which runs `PRE_PR_STATIC_ONLY=1 bash scripts/pre-pr.sh` on every PR
  with no path filter (`.github/workflows/ci.yml`, job `static-checks`). All paths `verifiable-local`.
- **Adversary: none.** The gate reads the team's own route handlers and one doc, written in good faith.
- **Real input corpus**: `src/app/api/**/route.ts` and `docs/security/step-up-reauth-routes.md`.

## Objective

`docs/security/step-up-reauth-routes.md` is the source of truth for which API methods need a recent
re-authentication, and nothing compares it with the code per HTTP method. `check-step-up-client-coverage.sh`
already ties each call to a marker and a manifest, so deleting only the call turns CI red (S2). What no gate
sees today:

- a gated method missing from the doc (#1137 had to add many by hand), or a doc row with no step-up behind it;
- a mutation nobody classified;
- a call whose result is dropped;
- a removal that also cleans up the marker and the manifest.

The two gates stay separate: one asks whether the client recovers, this one whether doc and handlers agree.
#1141 has the same goal; its code is not reused, because:

| #1141 defect | Here |
|---|---|
| Class 7 read only as "listed", its handlers unchecked; Personal table not read | every table read and checked (C1) |
| Unlisted scan limited to `tenant` / `teams`; `directory-sync` escaped | whole `src/app/api` (C3) |
| Not run on a docs-only PR; stale entries never fail CI | wired into `pre-pr.sh` static block (C5) |
| Two ungated reasons contradict the code | reasons written from the handler (C4) |
| Fail-closed, stale and contradiction paths untested | one failing fixture per refusal branch (C6) |
| A call found through callbacks and helpers, whether or not its result is used | the one shape the corpus uses (C2) |

## Technical approach

One script, `scripts/checks/check-stepup-route-table.mjs`, on the shared `createAstProject`
(parse tree only, no Program) and `parseReasonedAllowlist`. It classifies every exported method:

- **has step-up** ⇒ must be in a gated table;
- **no step-up and mutating** ⇒ must be in exactly one of: Deferred table, `stepup-delete-exempt.txt`,
  the new `stepup-ungated-routes.txt`;
- **listed** ⇒ must exist.

Corpus facts the design rests on (AST survey over `src/`, non-test): every call to
`requireRecentCurrentAuthMethod` is `const X = await requireRecentCurrentAuthMethod(...)`, written in the
exported handler itself, and the next statement is an `if` on `X` that returns. No route reaches it
through a helper. The gate accepts that shape and refuses others with a message, instead of following
calls.

## Contracts

### C1 Doc reader

`parseRouteTables(markdown) → { gated: Map<key, sections[]>, deferred: Set<key> }`, key = `"METHOD /api/path"`.

- Sections whose `##` heading contains `routes (gated` are gated; the `## Deferred` section is deferred.
- A table row naming `/api/` whose first cell is not exactly one backticked path, a route row in any other
  section, a method cell that is not exactly a
  comma-separated list of HTTP methods, no gated row at all, or no Deferred section ⇒ `DOC_FORMAT`.
- A missing doc or list file ⇒ `INPUT_MISSING`; a list line without a reason, of the wrong shape, or repeated
  ⇒ `LIST_FORMAT` (repeats are found by this script: the shared parser keeps the last one). A list with only comments is valid.
- The same key in two gated tables is allowed (`DELETE /api/teams/[teamId]` is, by design).
- Control class: fail-closed verification gate. Adjudication authority: this parser; the doc says the
  tables are machine-read.

### C2 Handler reader

For each route file: exported HTTP methods, and for each whether step-up is **enforced**.

- Handler resolution: `export function M`, or `export const M = <fn>`, a top-level function by name, or
  `withRequestLog(<one of those>, ...)`. Anything else is unresolved.
- Enforced = `const X = await requireRecentCurrentAuthMethod(...)` whose next statement is an `if` with
  condition `X` or `X && <expr>` and a `return` in its body, located in the handler and not in a function
  nested in it. It may be in
  an inner block (the `?permanent=true` branch).
- The plain import from `@/lib/auth/session/recent-current-auth-method` is expected. Any other occurrence of
  the identifier in the file (dropped result, helper, alias, import from another
  module, call in an unresolved handler) ⇒ `STEPUP_NOT_ENFORCED` with file:line. A file that never names
  the identifier needs no resolution.
- `export *`, a destructured export, `export { x as POST }`, no exported method, or parse errors
  ⇒ `ROUTE_UNREADABLE`. `export { x as _x }` (nextauth) is fine: the exported name is no HTTP method.
- Control class: fail-closed verification gate for "a call is present, awaited, and followed by a
  returning `if`". **Not claimed**: that the call precedes the mutation, that it sits in the right branch
  of a conditional gate, that the `if` returns on every path, that `X && <expr>` still refuses a stale session (only
  `mcp/authorize/consent` narrows it; it refuses the 403 later, held by its route test), or that the second argument is the actor. Those stay with route tests and review, and
  the script header says so.
- Adjudication authority: the TypeScript parser.

### C3 Classification

Runs over every `route.ts`/`route.tsx` under `src/app/api`. No path scope, so no prefix can be forgotten.

| Code | When |
|---|---|
| `GATED_WITHOUT_STEPUP` | gated row, method exists, step-up not enforced |
| `STEPUP_NOT_IN_TABLE` | step-up enforced, no gated row (any method, including GET) |
| `UNCLASSIFIED_MUTATION` | POST/PUT/PATCH/DELETE, no step-up, in no list |
| `CONTRADICTION` | a method in a gated table and a not-gated list, or in two not-gated lists |
| `STALE_ENTRY` | any listed route or method that does not exist |
| `STEPUP_NOT_ENFORCED`, `ROUTE_UNREADABLE` | C2 |
| `DOC_FORMAT`, `INPUT_MISSING`, `LIST_FORMAT` | C1 |
| `NO_ROUTES` | no route file found |

One defect gives one finding. An input finding (`DOC_FORMAT`, `INPUT_MISSING`, `LIST_FORMAT`, `NO_ROUTES`)
is printed and the gate exits 1 before classification. A file with a C2 finding has its step-up state unknown, so
`GATED_WITHOUT_STEPUP`, `STEPUP_NOT_IN_TABLE` and `UNCLASSIFIED_MUTATION` are withheld for it (and
`STALE_ENTRY` when it is unreadable); `CONTRADICTION` is reported only for methods that exist.

An exempt entry is a file path and covers the file's mutating methods.
Findings are printed one per line, sorted; exit 1 when any exist, otherwise a one-line summary with counts.

- Invariant (app-enforced; no storage layer involved): every POST/PUT/PATCH/DELETE method in `src/app/api` is
  classified. Member set = the files matched by the walker; nothing is derived from a supplied list.
- **Not claimed**: a GET that changes state is checked only when it is listed or calls step-up (instance:
  `emergency-access/[id]/vault` promotes a grant on GET).

### C4 `scripts/checks/stepup-ungated-routes.txt`

`METHOD /api/path  # reason`. Each reason states a fact read from the handler (what authenticates it, or
what the effect is), or cites a recorded decision (handler comment, the step-up doc, `docs/archive/review/`);
never a fresh judgement that step-up is unnecessary.

One rule decides between this list and the doc's Deferred table, applied to all 128 unclassified methods:
**the method accepts a browser session, its effect is in a gated class or is a direct precursor of one (or the
route acting on the same kind of object is gated), it asks for no other fresh proof (passphrase verifier,
WebAuthn assertion, one-time token), and no decision is recorded ⇒ Deferred**, so an open question is not
filed as settled. Result, 15 rows: `directory-sync/[id]/run` POST; `emergency-access` POST and
its `[id]/accept`, `[id]/request`, `[id]/approve`, `[id]/confirm`, `[id]/revoke` POST; `passwords/[id]/attachments/[attachmentId]/migrate`
PUT; `vault/setup` and `vault/delegation` POST; `sessions` DELETE; `tenant/access-requests` POST;
`tenant/members/[userId]/reset-vault/[resetId]/revoke` POST; `user/mcp-tokens` and `user/mcp-tokens/[id]`
DELETE (revoking an API key, the same kind of object, is gated). The other 113 go to the list. Near misses:
`tenant/operator-tokens/[id]` DELETE has a recorded decision (`admin-token-redesign-plan.md`: incident-response
speed); ending one of one's own sessions, or
one's delegations, is in no class and has no gated counterpart. The gate changes no route's behaviour.

### C5 Wiring

`queue_step "Static: stepup-route-table" node scripts/checks/check-stepup-route-table.mjs` beside
`permanent-delete-stepup`. The doc's Maintenance section and the sibling script's limitation note are
updated to say what is now checked and what is not.

### C6 Self-test

`scripts/__tests__/check-stepup-route-table.test.mjs`: fixture trees in a temp dir. The scanned root is a
CLI argument (no env override that could leak into CI). **One failing fixture per refusal branch**, each
clean except for one defect, asserting the exact finding list and exit 1:

- `DOC_FORMAT`: row in another section; bad method cell; malformed row; no gated row; no Deferred section.
- `INPUT_MISSING`: doc; each list. `NO_ROUTES`. `LIST_FORMAT`: no reason; wrong shape in each list; repeated.
- `STEPUP_NOT_ENFORCED` (each on a route with a gated row, so the withholding rule is tested too): result
  dropped; not awaited; a statement before the `if`; `if` without `return`; `if` on something else; nested function;
  same-file helper; alias; other module; unresolved handler.
- `ROUTE_UNREADABLE` (each on a listed route): `export *`; destructured; `export { x as POST }`; no method; parse error.
- `GATED_WITHOUT_STEPUP`: one method of two bare; call only in a comment, import kept.
- `STEPUP_NOT_IN_TABLE`: a mutation; a GET. `UNCLASSIFIED_MUTATION`: under a prefix outside tenant/teams; in a `route.tsx`.
- `CONTRADICTION`: gated + each not-gated list; two not-gated lists.
- `STALE_ENTRY`: gated, Deferred, ungated (missing route, missing method), exempt file; a missing method in two lists is stale only.

**Accepted shapes, pinned as passing**: `X && ...`; a block with a nested return; a ternary return; an await
before the return; a call in an inner branch; `withRequestLog(h, opts)`; an inline handler; `export async
function`; a nested wrapper in a file that never names the helper; `export { x as _x }`; one key in two gated
tables; comment-only lists.

One test pins the `queue_step` line in `pre-pr.sh`. No real-tree test: the gate itself is that run, and it
names the route.

Forbidden patterns:
- pattern: `process.env` in the new script — reason: an exported override could point CI at an empty tree
- pattern: `getDescendants` over `route` text with a regex — reason: comments must not count

Acceptance:
1. The gate exits 0 on the tree, and on a scratch copy exits 1 naming the method or file:line after each of: deleting
   the step-up in `teams/[teamId]/passwords/[id]` DELETE; deleting its row; dropping an
   `if (stepUpError) return`; adding a new bare POST route. The assertion is on this gate's own finding.
2. `check-gate-selftest-coverage.sh`, `npx vitest run`, `npx next build`, `scripts/pre-pr.sh` pass.

Consumers: humans and the exit status only; no shape is consumed by other code.

## Testing strategy

C6, plus mutation of the script itself: each refusal branch and withholding rule removed, one at a time in a scratch copy, must
turn a test for that branch red.

## Considerations & constraints

- **SC1** Adding step-up to `POST /api/directory-sync/[id]/run`: separate decision and PR (client reauth flow).
- **SC2** Whether any Deferred route should be gated: reported to the owner, not decided here.
- **SC3** Order of step-up relative to the mutation: route tests (doc, "R19 test obligation").
- Cost: a new mutating route needs one line or one row. `route-policy-manifest.json` already asks for an
  entry per route, so this is not a new kind of step.

## User operation scenarios

1. A PR adds `DELETE /api/teams/[teamId]/foo` with no step-up: fails `UNCLASSIFIED_MUTATION`.
2. A refactor of a route with PUT and DELETE keeps the call in PUT only: `GATED_WITHOUT_STEPUP DELETE ...`.
3. A docs-only PR removes a row: `STEPUP_NOT_IN_TABLE`, because static-checks has no path filter.
4. A route is deleted, its row stays: `STALE_ENTRY`.

## Go/No-Go Gate

| ID | Subject | Status |
|----|---------|--------|
| C1 | Doc reader | locked |
| C2 | Handler reader | locked |
| C3 | Classification | locked |
| C4 | Ungated list | locked |
| C5 | Wiring | locked |
| C6 | Self-test | locked |

## Implementation Checklist

- `scripts/checks/check-stepup-route-table.mjs` (new; reuses `lib/ast-project.mjs`, `lib/reasoned-allowlist.mjs`)
- `scripts/checks/stepup-ungated-routes.txt` (new)
- `scripts/__tests__/check-stepup-route-table.test.mjs` (new)
- `scripts/pre-pr.sh` (one `queue_step`)
- `scripts/checks/check-permanent-delete-stepup.sh` (limitation note only)
- `docs/security/step-up-reauth-routes.md` (Deferred rows, Maintenance)

CI parity: the step sits in the static block CI runs through `PRE_PR_STATIC_ONLY=1`; it needs no generated
artifact (ts-morph only, no `@prisma/client`).
