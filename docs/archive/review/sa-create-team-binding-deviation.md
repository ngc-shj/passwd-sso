# Coding Deviation Log: sa-create-team-binding

## D1 — Implementation preceded the plan
The first implementation (`3cf99b2aa`, team source `GET /api/teams`) was committed before `/triangulate` was invoked for this fix. The plan review then replaced that design with C4, and Phase 2 reworked the commit's code to the locked plan. No part of the first design survives except C2 and the dialog structure.

## D2 — Shared hook for the C4 fetch
The plan has both consumers read C4 but does not name a shared module. The fetch, the shape guard, `loadFailed`, and the `name (slug)` label live in `src/hooks/team/use-tenant-team-options.ts` (with its own test), so the two cards cannot drift on the label or on what counts as a failed load.

## D3 — Label association on all three audit-card selects
Round-5 T14 named the scope and team selects. The actor-type select in the same row gained the same `htmlFor`/`id` pair, so the three filters stay consistent and each has an accessible name.

## D4 — Integration test authenticates through a mocked `auth()`
The plan pointed at `service-account-grant-routes.integration.test.ts`, which uses `seedSession`/`requestWithSession` for some routes. The two routes under test read only `auth()` (no cookie, CSRF or step-up path), so the test mocks `auth()` the way that file's own `as()` helper does. The RLS-facing part (the app role, `assertRlsApplies`, the `ctx.su` positive control) is as planned.

## D5 — E2E drops its now-unused API request context
With the SA created through the dialog, the spec's `api` request context and its cookie/origin wiring were unused and were removed. Lint forbids the unused binding.

## CF1 — Carried-forward plan finding
Settled by red-proof in Phase 2: the "always render the team filter" and "drop the slug" mutants each failed the audit-card test, so the native-select mock forwards the trigger's accessible name as planned.
