# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Common Commands

```bash
npm run dev              # Dev server with Turbopack
npm run build            # Production build
npm run lint             # ESLint (next/core-web-vitals + next/typescript)
npm run db:migrate       # Prisma migrate dev (reads .env.local via prisma.config.ts)
npm run db:push          # Push schema without migration
npm run db:check-drift   # Exit 2 if schema.prisma differs from the migrated DB; needs a running DB (CI runs it after migrate deploy). check:migration-drift is a separate static check (RLS, enum values, column presence) and no substitute
npm run db:seed          # Seed data (tsx prisma/seed.ts)
npm run db:studio        # Prisma Studio GUI
npm run generate:key     # Generate 256-bit hex master key
npm run init:env         # Interactive .env generator (dev/ci/production profiles)
npm run generate:env-example  # Regenerate .env.example from Zod schema + sidecar
npm run check:env-docs   # Drift check: .env.example ↔ env-schema.ts ↔ allowlist ↔ docker-compose
npm run docker:up        # Docker Compose up (auto-reads .env from repo root)
npm run docker:down      # Docker Compose down
npm run version:bump     # Suggest next version from git log (interactive)
npm run version:bump -- 0.3.0  # Bump to explicit version
```

Admin scripts:
```bash
# Mint an operator token at /dashboard/tenant/operator-tokens, then:
ADMIN_API_TOKEN=<op_token> scripts/purge-history.sh                                  # System-wide history purge
ADMIN_API_TOKEN=<op_token> scripts/purge-audit-logs.sh                               # System-wide audit-log purge
ADMIN_API_TOKEN=<op_token> TARGET_VERSION=<int> scripts/rotate-master-key.sh         # Rotate ShareLink master key

BACKUP_DIR=<dir> BACKUP_RETAIN=<n> scripts/backup-db.sh                               # Take + validate a full backup (passwd_sso, jackson, cluster globals); take-only, restore via docs/operations/dev-host-migration.md

MIGRATION_DATABASE_URL=<url> scripts/set-outbox-worker-password.sh < <(printf '%s' "$PASS")  # Set worker DB role password (read from stdin; sends a SCRAM verifier)

MIGRATION_DATABASE_URL=<superuser-url> node scripts/bootstrap-rds-roles.mjs     # Create/converge least-privilege DB roles (RDS bootstrap; convergent, re-runnable)
MIGRATION_DATABASE_URL=<superuser-url> node scripts/audit-db-grants.mjs         # Audit live effective privileges (table/column/schema/sequence/function/database/default-ACL/role-attrs, incl. PUBLIC + inherited) vs db-grants-manifest.json (--write to regenerate)

npm run audit-anchor-kid -- --key-file <path>                                         # Print an audit-anchor signing key's public key and kid; with a destination configured, whether it is archived
npm run audit-anchor-publish-pubkey -- (--key-file <path> | --public-key <hex>) --confirm   # Archive public-keys/<kid>.pub on every configured anchor destination (create-only)
npm run audit-anchor-rotation-statement -- --old-key-file <path> --new-public-key <hex> --out <file>   # Sign a key-rotation statement with the old key
npm run audit-anchor-chain-restart -- --key-file <path> (--previous-manifest <file> --previous-uri <uri> [--previous-public-key <path>] | --previous-none) --out <file>   # Sign a chain-restart statement naming the old chain's last verified manifest
npm run audit-anchor-publish-statement -- --file <file> [--public-key <hex>] --confirm   # Publish a signed statement to every configured anchor destination (create-only); procedure in docs/operations/audit-anchor-rotation-runbook.md

MIGRATION_DATABASE_URL=<privileged-url> npm run migrate:account-tokens               # Encrypt legacy plaintext OAuth tokens (idempotent; --dry-run available)

MIGRATION_DATABASE_URL=<url> npm run tenant-domain -- list|unmapped|add|remove|history|realign|measure|backfill-owning-column|bind|legacy-accounts|rekey-accounts  # SSO tenant claim registry (lockout diagnosis/recovery); `remove` now requires --by <label> (breaking); `add` now requires `--provider <id>` or an explicit `--unbound` (breaking); `list --unbound` lists the claims strict binding refuses; `bind --claim <c> --provider <id> --by <label>` / `bind --from-members --out <file>` / `bind --apply <file> --by <label>` bind claims to their SSO provider (upgrade path, see README.md's "SSO tenant claim binding upgrade"); `legacy-accounts [--single-connection]` refuses (read-only) while the legacy `saml-jackson` provider is configured over pre-upgrade accounts unless the operator attests one pre-upgrade connection; `rekey-accounts --tenant <ref> --to saml-jackson-<id> --by <label> [--apply]` lists (default) or moves a tenant's active members' `saml-jackson` accounts onto that connection's provider, re-encrypting their tokens (needs the `share-master` key; refuses unless every live claim of the tenant is bound to `--to` or `google` by an operator); `bind --claim` on a claim already bound by a sign-in records the operator's attestation of that binding; `realign --user <uuid|email> --tenant <ref> --by <label>` moves a departed member active nowhere back onto a tenant holding their membership row; `measure` prints the owning-column divergence/multi-active/zero-active counts (read-only); `backfill-owning-column --by <label> [--apply] [--limit <n>]` lists (default) or moves the divergent users `measure` counts, through the same adjudicator `resolveOwningTenantIdFromClient` uses; see README.md's "IdP domain changed / tenant locked out"
```

Audit outbox worker (separate process):
```bash
npm run worker:audit-outbox    # Run the outbox worker (requires OUTBOX_WORKER_DATABASE_URL)
npm run worker:retention-gc    # Run the retention GC worker (requires RETENTION_GC_DATABASE_URL)
npm run worker:audit-anchor-publisher  # Run the audit-anchor publisher (AUDIT_ANCHOR_PUBLISHER_ENABLED=true + DEPLOYMENT_ID, AUDIT_ANCHOR_SIGNING_KEY, AUDIT_ANCHOR_TAG_SECRET, a destination; production requires AUDIT_ANCHOR_PUBLISHER_DATABASE_URL)
npm run worker:audit-chain-verify      # Run the audit-chain verify worker (AUDIT_CHAIN_VERIFY_DATABASE_URL — passwd_audit_chain_verifier; DATABASE_URL fallback outside production only)
npm run test:integration       # Run real-DB integration tests on a scratch database created and dropped per run (requires running Postgres; `-- <vitest args>` filters)
```

**Integration tests run only on a scratch database and a claimed Redis database.**
These tests write and delete rows and drive worker functions
(`processWebhookDeliveryBatch`, the outbox drain, the reapers) whose claims are
`FOR UPDATE SKIP LOCKED` over the whole table, and they drive Redis rate-limit
buckets and session-cache entries (e.g. `rl:mcp:token:ip:unknown`) the live
instance reads; on shared stores a live worker races them, the live instance's
limiters are reset, and state a crashed run left behind breaks later runs.
`npm run test:integration` (`scripts/run-integration-tests.mjs`) therefore:

- creates an empty database (`passwd_it_<stamp>_<pid>_<hex>`) on the cluster
  `MIGRATION_DATABASE_URL` names, holds a keeper connection to it
  (`passwd-sso-integration-keeper`) for the whole run, marks it with
  `COMMENT ON DATABASE`, applies the per-database half of
  `bootstrap-rds-roles.mjs`, `prisma migrate deploy`, `--denied-only` and
  `db:check-drift`, and points every `*_DATABASE_URL` at it;
- with `REDIS_URL` set, claims an empty Redis logical database no client has
  selected (never the index `REDIS_URL` names; `REDIS_SENTINEL=true` and a
  `REDIS_URL` with a query string, from which ioredis reads `?db=N`, are refused)
  by setting a claim key on it atomically, points `REDIS_URL` at it and exports
  the claim's marker as `INTEGRATION_REDIS_CLAIM`;
- afterwards FLUSHDBs the Redis database if it still carries this run's claim and
  drops the scratch database, however the run ends. A failed drop or flush, or a
  database present after a CREATE whose reply was lost, prints
  `INTEGRATION_CLEANUP_INCOMPLETE` and exits nonzero. A SIGKILLed run's leftovers
  (marked or claimed, with no connection left) are removed by the next run on
  the same host.

Isolated per run: the Postgres database and one Redis keyspace. Not isolated:
Postgres roles (cluster-wide; they must already exist — initdb locally — and the
runner fails if a migration changed an existing role's cluster-wide state, or if
it found no role to compare), the Redis server's memory and eviction, and the
services tests reach by their own URL (MinIO, Jackson).
`src/__tests__/db-integration/setup.ts` refuses any database without the name
and the marker, and any Redis database without this run's claim, so a bare
`vitest --config vitest.integration.config.ts` against the dev database fails
fast (pinned by `harness-scratch-refusal.integration.test.ts` and a CI step). The
compose workers keep running: nothing points them at the scratch database. CI
uses the same runner, after bootstrapping the roles and migrating its default
database once, so its cluster is in the already-migrated state a developer's is.

Docker (dev): `npm run docker:up` (wraps `docker compose -f docker-compose.yml -f docker-compose.override.yml up`). Stop with `npm run docker:down`.

Notes on env files:
- The canonical file is `.env`. Both Docker Compose (auto-load) and the Next.js app (`src/lib/load-env.ts`) read it natively.
- In the dev override, container-set values (the blanks for withheld keys such as the `PASSWD_*_PASSWORD`s and other principals' DB URLs) shadow `.env.local` for those keys; set them in `.env` or the compose file, not `.env.local`.
- `.env.local` is loaded second by load-env.ts, matching the Next.js precedence rule (`.env` base, `.env.local` per-developer override). Leave canonical config in `.env`; use `.env.local` for personal tweaks only.
- `init:env` writes `.env`. If a legacy `.env.local` exists from older clones, it remains valid as override; the script prints a one-time NOTE recommending `mv .env.local .env` for the canonical move.
- `JACKSON_API_KEY`, `PASSWD_OUTBOX_WORKER_PASSWORD`, `SENTRY_AUTH_TOKEN`, `NEXT_DEV_ALLOWED_ORIGINS` are NOT in the Zod schema (operators set them for their deployment path). `npm run init:env` prompts for them alongside the app vars; they live in the "External / Build-time" section at the bottom of `.env.example` / `.env`.

## Code Quality Rules

- **No ad-hoc fixes**: Always use the proper component, import, or pattern. Never substitute with a quick workaround (e.g., replacing `<Card>` with `<div>` to avoid adding an import).
- **No cutting corners**: Every change must be complete and correct. If a component needs an import, add the import. If a fix needs to be applied to multiple files, apply it to all of them.
- **Build verification is mandatory**: Run `npx next build` after every change. A TypeScript or build error means the fix is incomplete — do not commit broken code.

## Mandatory Checks

Before committing or reporting implementation complete, **always** run:

1. `npx vitest run` — all tests must pass
2. `npx next build` — production build must succeed (catches TypeScript errors, Turbopack module resolution, SSR bundling issues that `vitest` does not cover)

These are non-negotiable. A passing test suite alone is insufficient — the build can fail due to SSR-only issues (e.g., browser-only WASM modules bundled for server, type mismatches in non-test code).

## Architecture

**Stack:** Next.js 16 (App Router) + TypeScript 5.9 + Prisma 7 + PostgreSQL 16 + Auth.js v5 + Tailwind CSS 4 + shadcn/ui

### API Error Handling

See [docs/api/error-handling.md](./docs/api/error-handling.md) for the canonical API error envelope, HTTP status code semantics, and client consumption pattern.

### Proxy / Route Responsibility Boundary

The proxy (`src/proxy.ts` orchestrator + `src/lib/proxy/*` modules) is the
single ingress for every API request. It owns request-boundary concerns;
route handlers own application-layer concerns.

| Layer | Responsibility | Does NOT |
|-------|----------------|----------|
| `proxy.ts` + `src/lib/proxy/*` | session validation, baseline CSRF for cookie-bearing mutating requests (Origin), CORS preflight, IP access restriction, security headers, route classification | authorization (scope/role/ownership), business logic, Origin checks for cookie-LESS routes |
| `route.ts` | authorization, input validation (Zod), business logic, route-specific stricter checks (going beyond baseline), **Origin enforcement for pre-auth / no-cookie mutating routes** (proxy gate doesn't apply) | baseline CSRF for cookie-bearing requests (proxy handles), session cookie parsing |

**`src/lib/proxy/*` module layout** (each with a single responsibility):

- `route-policy.ts` — `classifyRoute(pathname): RoutePolicy` pure function. Use `ROUTE_POLICY_KIND` constants in comparisons (typo = compile error).
- `auth-gate.ts` — session validation + in-process session cache. Exposes `getSessionInfo`, `hasSessionCookie`. The session cookie is read only through `readSessionCookie` (`src/lib/auth/session/session-cookie.ts`), which mirrors Auth.js's own parse; every other reader of "which session is this" goes through it too.
- `cors-gate.ts` — Bearer-bypass route detection + preflight wiring.
- `csrf-gate.ts` — baseline CSRF (Origin) for cookie-bearing mutating requests. **Request-attribute-based, NOT path-classification-based** — fires whenever cookie + mutating method, regardless of route classification. This is what closes the "did this route call assertOrigin?" gap structurally.
- `security-headers.ts` — CSP / HSTS / X-Frame-Options application.
- `expected-user-gate.ts` — expected-user binding. `fetchApi` names the page's user in `x-passwd-expected-user`, bound once per page load by `ExpectedUserSync` (in `src/components/providers/session-provider.tsx`) to the first user `useSession` names; a later different user reloads the page instead of re-binding. The gate decides, before any route and for every method, on whose session the cookie is (`getSessionInfo`'s `identity`, from the same `/api/auth/session` field `useSession` reads), not on its validity: another user → 409 `SESSION_CHANGED` (`fetchApi` rejects with `SessionChangedError` and reloads); the named user (even one the session gate will refuse) → continue; no user → continue with every session cookie stripped from the request the route sees (Auth.js also answers "no user" when its own lookup throws, so the route must not re-read the cookie); session read failed → 503; ambiguous cookie → 401. Requests without the header or without a session cookie (Bearer, extension, CLI, SCIM) are not affected. It binds `fetchApi` requests only; a flow's own checks between awaits still decide whether it may continue.

**SSoT principle**: routes do NOT call `assertOrigin` for baseline CSRF — the proxy CSRF gate handles it for any cookie-bearing mutating request. Routes only call `assertOrigin` (or stricter variants) when they receive cookieless requests outside the proxy gate's threat model.

**KEEP-inline `assertOrigin` exceptions** (3 routes — pre-auth, cookieless):
- `src/app/api/auth/passkey/options/route.ts` — pre-auth challenge generation
- `src/app/api/auth/passkey/options/email/route.ts` — same
- `src/app/api/auth/passkey/verify/route.ts` — pre-auth verification (creates session as output; inbound request has none). WebAuthn `expectedOrigin` provides primary defense; inline assertOrigin is the early-reject defense-in-depth.

**Stricter route-level guard exception**: `src/app/api/vault/admin-reset/route.ts` keeps its post-baseline `if (!getAppOrigin()) return 500` check. The proxy CSRF gate (`assertOrigin`) already fails closed with a **403** when neither `APP_URL` nor `AUTH_URL` is set — there is no Host-header fallback anywhere. admin-reset goes further by returning a **500** in that case, surfacing it as a server misconfiguration (the endpoint must never run without an explicitly configured origin) rather than a generic 403.

**Internal fetch from proxy → route**: the proxy's only self-fetch is `getSessionInfo`'s GET to `/api/auth/session` (Tier A, non-mutating, so the CSRF gate does not apply). Audit rows are written in-process, not through a route: both the API session gate and the page redirect (`src/lib/proxy/page-route.ts`) call `auditSessionPasskeyBlock` (`src/lib/proxy/session-passkey-gate.ts`, Redis-shared limiter). Do not add a route for the proxy to call back into. Any such route is reachable by every session and lets callers write audit rows (see `#976`). If a mutating internal fetch is ever unavoidable, set `Origin: <self-origin>` explicitly, since Node fetch does not auto-set it and the CSRF gate would 403 it.

**Test mock implication**: existing route tests that mock `@/lib/auth/session/csrf` for routes in the REMOVE list have unused mocks after this refactor — remove them when convenient. Tests that asserted "cross-origin → 403" at the route level have been deleted; the same behavior is now tested in `src/__tests__/proxy.test.ts` at the orchestrator level.

### Authentication Flow

- Auth.js v5 (beta.30) with database session strategy (not JWT)
- Identity model: global User keyed by email, one active tenant per user (`User.tenantId`), multi-tenant access via `TenantMember`. See `docs/archive/review/email-uniqueness-design.md` for the ADR.
- Providers: Google OIDC + SAML 2.0 via BoxyHQ SAML Jackson (Docker container, NOT npm) + Passkey (WebAuthn) + Magic Link (email)
- Jackson exposes an OIDC interface; Auth.js connects as a standard OIDC provider
- Passkey sign-in: discoverable (passwordless) + email-based (non-discoverable security keys)
- PRF extension support for vault auto-unlock after passkey sign-in
- Route protection: `proxy.ts` (root, entry point + CSP) → `src/proxy.ts` (Next.js 16 proxy pattern)
- Protected routes (proxy middleware session check): `/dashboard/*`, `/api/passwords/*`, `/api/tags/*`, `/api/api-keys/*`, `/api/travel-mode/*`, `/api/directory-sync/*`, `/api/webauthn/*`, `/api/teams/*`, `/api/tenant/*`, `/api/sessions/*`, `/api/notifications/*`, `/api/audit-logs/*`, `/api/emergency-access/*`, `/api/share-links/*`, `/api/sends/*`, `/api/watchtower/*`, `/api/extension/*`, `/api/user/*`
- Route-handler auth (not middleware): `/api/vault/*`, `/api/folders/*`, `/api/admin/*`, `/api/maintenance/*`, `/api/scim/*`
- API key auth (no session): `/api/v1/*`
- Session cookie: `authjs.session-token` (dev) or `__Secure-authjs.session-token` (prod)
- Service Account tokens: `sa_` prefix Bearer tokens, validated in `authOrToken()` alongside existing `api_`/extension tokens
- MCP tokens: `mcp_` prefix, validated by dedicated `validateMcpToken()` in MCP route handlers
- JIT Access: SA self-service via `access-request:create` scope → admin approval → short-lived token

### Machine Identity (AI Agent Identity)

- Service accounts as first-class non-human identities with `sa_` prefix tokens
- MCP Gateway at `/api/mcp` — Streamable HTTP transport for AI tool integration
- OAuth 2.1 Authorization Code + PKCE for MCP client authentication
- Dynamic Client Registration (DCR, RFC 7591) at `/api/mcp/register` — clients register without pre-configuration; unclaimed clients expire after 15 min
- Refresh token rotation: each exchange issues a new token pair grouped by `familyId`; old access token revoked atomically; replay detection revokes the entire family
- Token revocation: `POST /api/mcp/revoke` (RFC 7009) — revokes access or refresh tokens; revoking a refresh token revokes the entire rotation family
- Cross-actor audit: `actorType` enum (HUMAN/SERVICE_ACCOUNT/MCP_AGENT/SYSTEM) on all audit log entries
- Zero-Knowledge CLI Decrypt (Phase 7): browser delegates entry metadata only (no passwords); CLI agent daemon holds vault key in memory, decrypts locally after server authorization check; credentials consumed in Unix pipe — never reach server or AI context
- CLI OAuth login: `passwd-sso login` uses OAuth 2.1 PKCE via DCR (public client `passwd-sso-cli`); `--token` flag for manual token paste fallback; credentials stored in `$XDG_DATA_HOME/passwd-sso/credentials` (JSON, mode 0o600)
- `checkAuth` rejects auth types without `userId` (service_account, mcp_token with null userId) via `hasUserId()` type guard — callers get `userId: string` guaranteed
- Scopes: `credentials:list` (metadata), `credentials:use` (authorize agent decrypt), `credentials:decrypt` (legacy alias → expanded to list+use at consent), `vault:unlock-data`, `passwords:read`, `passwords:write`
- Delegation session management: `POST/GET/DELETE /api/vault/delegation`, per-session revoke via `DELETE /api/vault/delegation/[id]`, authorization check via `GET /api/vault/delegation/check`

### E2E Encryption Architecture

All password data is encrypted **client-side** before reaching the server. The server never sees plaintext passwords.

- **Key derivation:** Master passphrase → PBKDF2 (600k iterations) → wrapping key → wraps a random 256-bit secret key
- **Domain separation:** Secret key → HKDF → encryption key (AES-256-GCM) + auth key (verification)
- **Storage:** `PasswordEntry` stores two encrypted blobs:
  - `encryptedBlob` — full entry data (title, username, password, url, notes, tags, generatorSettings)
  - `encryptedOverview` — summary for list view (title, username, urlHost, tags)
  - Both have separate IV (12 bytes) and authTag (16 bytes), stored as hex strings
- **Vault context:** `src/lib/vault/vault-context.tsx` provides `encryptionKey` to components after unlock
- **Crypto implementation:** `src/lib/crypto/crypto-client.ts` (Web Crypto API)

### API Endpoints

#### Auth & Passkey

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/auth/[...nextauth]` | GET, POST | Auth.js handlers |
| `/api/auth/passkey/options` | POST | Passkey discoverable auth options |
| `/api/auth/passkey/options/email` | POST | Email-based passkey auth options (non-discoverable) |
| `/api/auth/passkey/verify` | POST | Passkey authentication verify + session creation |

#### Vault

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/vault/setup` | POST | Initial master passphrase setup |
| `/api/vault/unlock` | POST | Verify passphrase, return encrypted key |
| `/api/vault/unlock/data` | POST | Return encrypted key data |
| `/api/vault/unlock/verify` | POST | Record client unlock presence (extension/iOS bearer) |
| `/api/vault/status` | GET | Check vault initialization status |
| `/api/vault/change-passphrase` | POST | Change master passphrase |
| `/api/vault/rotate-key` | POST | Rotate encryption key |
| `/api/vault/rotate-key/data` | GET | Bulk fetch entries for key rotation |
| `/api/vault/admin-reset` | POST | Tenant admin vault reset |
| `/api/vault/recovery-key/generate` | POST | Save recovery key encrypted data |
| `/api/vault/recovery-key/recover` | POST | Recover vault with recovery key (2-step: verify/reset) |
| `/api/vault/reset` | POST | Full vault deletion (last resort) |
| `/api/vault/delegation` | GET, POST, DELETE | Delegation session CRUD (list/create/revoke-all) |
| `/api/vault/delegation/[id]` | DELETE | Revoke single delegation session |
| `/api/vault/delegation/check` | GET | Authorization check for CLI agent decrypt |
| `/api/vault/ssh/sign-authorize` | POST | Authorize + audit a single SSH-agent signature |

#### Passwords & Entries

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/passwords` | GET, POST | List/create password entries |
| `/api/passwords/[id]` | GET, PUT, DELETE | CRUD single entry |
| `/api/passwords/[id]/restore` | POST | Restore from trash |
| `/api/passwords/[id]/attachments` | GET, POST | List/upload attachments |
| `/api/passwords/[id]/attachments/[attachmentId]` | GET, DELETE | Download/delete attachment |
| `/api/passwords/[id]/history` | GET | Entry version history |
| `/api/passwords/[id]/history/[historyId]` | GET | Single history record |
| `/api/passwords/[id]/history/[historyId]/restore` | POST | Restore from history |
| `/api/passwords/generate` | POST | Server-side secure password generation |
| `/api/passwords/bulk-archive` | POST | Bulk archive entries |
| `/api/passwords/bulk-restore` | POST | Bulk restore entries |
| `/api/passwords/bulk-trash` | POST | Bulk soft-delete entries |
| `/api/passwords/bulk-import` | POST | Bulk import entries |
| `/api/passwords/empty-trash` | POST | Permanently delete all trashed entries |

#### Tags & Folders

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/tags` | GET, POST | List/create tags |
| `/api/tags/[id]` | PUT, DELETE | Update/delete tag |
| `/api/folders` | GET, POST | List/create folders |
| `/api/folders/[id]` | PUT, DELETE | Update/delete folder |

#### Share Links & Sends

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/share-links` | GET, POST | List/create share links |
| `/api/share-links/[id]` | GET, DELETE | Get/revoke share link |
| `/api/share-links/[id]/content` | GET | Get shared content |
| `/api/share-links/[id]/access-logs` | GET | Share link access logs |
| `/api/share-links/mine` | GET | List own share links |
| `/api/share-links/verify-access` | POST | Verify share link access |
| `/api/sends` | POST | Create text send (list via `/api/share-links/mine?shareType=send`) |
| `/api/sends/file` | POST | Create file send |

#### Emergency Access

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/emergency-access` | GET, POST | List/create emergency access grants |
| `/api/emergency-access/[id]/accept` | POST | Accept grant invitation |
| `/api/emergency-access/[id]/approve` | POST | Approve access request |
| `/api/emergency-access/[id]/confirm` | POST | Confirm key exchange |
| `/api/emergency-access/[id]/decline` | POST | Decline access request |
| `/api/emergency-access/[id]/request` | POST | Request emergency access |
| `/api/emergency-access/[id]/revoke` | POST | Revoke grant |
| `/api/emergency-access/[id]/vault` | GET | Access grantor's vault |
| `/api/emergency-access/[id]/vault/entries` | GET | List grantor's vault entries |
| `/api/emergency-access/accept` | POST | Accept by token |
| `/api/emergency-access/pending-confirmations` | GET | List pending key confirmations |
| `/api/emergency-access/reject` | POST | Reject by token |

#### Teams

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/teams` | GET, POST | List/create teams |
| `/api/teams/[teamId]` | GET, PUT, DELETE | CRUD single team |
| `/api/teams/[teamId]/members` | GET, POST | List/add team members |
| `/api/teams/[teamId]/members/search` | GET | Search users for invitation |
| `/api/teams/[teamId]/members/[memberId]` | PUT, DELETE | Update role/remove member |
| `/api/teams/[teamId]/members/[memberId]/confirm-key` | POST | Confirm member key distribution |
| `/api/teams/[teamId]/members/[memberId]/approve` | POST | Approve a SCIM-pending membership (step-up; key-holding OWNER/ADMIN) |
| `/api/teams/[teamId]/members/[memberId]/reject` | POST | Reject a SCIM-pending membership (step-up) |
| `/api/teams/[teamId]/members/bulk-approve` | POST | Bulk approve SCIM-pending memberships (step-up; key-holding OWNER/ADMIN) |
| `/api/teams/[teamId]/members/bulk-reject` | POST | Bulk reject SCIM-pending memberships (step-up) |
| `/api/teams/[teamId]/member-key` | GET | Get own member encryption key |
| `/api/teams/[teamId]/rotate-key` | POST | Rotate team encryption key |
| `/api/teams/[teamId]/rotate-key/data` | GET | Bulk fetch entries for team key rotation |
| `/api/teams/[teamId]/rekey` | GET | List entries pending re-key after a rotation |
| `/api/teams/[teamId]/invitations` | GET, POST | List/create team invitations |
| `/api/teams/[teamId]/invitations/[invId]` | DELETE | Cancel invitation |
| `/api/teams/[teamId]/policy` | GET, PUT | Team security policy |
| `/api/teams/[teamId]/passwords` | GET, POST | List/create team password entries |
| `/api/teams/[teamId]/passwords/[id]` | GET, PUT, DELETE | CRUD single team entry |
| `/api/teams/[teamId]/passwords/[id]/restore` | POST | Restore team entry from trash |
| `/api/teams/[teamId]/passwords/[id]/favorite` | PUT, DELETE | Toggle team entry favorite |
| `/api/teams/[teamId]/passwords/[id]/attachments` | GET, POST | Team entry attachments |
| `/api/teams/[teamId]/passwords/[id]/attachments/[attachmentId]` | GET, DELETE | Team attachment download/delete |
| `/api/teams/[teamId]/passwords/[id]/attachments/[attachmentId]/migrate` | PUT | Migrate a legacy team attachment to a wrapped CEK (step-up) |
| `/api/teams/[teamId]/passwords/[id]/history` | GET | Team entry version history |
| `/api/teams/[teamId]/passwords/[id]/history/[historyId]` | GET | Team history record |
| `/api/teams/[teamId]/passwords/[id]/history/[historyId]/restore` | POST | Restore team entry from history |
| `/api/teams/[teamId]/passwords/[id]/rekey` | GET, POST | Re-key one team entry under the current team key (POST step-up) |
| `/api/teams/[teamId]/passwords/[id]/sa-grants` | GET, POST | List an entry's service-account grants with status / create or refresh a grant (wrapped ItemKey; step-up) |
| `/api/teams/[teamId]/passwords/[id]/sa-grants/[grantId]` | DELETE | Revoke a service-account grant (step-up) |
| `/api/teams/[teamId]/sa-grants` | GET | Every service-account grant in the team with status |
| `/api/teams/[teamId]/service-accounts` | GET | Service accounts bound to the team and their ECDH public keys |
| `/api/teams/[teamId]/service-accounts/manage` | GET, POST | Team SA management list with `managementEnabled` / create an SA bound to the team (POST step-up; tenant policy `allowTeamServiceAccountManagement`) |
| `/api/teams/[teamId]/service-accounts/[saId]` | GET, PUT, DELETE | View / edit, deactivate or reactivate / delete a team-bound SA (step-up; deactivate works with the policy off; reactivate and delete need no tenant footprint) |
| `/api/teams/[teamId]/service-accounts/[saId]/tokens` | GET, POST | List the SA's tokens with creator status / issue a team token (`vault:status`, `grants:read` only; step-up) |
| `/api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId]` | DELETE | Revoke a token of a team-bound SA (step-up; works with the policy off) |
| `/api/teams/[teamId]/service-accounts/[saId]/public-key` | PUT, DELETE | Register / clear a team-bound SA's ECDH public key (step-up; needs the current team key) |
| `/api/teams/[teamId]/passwords/bulk-archive` | POST | Bulk archive team entries |
| `/api/teams/[teamId]/passwords/bulk-restore` | POST | Bulk restore team entries |
| `/api/teams/[teamId]/passwords/bulk-trash` | POST | Bulk soft-delete team entries |
| `/api/teams/[teamId]/passwords/bulk-import` | POST | Bulk import team entries |
| `/api/teams/[teamId]/passwords/empty-trash` | POST | Empty team trash |
| `/api/teams/[teamId]/tags` | GET, POST | Team tags |
| `/api/teams/[teamId]/tags/[id]` | PUT, DELETE | Update/delete team tag |
| `/api/teams/[teamId]/folders` | GET, POST | Team folders |
| `/api/teams/[teamId]/folders/[id]` | PUT, DELETE | Update/delete team folder |
| `/api/teams/[teamId]/audit-logs` | GET | Team audit logs |
| `/api/teams/[teamId]/audit-logs/download` | GET | Download team audit logs |
| `/api/teams/[teamId]/webhooks` | GET, POST | Team webhooks |
| `/api/teams/[teamId]/webhooks/[webhookId]` | PUT, DELETE | Update/delete team webhook |
| `/api/teams/invitations/accept` | POST | Accept team invitation |
| `/api/teams/pending-key-distributions` | GET | Pending key distributions |

#### Tenant Admin

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/tenant/members` | GET | List tenant members |
| `/api/tenant/members/[userId]` | PUT | Change a tenant member's role (OWNER only) |
| `/api/tenant/members/[userId]/reset-vault` | POST | Admin vault reset |
| `/api/tenant/members/[userId]/reset-vault/[resetId]/revoke` | POST | Revoke vault reset |
| `/api/tenant/members/[userId]/passkeys` | GET, DELETE | List a member's passkeys (incl. ones registered in another tenant); DELETE revokes all of them and ends all their sessions/tokens (step-up) |
| `/api/tenant/members/[userId]/passkeys/[credentialId]` | DELETE | Revoke a member's passkey and end all their sessions/tokens (step-up) |
| `/api/tenant/role` | GET | Get current user's tenant role |
| `/api/tenant/policy` | GET, PUT | Tenant security policy |
| `/api/tenant/scim-tokens` | GET, POST | SCIM token management |
| `/api/tenant/scim-tokens/[tokenId]` | DELETE | Delete SCIM token |
| `/api/tenant/audit-logs` | GET | Tenant audit logs |
| `/api/tenant/audit-logs/download` | GET | Download tenant audit logs |
| `/api/tenant/breakglass` | GET, POST | Break Glass grant management |
| `/api/tenant/breakglass/[id]` | DELETE | Revoke Break Glass grant |
| `/api/tenant/breakglass/[id]/logs` | GET | Break Glass personal logs |
| `/api/tenant/webhooks` | GET, POST | Tenant webhooks |
| `/api/tenant/webhooks/[webhookId]` | PUT, DELETE | Update/delete tenant webhook |
| `/api/tenant/teams` | GET | Every team of the tenant (id, name, slug) for admin pick lists |
| `/api/tenant/teams/ownerless` | GET | Teams whose OWNER left the tenant, with assignable members |
| `/api/tenant/teams/[teamId]/owner` | POST | Assign the OWNER of an ownerless team (step-up; self-assign tenant OWNER only) |

#### Sessions & Notifications

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/sessions` | GET | List active sessions |
| `/api/sessions/[id]` | DELETE | Revoke session |
| `/api/notifications` | GET | List notifications |
| `/api/notifications/[id]` | DELETE | Dismiss notification |
| `/api/notifications/count` | GET | Unread notification count |

#### Audit Logs (Personal)

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/audit-logs` | GET | List personal audit logs |
| `/api/audit-logs/download` | GET | Download audit logs (CSV/JSONL) |
| `/api/audit-logs/export` | POST | Export audit log data |
| `/api/audit-logs/import` | POST | Import audit log data |

#### Watchtower (Security Audit)

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/watchtower/start` | POST | Start security scan |
| `/api/watchtower/hibp` | POST | Check password against HIBP |
| `/api/watchtower/alert` | GET, POST | Manage security alerts |

#### WebAuthn

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/webauthn/register/options` | POST | WebAuthn registration options |
| `/api/webauthn/register/verify` | POST | WebAuthn registration verify |
| `/api/webauthn/authenticate/options` | POST | WebAuthn auth options |
| `/api/webauthn/authenticate/verify` | POST | WebAuthn auth verify |
| `/api/webauthn/credentials` | GET | List WebAuthn credentials |
| `/api/webauthn/credentials/[id]` | DELETE | Delete WebAuthn credential |

#### SCIM 2.0

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/scim/v2/Users` | GET, POST | SCIM user provisioning |
| `/api/scim/v2/Users/[id]` | GET, PUT, PATCH, DELETE | SCIM single user |
| `/api/scim/v2/Groups` | GET, POST | SCIM group provisioning |
| `/api/scim/v2/Groups/[id]` | GET, PUT, PATCH, DELETE | SCIM single group |
| `/api/scim/v2/ServiceProviderConfig` | GET | SCIM service provider config |
| `/api/scim/v2/ResourceTypes` | GET | SCIM resource types |
| `/api/scim/v2/Schemas` | GET | SCIM schemas |

#### Directory Sync

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/directory-sync` | GET, POST | Directory sync config CRUD |
| `/api/directory-sync/[id]` | GET, PUT, DELETE | Single sync config |
| `/api/directory-sync/[id]/run` | POST | Trigger sync |
| `/api/directory-sync/[id]/logs` | GET | Sync logs |

#### Extension

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/extension/token` | POST | Issue extension token |
| `/api/extension/token/refresh` | POST | Refresh extension token |

#### Travel Mode

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/travel-mode` | GET | Travel mode status |
| `/api/travel-mode/enable` | POST | Enable travel mode |
| `/api/travel-mode/disable` | POST | Disable travel mode |

#### API Keys & REST API v1

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/api-keys` | GET, POST | API key management |
| `/api/api-keys/[id]` | DELETE | Delete API key |
| `/api/v1/passwords` | GET, POST | REST API v1 password CRUD |
| `/api/v1/passwords/[id]` | GET, PUT, DELETE | REST API v1 single entry |
| `/api/v1/tags` | GET | REST API v1 tag list |
| `/api/v1/vault/status` | GET | REST API v1 vault status |
| `/api/v1/sa/grants` | GET | Calling service account's entry grants with status (`grants:read`) |
| `/api/v1/sa/grants/[entryId]` | GET | Granted entry ciphertext + wrapped ItemKey; audited per fetch, 409 `SA_GRANT_NOT_LIVE` when not live (`grants:read`) |
| `/api/v1/openapi.json` | GET | OpenAPI 3.1 spec |

#### Service Accounts & Machine Identity

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/tenant/service-accounts` | GET, POST | List/create service accounts (POST step-up) |
| `/api/tenant/service-accounts/[id]` | GET, PUT, DELETE | CRUD single SA (DELETE = hard delete) |
| `/api/tenant/service-accounts/[id]/public-key` | PUT, DELETE | Register / clear the SA's ECDH public key; a change invalidates its grants (step-up) |
| `/api/tenant/service-accounts/[id]/tokens` | GET, POST | List/create SA tokens |
| `/api/tenant/service-accounts/[id]/tokens/[tokenId]` | DELETE | Revoke SA token |
| `/api/tenant/access-requests` | GET, POST | List/create JIT access requests (SA self-service via `sa_` token or admin via session) |
| `/api/tenant/access-requests/[id]` | GET | Access request detail |
| `/api/tenant/access-requests/[id]/approve` | POST | Approve + issue JIT token |
| `/api/tenant/access-requests/[id]/deny` | POST | Deny request |
| `/api/tenant/mcp-clients` | GET, POST | List/create MCP clients |
| `/api/tenant/mcp-clients/[id]` | GET, PUT, DELETE | CRUD single MCP client |
| `/api/mcp` | POST, GET | MCP Streamable HTTP (JSON-RPC) + SSE |
| `/api/mcp/authorize` | GET | OAuth 2.1 authorization (PKCE) |
| `/api/mcp/authorize/consent` | POST | Process OAuth consent form |
| `/api/mcp/token` | POST | OAuth 2.1 token exchange |
| `/api/mcp/register` | POST | Dynamic Client Registration (RFC 7591) |
| `/api/mcp/revoke` | POST | OAuth 2.1 token revocation (RFC 7009) |
| `/api/mcp/.well-known/oauth-authorization-server` | GET | OAuth discovery metadata |

#### Health & Infrastructure

| Endpoint | Methods | Purpose |
|----------|---------|---------|
| `/api/health/live` | GET | Liveness probe (always 200) |
| `/api/health/ready` | GET | Readiness probe (DB + Redis, 503 if unhealthy) |
| `/api/csp-report` | POST | CSP violation report endpoint |
| `/api/user/locale` | PUT | Update user locale preference |
| `/api/admin/rotate-master-key` | POST | Rotate server master key (admin-only, bearer token) |
| `/api/maintenance/purge-history` | POST | System-wide history purge (admin-only, bearer token) |
| `/api/maintenance/purge-audit-logs` | POST | System-wide audit log purge (admin-only, bearer token) |
| `/api/maintenance/dcr-cleanup` | POST | **DEPRECATED — returns 410 Gone.** DCR cleanup now runs in the `retention-gc-worker` process (the generic retention GC absorbed the former DCR-cleanup worker). Stub emits audit event for stale-cron detection; removed next minor. |

### i18n

- Framework: next-intl 4 with locale prefix "always" (`/ja/...`, `/en/...`)
- Default locale: `ja`
- Translation files: `messages/en.json`, `messages/ja.json`
- Routing: `src/i18n/routing.ts`, navigation helper: `src/i18n/navigation.ts`
- Use `useTranslations()` in components, import `useRouter` from `@/i18n/navigation`

## Key Patterns

### Prisma 7

- `prisma.config.ts` at project root uses `defineConfig()` — no `url` in `datasource` block of schema.prisma
- Requires `@prisma/adapter-pg` + `pg` (driver adapter pattern)
- dotenv must explicitly load `.env.local`: `config({ path: ".env.local" })`
- Singleton in `src/lib/prisma.ts` with `pg.Pool` adapter

### Next.js 16

- Route handler `params` must be awaited: `const { id } = await params`
- Proxy pattern: `proxy.ts` (root) + `src/proxy.ts` (logic)
- Standalone output for Docker deployment

### Validation

- Zod 4 schemas in `src/lib/validations.ts`
- Password generation: `symbols` is `z.string()` (concatenated symbol characters), not boolean

### Password Generator

- Settings stored per-entry in encrypted blob (not per-user DB column or localStorage)
- Symbol groups defined in `src/lib/generator/generator-prefs.ts` (6 groups with individual toggles)
- Server-side generation uses `node:crypto` randomBytes in `src/lib/generator/password-generator.ts`

### Docker Services

Six containers: `app` (Next.js, connects as `passwd_app` — NOSUPERUSER), `db` (PostgreSQL 16), `jackson` (BoxyHQ SAML Jackson), `redis` (Redis 7), `migrate` (one-shot Prisma migration, connects as `passwd_user` — SUPERUSER), `audit-outbox-worker` (outbox drain worker, connects as `passwd_outbox_worker` — NOSUPERUSER, least privilege)

Dev override adds: `mailpit` (local email testing on port 8025), `audit-outbox-worker` (outbox drain)

`docker-compose.workers.yml` (production) runs the bundled workers: `audit-outbox-worker`, `retention-gc-worker`, `audit-anchor-publisher` (`passwd_anchor_publisher`) and `audit-chain-verify-worker` (`passwd_audit_chain_verifier`, read-only); the last two load no `.env` and need their role passwords, the anchor keys and `DEPLOYMENT_ID` set. Kubernetes manifests for all four are in `infra/k8s/`.

**Database role separation**: The `app` service connects as `passwd_app` (NOSUPERUSER, NOBYPASSRLS) so RLS is enforced in dev. The `migrate` service connects as `passwd_user` (SUPERUSER, table owner) for DDL. The `audit-outbox-worker` service connects as `passwd_outbox_worker` (NOSUPERUSER, NOBYPASSRLS, least privilege — SELECT/UPDATE/DELETE on `audit_outbox`, INSERT on `audit_logs`, SELECT on `tenants` only). For local `npm run db:migrate`, set `MIGRATION_DATABASE_URL` in `.env.local` pointing to `passwd_user`.

**Audit outbox**: Audit events land in the `audit_outbox` table, drained into `audit_logs` by a separate worker process. There are two enqueue paths with different durability guarantees:
- `enqueueAuditInTx(tx, ...)` — enqueues within a caller-supplied transaction, giving true atomic-with-business-logic durability. Use this when an audit record must not survive/precede a rolled-back mutation (or be lost when the mutation commits).
- `logAuditAsync(...)` / `logAuditBulkAsync(...)` — the common route path. Emits a structured JSON log line synchronously (never throws), then enqueues to `audit_outbox` in its **own** transaction **after** the business transaction has committed. This is best-effort: a crash in the narrow window between the business commit and the enqueue loses the outbox row (the synchronous structured log still captured it).

The worker runs as `npm run worker:audit-outbox` (dev) or as the `audit-outbox-worker` Docker service. Without the worker, audit events accumulate in `audit_outbox` with status `PENDING` — the web app continues to function normally.

## Versioning

### Rules (SemVer)

Tags use `vX.Y.Z` format. Root `package.json` is the single source of truth — CLI and extension read from it automatically.

| Bump | When | Example |
|------|------|---------|
| **Major** (`X`) | Breaking API/schema change, auth flow change, encryption format change | `0.2.1` → `1.0.0` |
| **Minor** (`Y`) | New feature, new API endpoint, new UI page | `0.2.1` → `0.3.0` |
| **Patch** (`Z`) | Bug fix, refactor, dependency update, docs, chore | `0.2.1` → `0.2.2` |

While `0.x.y` (pre-1.0), Minor bumps may include breaking changes.

### Commit Prefix → Bump Mapping

| Prefix | Bump | Notes |
|--------|------|-------|
| `feat:` | Minor | New functionality |
| `fix:` | Patch | Bug fix |
| `refactor:` | Patch | No behavior change |
| `perf:` | Patch | Performance improvement |
| `chore:` | Patch | Tooling, deps, config |
| `docs:` | Patch | Documentation only |
| `feat!:` / `BREAKING CHANGE` | Major | Breaking change (any prefix with `!`) |

The highest bump wins when multiple commits are included in a release.

### Release Process (release-please)

Automated via [release-please](https://github.com/googleapis/release-please). Feature branches do NOT change version numbers.

```
feature PR → merge to main → release-please auto-updates Release PR
                            → merge Release PR → tag + GitHub Release created automatically
```

How it works:
1. Every push to main, release-please analyzes new conventional commits
2. It creates/updates a "Release PR" with version bump + CHANGELOG
3. The Release PR updates `package.json`, `cli/package.json`, `extension/package.json`, and `ios/project.yml` (`MARKETING_VERSION`, via `x-release-please-version` annotations) automatically
4. When you merge the Release PR, a GitHub Release + git tag is created
Config files: `release-please-config.json`, `.release-please-manifest.json`

### Manual Fallback

If release-please is unavailable, use `scripts/bump-version.sh`:

```bash
npm run version:bump           # Interactive — suggests version from git log
npm run version:bump -- 0.3.0  # Explicit version
```

### Version Locations

| Location | How it gets the version |
|----------|------------------------|
| `package.json` | Single source of truth (SSOT) |
| `cli/package.json` | Synced by `bump-version.sh` |
| `extension/package.json` | Synced by `bump-version.sh` |
| `ios/project.yml` (`MARKETING_VERSION` ×5 targets) | Synced by release-please generic updater (`# x-release-please-version` line annotations) and `bump-version.sh`; xcodegen propagates into Info.plist via `$(MARKETING_VERSION)`. `CURRENT_PROJECT_VERSION` (build number) stays manual |
| `cli/src/index.ts` | Reads `cli/package.json` at runtime via `createRequire` |
| `extension/manifest.config.ts` | Imports root `package.json` at build time |
| `src/lib/openapi-spec.ts` | Independent API version (`1.0.0`) — not synced |

CI `version-check` job validates consistency on every PR.
