# Code Review: malformed-route-id-404
Date: 2026-12-22
Review rounds: 2

## Changes from Previous Round
Initial review (incremental on the Phase 2 self-R-check, which was clean for all three experts). Base: `origin/main` (local `main` was stale). Ollama seeds and merge unavailable; manual dedup.

## Functionality Findings
- F1 [Major, R3/R42] Two POST routes sent a client-supplied body `teamId` that was not uuid-validated into a uuid column (500): `src/app/api/audit-logs/export/route.ts` (`z.string().optional()` → `requireTeamPermission`), `src/app/api/watchtower/alert/route.ts` (`z.string().trim().min(1).optional()` → `requireTeamMember`). The plan's premise "body ids are Zod-validated" was false for these two.
- F2 [Minor] Client-visible error-code changes (delegation DELETE 400→404, member approve/reject `MEMBER_NOT_FOUND`→`NOT_FOUND`) — verified no in-repo consumer; no action.

## Security Findings
- S1 [Minor, Adjacent] SCIM text inputs other than the path id (filter value, body `externalId`/`userName`) can still carry NUL → 22021 500. instance: none (only a SCIM-token holder; no IdP sends NUL).
- Probed clean: removal of the 17 inline checks (no oracle, no DB work for malformed ids), `getTeamMembership` null callers (all treat it as denial), SCIM `resolveUserId` order and tenant scoping, NUL path handling, C3 short-circuits, rejected-params handling, log content.

## Testing Findings
- T1 [Minor, RT1] `Users/[id]/route.test.ts` "lets a non-NUL non-uuid id on %s reach the mapping lookup" summed two mocks' call counts, so it did not show which mapping read ran.
- Verified: T1–T6 exist; reach test's red fixtures run the same predicate functions as the real-tree pass; CI picks up new unit and integration files; deleted cells match the deviation log.

## Adjacent Findings
- S1 (above).

## Quality Warnings
None.

## Recurring Issue Check
### Functionality expert
R1 OK | R2 OK | R3 F1 | R4–R9 OK | R10 OK | R11–R18 OK | R19 OK | R20–R41 OK | R42 F1 (body-id members missed; query members complete) | R43–R58 OK/N/A
### Security expert
R1–R58 no new instance (R19 fixtures converted; R42 dynamic segments enumerated; R44/R57 UUID_RE anchored) | RS1–RS7 clean | miss: S1
### Testing expert
R1–R58 no violation (R19 fixtures converted; R42 reach test) | RT1 T1 | RT2–RT6 OK | RT7 OK (red proofs recorded; same predicates) | RT8 OK | RT9 OK | RT10 OK | RT11 OK

## Environment Verification Report
N/A — no environment constraints declared in Phase 1 (VE1: none blocking). Integration paths verified-local via `npm run test:integration`.

## Resolution Status
### F1 [Major] Body `teamId` not uuid-validated in audit-logs/export and watchtower/alert
- Action: both schemas now `z.string().uuid().optional()` (a malformed value answers 400 `VALIDATION_ERROR`, as `audit-logs/import` already does), plus a central guard: `getTeamMembership` returns null for a non-uuid `teamId` before any lookup, so every `requireTeamMember`/`requireTeamPermission` caller answers 404 whatever the id's source. R42 ①b: the body-id member set expanded once; re-derived from the primitive (`grep -rnE '\b[a-zA-Z]*(Id|Ids|_id|id|ids)\??:\s*z\.(string\(\)|array\(\s*z\.string\(\))' src | grep -vE 'uuid'`): remaining hits are text sinks (challenge/key/device ids, MCP `client_id`, delegation `entryId` compared in memory, SCIM `externalId`, `ownerId` compared to the session user). The central guard closes the team-id class structurally.
- Tests: a 400 case per route asserting the team-auth mock is not called; `getTeamMembership` "not a uuid, without a lookup"; `team-1` fixtures in `team-auth.test.ts`, `team-auth.rls-nesting.test.ts`, and both route tests converted to uuids.
- Modified files: `src/app/api/audit-logs/export/route.ts`, `src/app/api/watchtower/alert/route.ts`, `src/lib/auth/access/team-auth.ts`, and their tests.

### T1 [Minor] Summed-mock assertion
- Action: assert per verb — PUT/PATCH resolve through the guard's bypass (`mockGuardMapping`), GET/DELETE through the tenant transaction (`mockScimExternalMapping`) — that the mapping read was called with `externalId: "ext-1"`.
- Modified file: `src/app/api/scim/v2/Users/[id]/route.test.ts`.

### S1 [Minor] NUL in SCIM filter/body text values — Accepted (SC3)
- **Anti-Deferral check**: out of scope (SC3, body/filter free text, not id lookup).
- **Justification**: Worst case — a 500 for a SCIM request; no data exposure, no state change. Likelihood — low: only a holder of a valid SCIM token can send it, and no IdP sends NUL in identifiers. Cost to fix — rejecting NUL across every SCIM text input (filter tokenizer, user/group schemas) is a separate input-validation change across the SCIM surface, unrelated to the id-lookup class this PR closes.
- **Orchestrator sign-off**: Recorded as SC3; filter text joins the same entry. Owner: the plan's scope contract SC3 (each route's Zod body schema and the SCIM filter tokenizer); routed to the Security expert's scope.

### F2 [Minor] — no action (verified).

---

# Round 2
Date: 2026-12-22

## Changes from Previous Round
review(1) commit: body `teamId` schemas require a uuid; `getTeamMembership` returns null for a non-uuid id before any lookup; SCIM per-verb mapping assertion. Status: F1 resolved, T1 resolved, S1 accepted (SC3), F2 no action.

## Functionality Findings
No findings. Every caller of `getTeamMembership` / `requireTeamMember` / `requireTeamPermission` passes a team uuid (route param, Zod-validated body, or DB row); no client sends `""` or a slug; F1 re-derivation re-run, remaining hits are text sinks; no `.passthrough()` in non-test source.

## Security Findings
No findings. R43: nothing security-relevant newly skipped (IP restriction runs only after membership; the export audit row was never written for a malformed id); every null caller denies. S1 entry format sound (owner line added).

## Testing Findings
No findings. New 400 cases and the `getTeamMembership` guard case fail without the fix (RT7) and assert no mutation (RT8); R19 sweep: no test passes a non-uuid teamId to the real team-auth module (252 unit files / 6156 tests run green).

## Recurring Issue Check
### Functionality expert
R42 done (guard at the shared helper, body-id set re-derived) | others clean
### Security expert
R42 OK | R43 clean | R44/R57 OK | RS1–RS7 clean
### Testing expert
RT1 OK | RT7 OK | RT8 OK | RT9 OK | R19 OK

## Termination
All three experts returned No findings in Round 2. R42 class "client-supplied id → uuid column": member set expanded twice (path params → +query/pages in planning; +body teamIds in Round 1). Closed by mutation-verified guards: `src/__tests__/route-param-validation-reach.test.ts` (path params; red-proven by seven in-memory mutations, each reddening its own clause; runs in the unit suite in CI) and the `getTeamMembership` guard (team-id class at its single uuid-reading entry point; red-proven by the "not a uuid, without a lookup" case). Query filters and body ids remain per-site (C3 control class: best-effort, declared).
