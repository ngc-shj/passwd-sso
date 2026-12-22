# Manual Test: malformed-route-id-404

Scope: the 404-for-malformed-id behavior (#1119) on the dev server, including the admin team layout (`src/app/[locale]/admin/teams/[teamId]/layout.tsx`), which trips the R35 Tier-1 admin-IA gate.

## Pre-conditions
- Dev server on this branch: `systemctl --user restart passwd-sso-local.service` (serves `https://localhost:3001/passwd-sso`); `npx prisma generate` first after a dependency change.
- For the browser steps: a signed-in user who is an ADMIN or OWNER of at least one team, and that team's id (from the admin sidebar URL).

## Steps and expected results

### A. API, no session (curl) — executed 2026-12-22, all as expected
| # | Request | Expected | Observed |
|---|---------|----------|----------|
| A1 | `GET /api/v1/passwords/not-a-uuid` (no API key) | 404 `NOT_FOUND` — decided before auth | 404 `{"error":"NOT_FOUND"}` |
| A2 | `GET /api/v1/passwords/<well-formed uuid>` (no API key) | 401 — a well-formed id still reaches auth | 401 `UNAUTHORIZED` |
| A3 | `GET /api/scim/v2/Users/not-a-uuid` (no token) | 401 SCIM error — SCIM ids are exempt, auth runs first | 401 `SCIM_TOKEN_INVALID` |
| A4 | `GET /api/teams/not-a-uuid/passwords` (no session) | 401 — the proxy session gate answers before the route | 401 `UNAUTHORIZED` |

Command: `curl -sk -w ' %{http_code}\n' https://localhost:3001/passwd-sso<path>`

### B. Browser, signed in — to be run by the reviewer
| # | Action | Expected |
|---|--------|----------|
| B1 | Open `/ja/admin/teams/<your team id>/general` | Team general settings render as before |
| B2 | Open `/ja/admin/teams/not-a-uuid/general` | Next.js not-found page (not an error page) |
| B3 | Open `/ja/admin/teams/<random well-formed uuid>/general` | Not-found page (no team has the id) |
| B4 | Open `/ja/dashboard/teams/not-a-uuid/watchtower` | Not-found page |
| B5 | In DevTools, `fetch("/passwd-sso/api/teams/not-a-uuid/members")` | 404 `NOT_FOUND` |
| B6 | Same with a random well-formed uuid | 404 `NOT_FOUND` (was 500 before this branch) |
| B7 | Passwords list with `?folder=garbage` (`/api/passwords?folder=garbage`) | 200, empty list |

## Rollback
Revert the branch's commits; no schema, migration, or data change is involved.
