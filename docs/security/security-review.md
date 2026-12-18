# Security Review

Last updated: 2026-04-12
Branch baseline: `main` (includes merged fixes from `fix/security-review-proxy-import`, `feat/tenant-team-scim-spec`, and the bridge-code exchange flow from `feature/extension-bridge-code-exchange`)

## 1. Authentication / Authorization Boundary

### Scope checked
- Proxy-level route gating (session vs Bearer bypass)
- API-level auth fallback (`authOrToken`)
- Extension token validation and scope enforcement
- Extension token issue/refresh/revoke route boundaries

### Checklist and result

1. Proxy only bypasses Bearer for intended routes  
Status: `PASS`  
Evidence:
- `src/lib/proxy/api-route.ts` allowlist includes:
  - `API_PATH.PASSWORDS`
  - `API_PATH.VAULT_UNLOCK_DATA`
  - `API_PATH.EXTENSION_TOKEN`
  - `API_PATH.EXTENSION_TOKEN_REFRESH`
- Exact-match restriction for extension token endpoints prevents unintended child-path bypass.
- `src/__tests__/proxy.test.ts` verifies refresh/revoke bypass and unknown child path non-bypass.

2. Protected APIs still require session when not in Bearer allowlist  
Status: `PASS`  
Evidence:
- `src/lib/proxy/api-route.ts` protected path block includes passwords/tags/orgs/audit/share/emergency/extension.
- `src/__tests__/proxy.test.ts` verifies non-allowlisted Bearer paths return `401`.

3. Bearer token is validated server-side (not trusted at proxy)  
Status: `PASS`  
Evidence:
- Proxy bypass is only pass-through; token validation happens at the route handler.
- `src/lib/auth/tokens/extension-token.ts` validates token hash, revocation, expiry.

4. Scope is enforced for token-based access  
Status: `PASS`  
Evidence:
- `src/lib/auth/session/auth-or-token.ts` enforces `requiredScope` for token path.
- Password list endpoint requires `passwords:read`: `src/app/api/passwords/route.ts`.
- Vault unlock data endpoint requires `vault:unlock-data`: `src/app/api/vault/unlock/data/route.ts`.

5. Token lifecycle boundaries are explicit  
Status: `PASS`  
Evidence:
- Issue (legacy direct) requires Auth.js session + recent-session step-up: `src/app/api/extension/token/route.ts`.
- Issue (bridge code) requires Auth.js session + recent-session step-up: `src/app/api/extension/bridge-code/route.ts`.
- Exchange consumes a one-time, server-side, atomically-claimed code (no session): `src/app/api/extension/token/exchange/route.ts`.
- Revoke requires valid Bearer token: `src/app/api/extension/token/route.ts` (DELETE handler).
- Refresh requires valid Bearer token + active DB session: `src/app/api/extension/token/refresh/route.ts`.

6. Bridge code exchange enforces server-side identity resolution  
Status: `PASS`  
Evidence:
- `userId`, `tenantId`, `scope` are read from the consumed `ExtensionBridgeCode` row, never from request body — see `src/app/api/extension/token/exchange/route.ts`.
- Atomic single-use enforcement via `updateMany({ where: { codeHash, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } })` returning `count === 0` on replay — same pattern as the existing optimistic-lock pattern in `src/app/api/extension/token/refresh/route.ts`.
- Failure paths (unknown code, replay, malformed body) log via pino without `logAudit` because no resolvable user/tenant is available.
- See `docs/architecture/extension-token-bridge.md` for the full threat-model write-up.

### Notes / residual risk
- `authOrToken` prioritizes session over token (`src/lib/auth/session/auth-or-token.ts`).  
  This is intentional (session = full app auth), but should remain a documented policy choice.
- Proxy session cache is now Redis-backed (`src/lib/auth/session/session-cache.ts`), with tombstone-based revocation propagation. This replaces the earlier in-process cache.

### Conclusion (Section 1)
- No blocking issue found in auth/authz boundary after current fixes.
- Current implementation matches intended model: proxy pass-through for limited Bearer routes + strict route-level token validation.

## 2. Token Lifecycle / Session Persistence

### Scope checked
- Extension token issue/refresh/revoke flow
- Expiry alarm and retry behavior
- Local persistence semantics (`chrome.storage.session`)

### Checklist and result

1. Expired token is invalidated locally  
Status: `PASS`  
Evidence:
- `extension/src/background/index.ts:271` (`ALARM_TOKEN_TTL`) calls `clearToken()`.
- `extension/src/background/index.ts:719` and `extension/src/background/index.ts:735` clear on access if `expiresAt` is past.

2. Refresh runs before expiry and handles transient/permanent failures  
Status: `PASS`  
Evidence:
- `extension/src/background/index.ts:157` schedules refresh at `expiresAt - REFRESH_BUFFER_MS`.
- `extension/src/background/index.ts:198` clears token on `401/403/404`.
- `extension/src/background/index.ts:202` and `extension/src/background/index.ts:210` retry 1 minute later for transient/network failures.

3. Revoke is executed on explicit clear/logout path  
Status: `PASS`  
Evidence:
- `extension/src/background/index.ts:726` (`CLEAR_TOKEN`) calls `revokeCurrentTokenOnServer()`.
- `extension/src/background/index.ts:229` uses `DELETE /api/extension/token` with Bearer token.

4. Persistence behavior is explicit and bounded  
Status: `PASS (design-dependent)`  
Evidence:
- `extension/src/lib/session-storage.ts:2` documents `chrome.storage.session` usage.
- `extension/src/lib/session-storage.ts:42` clears stored state on clear.
- `extension/src/background/index.ts:105` persists token + `vaultSecretKey` for SW restart recovery.
- `extension/src/background/index.ts:49` sets session storage access level to `TRUSTED_CONTEXTS` (best-effort hardening).

5. Vault unlocked state is not carried across token rotation  
Status: `PASS`  
Evidence:
- `extension/src/background/index.ts:710` forces `clearVault()` when `SET_TOKEN` receives a different token value.
- `extension/src/__tests__/background.test.ts:211` verifies relock on token change.

### Notes / residual risk
- `vaultSecretKey` is encrypted with an ephemeral AES-256-GCM key before being persisted to `chrome.storage.session` (`extension/src/lib/session-crypto.ts`, `extension/src/lib/session-storage.ts`).
  - The wrapping key is generated via `crypto.subtle.generateKey()` with `extractable: false` and held only in memory.
  - On service worker restart, the ephemeral key is lost and the stored ciphertext becomes undecryptable: the vault re-locks and needs the passphrase again.
- The bearer `token` is persisted **plain**: it must survive a service worker restart so the extension stays connected. The compensating control is DPoP sender-binding — the token is bound to a non-extractable key in IndexedDB, and hydrate restores the token only when that key's thumbprint matches the stored `cnfJkt` (design: `docs/archive/review/long-lived-client-login-plan.md` C11).
  - Accepted exposure: any trusted extension context (popup, options, offscreen) can read the plain token while its family is valid; without the DPoP key the token is not usable elsewhere.
- `chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })` keeps both out of web pages and content scripts.
  **Decision:** wrap `vaultSecretKey` with the ephemeral key (it must not survive SW death); keep `token` plain and DPoP-bound (it must).

### Conclusion (Section 2)
- No immediate logic bug found.
- Current implementation is consistent with the chosen model: the connection (plain, DPoP-bound token) survives SW restarts; the unlocked vault (ephemeral-key-wrapped `vaultSecretKey`) does not.

## 3. Input / Metadata Sanitization

### Scope checked
- Import-origin filename handling written into audit metadata
- Validation order and fallback behavior

### Checklist and result

1. Filename metadata is sanitized before audit persistence  
Status: `PASS`  
Evidence:
- `src/app/api/passwords/route.ts:145` strips control chars and null bytes.
- `src/app/api/passwords/route.ts:148` replaces `/` and `\\` with `_`.
- `src/app/api/passwords/route.ts:150` truncates to 255.

2. Sanitization behavior is tested with adversarial inputs  
Status: `PASS`  
Evidence:
- `src/app/api/passwords/route.test.ts:518` control/null-byte case.
- `src/app/api/passwords/route.test.ts:554` empty-after-sanitize case.
- `src/app/api/passwords/route.test.ts:591` max-length truncation case.

### Notes / residual risk
- Sanitization currently applies to import filename metadata path only.
- If other user-provided header fields are added in future audit metadata, same normalization should be reused.

### Conclusion (Section 3)
- Current import filename metadata handling is robust enough for audit display/log storage.

## 4. Cryptography / Key Handling

### Scope checked
- KDF parameters and key hierarchy
- AAD binding
- Runtime zeroization behavior

### Checklist and result

1. KDF and key hierarchy are explicit and domain-separated  
Status: `PASS`  
Evidence:
- `src/lib/crypto/crypto-client.ts` PBKDF2 iterations = `600_000`; distinct HKDF info labels; separation of wrapping/encryption/auth usage.

2. Entry ciphertext is context-bound with AAD  
Status: `PASS`  
Evidence:
- `src/lib/crypto/crypto-aad.ts` — personal, org, and attachment AAD builders.

3. Secret material is zeroized in key paths  
Status: `PASS (partial)`  
Evidence:
- Web app lock clears `secretKeyRef` and unload cleanup: `src/lib/vault/vault-context.tsx`.
- Extension unlock zeroes temporary secret: `extension/src/background/index.ts`.

### Notes / residual risk
- Extension `vaultSecretKey` is held in memory and persisted to `chrome.storage.session` via envelope encryption (AES-256-GCM with a non-extractable ephemeral key; see Section 2 notes).
  Plaintext secret is never written to storage. The residual risk is limited to in-memory exposure during an active session.

### Conclusion (Section 4)
- Crypto primitives and AAD usage are solid.
- Extension vault secret persistence uses envelope encryption; residual risk is limited to in-memory exposure.

## 5. Audit Log Integrity / Traceability

### Scope checked
- Import/export summary actions
- Parent-child linkage for bulk/import-derived entry actions
- Logging robustness

### Checklist and result

1. Import summary event is recorded explicitly  
Status: `PASS`  
Evidence:
- `src/app/api/audit-logs/import/route.ts:40` logs `ENTRY_IMPORT`.
- Metadata includes requested/success/failed counts (`src/app/api/audit-logs/import/route.ts:43`).

2. Entry-level logs from import include parent action marker  
Status: `PASS`  
Evidence:
- `src/app/api/passwords/route.ts:156` sets `parentAction: ENTRY_IMPORT` on import-derived `ENTRY_CREATE`.

3. Audit write failures do not break primary operation  
Status: `PASS`  
Evidence:
- `src/lib/audit/audit.ts` writes audit events to the durable `audit_outbox` Postgres table inside the same DB transaction as the originating business write, so commit atomicity guarantees no audit loss for successfully committed operations.
- A separate `audit-outbox-worker` process (`src/workers/audit-outbox-worker.ts`) drains pending rows with exponential backoff capped at `max_attempts` (default 8). Permanently failed rows are dead-lettered both as an `AUDIT_OUTBOX_DEAD_LETTER` audit row (via `writeDirectAuditLog()`) and via the pino dead-letter logger (`_logType: "audit-dead-letter"`) for external alerting.
- Tamper-evident hash chaining (`src/lib/audit/audit-chain.ts`, schema in `prisma/migrations/20260413110000_add_audit_chain/`) protects committed `audit_logs` rows from undetected modification or deletion. The verify endpoint `/api/maintenance/audit-chain-verify` recomputes the chain and reports breaks. The hourly verify worker connects as `passwd_audit_chain_verifier` (migrations `20261114000400_audit_chain_verifier_role`, `20261218000000_audit_purge_watermark`): column-level SELECT on thirteen columns of `tenants`, `audit_chain_anchors` and `audit_logs`, EXECUTE on the two `rls_bypass_*` functions, `CONNECTION LIMIT 10`, no write, no other column or table. In production it requires `AUDIT_CHAIN_VERIFY_DATABASE_URL` and has no `DATABASE_URL` fallback.
- External sink delivery is pluggable via the `AuditDeliverer` interface in `src/workers/audit-delivery.ts` (current concrete deliverers: webhook / SIEM HEC (Splunk HTTP Event Collector–compatible protocol; vendor-neutral) / S3-object).

### Notes / residual risk
- The verifier role bounds tables, columns and writes. It does not bound tenant scope: the role can set the bypass GUCs itself and then read those thirteen columns, `metadata` included, for every tenant. Like every role it can take advisory locks, whose keys are public constants, and so stall the anchor publisher. It also keeps what PostgreSQL grants `PUBLIC` and this project does not revoke: temporary tables in the database, large objects and `NOTIFY`, so "no write" means no write to an application table or sequence. Role-level timeouts are not set because a session can override them; the connection limit is enforced by the server.
- AUDIT_OUTBOX_DEAD_LETTER metadata includes a 256-char truncated `lastError` from the failing write (`src/workers/audit-outbox-worker.ts:451`); this is intended for operator diagnostics and bypasses the standard `METADATA_BLOCKLIST`. Adding blocklist scrubbing to `lastError` is tracked as a follow-up.
- Further compliance-grade hardening (e.g., external WORM-backed sink) is not implemented; the existing AuditDeliverer interface is the integration seam if needed.

### Conclusion (Section 5)
- Current audit model is a durable transactional outbox combined with a tamper-evident hash chain on `audit_logs`, providing atomicity with the business write and detection of post-commit modification.
- Further compliance-grade hardening (e.g., WORM-backed external sinks) is delegated to operators via the `AuditDeliverer` integration seam rather than implemented in-app.

## 6. Test Coverage Review (Current Security Findings)

### Result summary
- Section 1/2/3 findings are now covered with targeted tests.
- No immediate critical gap remains for the issues raised in this review cycle.
- Section 7 (tenant/RLS) added 2026-02-27 with full review coverage.

### Covered by tests
- Proxy Bearer bypass scope and non-bypass behavior: `src/__tests__/proxy.test.ts`.
- Import filename sanitization path: `src/app/api/passwords/route.test.ts`.
- Extension refresh failure/retry branches (`429`/`5xx`): `extension/src/__tests__/background.test.ts`.
- Extension `CLEAR_TOKEN` revoke + local clear flow: `extension/src/__tests__/background.test.ts`.
- Exact-match restriction regression for extension token child paths: `src/__tests__/proxy.test.ts`.

### Remaining recommended additions (non-blocking)
- None for the findings in this review cycle.

### Final conclusion
- Current state is acceptable for continuing development.
- `vaultSecretKey` persistence policy is fixed: keep `chrome.storage.session` for extension UX.
- All 7 sections PASS (Section 7 added 2026-02-27).

## 7. Multi-Tenant Isolation / Row Level Security (2026-02-27)

### Scope checked
- FORCE ROW LEVEL SECURITY on all tenant-scoped tables
- Tenant context propagation (`SET LOCAL app.tenant_id`)
- `withBypassRls` allowlist enforcement
- IdP claim sanitization and tenant lookup
- Bootstrap tenant migration

### Checklist and result

1. FORCE RLS applied to all 52 tenant-scoped tables
Status: `PASS`
Evidence:
- Migration applies `ALTER TABLE ... FORCE ROW LEVEL SECURITY` to all 52 tables.
- Every bypass names a grant (`BYPASS_GRANT` in `src/lib/tenant-rls-grants.ts`), which writes its tables to `app.bypass_tables`. Every policy admits a bypassed row only through `public.rls_bypass_admits('<own table>')` (migration `20261019000000_rls_bypass_admits_report_mode`). The control is **enforcing** (`public.rls_bypass_enforced()` returns true since migration `20261114000500_rls_bypass_enforce`): a bypassed statement that examines a row of an ungranted table raises a WARNING and is then refused with SQLSTATE 42501 (`RLS_BYPASS_NOT_GRANTED: <table>`). The pool listener logs the WARNING as `rls.bypass_not_granted` and the refusal itself as `rls.bypass_refused`, and CloudWatch counts both (`RlsBypassNotGranted`), so a refusal a caller caught is still visible. The refusal line is taken from the error the server always delivers, so it survives a `client_min_messages` above `warning` that keeps the WARNING from the client (#1048); in report mode only the WARNING exists. This is a fail-closed gate against code that sets the bypass through `setBypassGucs` with a grant that omits a table; its limits are listed under "Notes / residual risk" below.
- `scripts/checks/check-bypass-rls.mjs` CI guard: an allowlist (101 entries in `ALLOWED_USAGE`, including the helper's own definition) of files that may call `withBypassRls`. It also checks that each call names a `BYPASS_GRANT` member, and that the models the call reaches are in that grant. A writer rule confines bypass-GUC writes to `tenant-rls.ts` / `tenant-rls-grants.ts`. A pool rule confines connection construction to `src/lib/db/pool-factory.ts`, so every connection carries the report listener. A function rule bars code-created database functions. This is a partial, development-time preventive control: code the analysis does not follow is left to the database, which refuses it.
- `assertNoActiveRlsContext` in `src/lib/tenant-rls.ts` refuses to open an RLS context while another is active, so team auth (`requireTeamMember` opens its own `withTeamTenantRls`) cannot run nested under an RLS wrapper; pinned by `src/lib/auth/access/team-auth.rls-nesting.test.ts`. That runtime guard is the enforcement boundary for nesting. A refusal is logged (`rls.nesting_refused`), and it marks the outer context: the outer `withTenantRls`/`withBypassRls` throws when its callback returns, so the outer transaction rolls back even if the caller swallowed the inner error (#909, #910). This covers a nested context, not an audit emit: `logAuditAsync` inside a context is refused by `src/lib/audit/audit.ts` before any opener runs, logged as `audit-refused`, and the outer transaction still commits without that audit row (the in-context path is `logAuditInTx`). The remaining limits are nested work detached from the callback and refused after the outer transaction committed, and a caller that catches the outer error; both are logged. The `scripts/checks/check-rls-nesting.mjs` CI guard is a limited development aid that reports nesting it can see before it reaches runtime; code it does not follow is left to the runtime guard. A nested context it misses fails the request and never crosses a tenant.
- Both CI guards resolve calls through the type-checked Program over every own code file on disk not declared non-production, and refuse a set of forms that would hide what a call runs (`scripts/checks/lib/soundness.mjs`, G1-G7). Those rules make the guards' analysis tractable; they do not make it complete. The guards do not follow, among others, the iterator protocol, implicit conversions, Proxy traps, decorators, an own function a library was given and invokes later, or own code reached through a library-typed slot in forms the rules do not name.

2. Tenant context is set via session-local variable
Status: `PASS`
Evidence:
- `src/lib/tenant-rls.ts` uses `SET LOCAL app.tenant_id` within transaction scope.
- `src/lib/prisma.ts` Proxy (L143-153) correctly handles nested `$transaction` by reusing active RLS-scoped tx.

3. IdP claim values are sanitized before use as tenant identifiers
Status: `PASS`
Evidence:
- `src/lib/tenant/tenant-claim.ts` strips C0/C1/DEL control characters (`[\x00-\x1f\x7f-\x9f]`).
- Length limit: 255 characters max.
- Whitespace-only values rejected.
- Non-string types rejected.
- Reserved slug prefixes (`bootstrap-`, `u-`) get `t-` prepended.

4. Tenant lookup resolves only through the claim registry (not user-controlled `id`)
Status: `PASS`
Evidence:
- `src/lib/tenant/tenant-management.ts`'s `resolveTenantByClaim` / `findOrCreateTenantForClaim` are the only readers/writers of tenant-claim resolution; both key on the normalised claim (`normalizeTenantClaim`), never the raw IdP-asserted value.
- `findOrCreateTenantForClaim` serialises concurrent creation for the same claim with `advisoryXactLock` (`pg_advisory_xact_lock`) keyed on the normalised claim, taken before the row is read — a second concurrent caller observes the first's committed row instead of racing into a unique-constraint abort.
- `TenantClaim.claim` is `@unique @db.VarChar(255)` on the normalised form, so at most one tenant can ever own a given claim.

5. Bootstrap tenant migration is complete and uses `isBootstrap` flag
Status: `PASS`
Evidence:
- `src/auth.ts` checks `existingTenant?.isBootstrap` (not slug prefix).
- Bootstrap migration covers all 15 tenant-scoped data tables.
- `src/lib/auth/session/auth-adapter.ts` sets `isBootstrap: true` on bootstrap tenant creation.

### Notes / residual risk
- `withBypassRls` is allowlisted for 101 files (`ALLOWED_USAGE` in `scripts/checks/check-bypass-rls.mjs`). Each bypasses RLS intentionally for cross-tenant operations (audit writes, tenant resolution, admin key rotation, passkey sign-in, etc.).
- A bypass that reaches a table outside its grant is refused (42501) and reported (`rls.bypass_not_granted` and `rls.bypass_refused`). The refusal depends on the query plan: it fires when the statement examines a row of the table, so a statement that examines no row raises nothing, and a plan change can refuse a statement that never reported. The un-flip (`docs/operations/deployment.md`, "Un-flip") is the emergency lever; it removes the refusal for every bypass until the function is restored.
- **Not covered by the enforcement (#921):**
  - for the count, not the refusal: a refusal caught inside SQL by an `EXCEPTION` handler that does not re-raise never reaches the client, so only its WARNING is counted, and not at all under a raised `client_min_messages`. Members: `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prosrc ~* 'EXCEPTION\s+WHEN' AND n.nspname NOT IN ('pg_catalog','information_schema')`; today every one re-raises;
  - code that writes `app.bypass_tables` itself (a grant it sets is the grant it gets; the writer rule of `check-bypass-rls.mjs` is a development-time aid);
  - superuser or `BYPASSRLS` connections, which RLS does not bind;
  - `SECURITY DEFINER` bodies whose owner is RLS-exempt: in dev and CI the table owner is a superuser, so the bodies run exempt there and the refusal is not exercised by them (on RDS the owner is NOBYPASSRLS and they are bound);
  - the `enforce_tenant_id_from_context` trigger's bypass short-circuit;
  - tables without RLS, and FK cascades.
- `tenants` is under FORCE RLS with `tenants_tenant_isolation` (#923): a statement sees a tenant row under a bypass whose grant names `tenants`, or the row of the tenant its scope set. Tenant resolution at sign-in reads it under named bypass grants.
- Bootstrap tenant migration requires the bootstrap tenant to have one active member, and moves only the migrating user's rows: the rows with no user column (password history, emergency-access key pairs, share access logs) are moved through their parent, so a deactivated member's rows stay behind. Multi-user bootstrap tenants are otherwise not supported.

### Conclusion (Section 7)
- Multi-tenant isolation is enforced at DB level via FORCE RLS with CI guard scripts.
- IdP claim sanitization prevents injection and spoofing vectors.
- No blocking issue found.
