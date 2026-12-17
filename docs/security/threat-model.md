# Threat Model (STRIDE)

This document presents a systematic STRIDE-based threat analysis for passwd-sso.

Last updated: 2026-06-13

---

## 1. Asset Inventory

| Asset | Sensitivity | Storage location |
| --- | --- | --- |
| Vault entries (passwords, notes, cards) | Critical | PostgreSQL (ciphertext only) |
| Secret key (256-bit AES) | Critical | Client memory only (never sent to server) |
| Wrapping key (derived from passphrase) | Critical | Ephemeral in client memory |
| Team symmetric key (TeamKey) | Critical | Wrapped per-member via ECDH; ciphertext in DB |
| ItemKey (per-entry key) | Critical | Wrapped by TeamKey; ciphertext in DB |
| ECDH private key | Critical | Wrapped by secretKey; ciphertext in DB |
| Recovery key | Critical | User-held (never stored on server) |
| Passphrase verifier hash | High | DB (HMAC-peppered) |
| Auth hash | High | DB (SHA-256 of HKDF-derived auth key) |
| Session tokens | High | DB + cookie |
| Extension bearer token | High | DB + chrome.storage.session (plain, so the connection survives an SW restart; DPoP-bound to a non-extractable key in IndexedDB; `TRUSTED_CONTEXTS` only) |
| CLI OAuth refresh token | High | DB + `$XDG_DATA_HOME/passwd-sso/credentials` (JSON, mode 0o600) |
| WebAuthn credentials | High | DB (public key + credential ID) |
| Extension passkey private keys | Critical | Encrypted in DB entry blob (AES-256-GCM, wrapped by vault secret key) |
| iOS mobile tokens (access + refresh) | High | DB (hashed) + iOS Keychain (`WhenUnlockedThisDeviceOnly`); DPoP-bound to a Secure Enclave key |
| iOS bridge key | Critical | iOS Keychain access group (`biometryCurrentSet`); wraps the cached vault key |
| iOS encrypted entry cache | Critical | App Group container (AES-256-GCM under vault key; counter + install-UUID bound via AAD) |
| PRF-derived vault key | Critical | Ephemeral in client memory |
| Audit logs | Medium | PostgreSQL |
| Account salt | Low | DB (public parameter) |
| KDF parameters | Low | DB (public parameter) |

## 2. Trust Boundaries

```text
TB1: Client <-> Server
     Browser/Extension communicates with Next.js over HTTPS.
     Client performs all encrypt/decrypt; server sees ciphertext only.

TB2: Server <-> Database
     Next.js connects to PostgreSQL via TLS.
     Row Level Security (FORCE RLS) enforces tenant isolation.

TB3: Server <-> Redis
     Rate limiting and session caching.

TB4: Server <-> SAML Jackson
     BoxyHQ Jackson container provides SAML-to-OIDC bridge.
     Runs as a separate Docker container on internal network.

TB5: Extension <-> Web App
     Extension communicates with web app via extension token (Bearer).
     Token issued via Auth.js session, validated server-side per request.
     Token delivery uses window.postMessage (ISOLATED world content script).
     Because postMessage is observable by same-origin main-world scripts,
     this channel is treated as exposure-minimized but not confidentiality-isolated.

TB6: Client <-> WebAuthn Authenticator
     Browser mediates credential creation/assertion via navigator.credentials API.
     PRF extension provides vault key derivation material.

TB7: Extension Passkey Provider (MAIN world <-> content script <-> Service Worker)
     Extension intercepts navigator.credentials.get/create in the MAIN world.
     Messages cross two isolated world boundaries via postMessage (MAIN→ISOLATED)
     and chrome.runtime.sendMessage (ISOLATED→SW).
     rpId is validated against sender.tab.url at the SW boundary (not payload).

TB8: iOS Host App <-> AutoFill Extension (App Group + shared Keychain)
     Separate processes share an App Group container (encrypted entry cache,
     wrapped vault key, rollback flags — ciphertext only) and a Keychain access
     group holding the biometry-gated bridge key. The plaintext vault key is
     never persisted; each fill reconstructs it behind a fresh Face ID prompt
     and zeroes it after use. Cache reads verify a Keychain-held counter and
     install UUID via AEAD-bound AAD; rejected caches produce HMAC rollback
     flags drained by the host app to /api/mobile/cache-rollback-report.
     Server communication is DPoP-bound to a Secure Enclave P-256 key
     (see docs/architecture/ios-app.md).
```

## 3. STRIDE Analysis

### 3.1 Spoofing

| Threat | Component | Mitigation | Residual risk |
| --- | --- | --- | --- |
| S1: Attacker impersonates user via stolen session | TB1 | Auth.js database sessions with configurable expiry; HttpOnly Secure cookies; session invalidation on password change | Session theft via XSS (mitigated by CSP nonce + strict-dynamic) |
| S2: Attacker forges SSO assertion | TB4 | SAML signature validation by Jackson; OIDC token validation by Auth.js | Compromised IdP could issue valid tokens |
| S3: Attacker replays extension token | TB5 | Token hashed (SHA-256) before DB storage; expiry enforced; single-use refresh | Token window between issue and expiry |
| S4: Attacker spoofs WebAuthn assertion | TB6 | Origin and RP ID validation; challenge freshness; signature verification | None (WebAuthn protocol provides strong anti-spoofing) |
| S6: Malicious page spoofs rpId in passkey bridge message | TB7 | SW reads sender URL from Chrome runtime (`sender.tab.url`), not from message payload; `isSenderAuthorizedForRpId` validates rpId is a registrable suffix of page hostname | MAIN world attacker can send arbitrary postMessage payload — rpId payload is untrusted by design |
| S5: Cross-tenant data access | TB2 | FORCE ROW LEVEL SECURITY on all 52 tenant-scoped tables; tenant context via SET LOCAL | RLS bypass in 101 allowlisted files (CI-guarded); each bypass names a table grant that the database checks once per statement for each RLS table the statement examines, and refuses (42501, reported as `rls.bypass_not_granted` and `rls.bypass_refused`) a statement that reaches a table outside it (#921, #1048); the limits are in `security-review.md` section 1 |

> **RLS enforcement**: The application runtime connects as `passwd_app` (NOSUPERUSER, NOBYPASSRLS), ensuring RLS policies are enforced in all environments including development. Migrations run as `passwd_user` (SUPERUSER) which owns the tables. The `app.bypass_rls` GUC is used by 101 allowlisted files for cross-tenant operations (CI-guarded by `scripts/checks/check-bypass-rls.mjs`, a partial development-time control). Each bypass also sets `app.bypass_tables` from its grant, and every policy admits a bypassed row only through `public.rls_bypass_admits(<own table>)`. The database reports an ungranted reach and refuses it with 42501 (`public.rls_bypass_enforced()` is true); the limits of that refusal are in [security-review.md](./security-review.md) section 1. See [deployment guide](../operations/deployment.md) for production role setup.

### 3.2 Tampering

| Threat | Component | Mitigation | Residual risk |
| --- | --- | --- | --- |
| T1: Server modifies encrypted vault data | TB2 | AES-256-GCM provides authenticated encryption; AAD binds ciphertext to entry/user IDs | Server could delete entries (availability, not integrity) |
| T2: Attacker swaps ciphertext between entries | TB2 | AAD scopes (PV, OV, AT, IK, AW, TW) bind ciphertext to specific IDs; transplant detected on decrypt. Live team entry readers verify the `OV` AAD whatever `aadVersion` the server reports; a history restore refuses a row below `aadVersion` 1 (client before decrypting, server `HISTORY_ROW_LEGACY`) and writes the entry at `aadVersion` 1; the refusal is binding because the re-key pass re-seals such a history row without AAD under the new ItemKey at label 0 and opens the rest at strict AAD (server `REKEY_HISTORY_LEGACY` for a body that changes a history row's `aadVersion` label) (whitepaper §6.2) | Legacy pre-AAD (`aadVersion` 0) ciphertexts carry no binding: the paths that upgrade a live entry to AAD 1 (the rotation's v0 re-seal, the re-key of the live entry, the v0→v1 upgrade), the re-key of a legacy history row (re-sealed still unbound, label 0) and the history view open whatever no-AAD ciphertext under the same key the server presents; neither history restore nor the re-key of a history row is an upgrade path |
| T3: Attacker modifies KDF parameters in DB | TB2 | Client validates minimum iterations (600k for PBKDF2); kdfType validated against known values | Attacker could set iterations to minimum (600k) — acceptable floor |
| T4: Man-in-the-middle modifies API responses | TB1 | HTTPS with HSTS; CSP prevents mixed content | Compromised TLS CA |
| T5: Extension content script injection | TB5 | Content scripts use plain JS (no eval); manifest restricts host permissions | Compromised extension update (mitigated by Chrome Web Store review) |
| T6: A team member with `TEAM_UPDATE` rewrites entry content through the re-key pass or attachment migrate | Server | Both require `TEAM_UPDATE` and step-up, are rate-limited per (team, user), re-check the role inside the transaction, refuse unless the submitted history/attachment sets and snapshots match the locked rows, and write their audit row in the same transaction (`TEAM_ENTRY_REKEY` per entry). Such a member can already edit entries | The re-key POST and migrate replace history-row and attachment ciphertext with content the client chose; history rows and attachments keep their original attribution (creator / `changedBy`), so the rewrite is attributable only through the audit log |
| T7: A client marks an entry re-keyed without changing its key | Server | The server refuses a reused `itemKeyVersion` (recomputed from a never-lowered high-water) and a reused ItemKey wrap IV, and checks set completeness | The re-key marker attests the client's claim to have re-keyed; the server cannot verify that the new ItemKey differs from the old one (it never sees either) |

### 3.3 Repudiation

| Threat | Component | Mitigation | Residual risk |
| --- | --- | --- | --- |
| R1: User denies performing sensitive action | Server | Audit log records actorId, action, IP, user-agent, timestamp for all sensitive operations; written via durable `audit_outbox` table (atomic with the business write on the `enqueueAuditInTx` path; the common `logAuditAsync` route path emits a synchronous structured log then enqueues post-commit, best-effort), drained by `audit-outbox-worker` with exponential backoff capped at `max_attempts` (default 8); permanent failures emit an `AUDIT_OUTBOX_DEAD_LETTER` audit row + pino dead-letter log. See §5 bullet 3. | `lastError` in `AUDIT_OUTBOX_DEAD_LETTER` metadata bypasses `METADATA_BLOCKLIST` (256-char truncation; operator-diagnostics only) — scrubbing tracked as follow-up |
| R2: Admin denies modifying team membership | Server | Audit log with TEAM_MEMBER_ADD/REMOVE actions; extractRequestMeta captures IP/UA | Same as R1 |
| R3: Emergency access activation without consent | Server | Configurable waiting period; email notification on request; audit trail for approve/activate | Owner must actively monitor email |
| R4: A holder carries an entry through a rotation on an unverifiable claim | Server | An `undecryptable` or `key_invalid` carry is accepted only from a holder of the entry's key version (`not_held` only from a non-holder, server-verified); every carried entry is audited with its reason and the actor, and stays in the pending count | The server cannot verify the claim. The entry stays on its old team key and ItemKey, readable to every holder of that version (departed members included), until another holder re-keys it |

### 3.4 Information Disclosure

| Threat | Component | Mitigation | Residual risk |
| --- | --- | --- | --- |
| I1: Server database breach exposes passwords | TB2 | All vault data is E2E encrypted client-side; server stores ciphertext only | Attacker with DB access sees encrypted blobs, not plaintext |
| I2: Memory dump reveals secret key | Client | Web Crypto non-extractable keys where possible; explicit zeroization on lock/unload | JavaScript GC timing is non-deterministic |
| I3: Extension persists vault key / token | TB5 | `vaultSecretKey` is AES-256-GCM encrypted with an ephemeral non-extractable `CryptoKey` before storage in `chrome.storage.session`; if the SW is terminated the in-memory key is lost → encrypted blob becomes unreadable → vault re-locks (passphrase required, no reconnect). `token` is stored **plain** (it must survive SW restart — see `docs/architecture/client-reauth-timing.md`); the compensating control is DPoP sender-binding (non-extractable IDB key) | `token` is readable by any trusted extension context (popup, options, offscreen) for as long as the family stays valid; `vaultSecretKey` ciphertext persists while the browser session is active but is readable only while the SW process holds the in-memory ephemeral key |
| I4: Sentry error tracking leaks sensitive data | Server | beforeSend hook recursively strips sensitive field patterns; opt-in only (no DSN = disabled) | Novel field names not matching patterns |
| I5: Side-channel timing attack on auth hash | TB1 | Auth hash comparison uses constant-time HMAC verification | PBKDF2/Argon2id timing is inherent (mitigated by rate limiting) |
| I6: Passphrase verifier reveals passphrase | TB2 | Domain-separated PBKDF2 derivation; server stores HMAC(pepper, verifierHash) | Offline brute force against verifier (mitigated by PBKDF2 cost) |
| I7: Departed team member reads content after rotation | TB2 | Rotation followed by the re-key pass: each entry gets a new ItemKey; blob, overview and history are re-encrypted and attachment CEKs re-wrapped (whitepaper §6.2) | Until an entry is re-keyed its edits use the old ItemKey; retained history rows (the re-keyer could not open them), unrecoverable and claim-carried entries, re-wrapped (not replaced) CEKs, downloaded material, backups/WAL/versioned buckets stay readable to an old-key holder — see whitepaper §7.6 |

### 3.4.1 Header Trust

| Assumption | Detail | Residual risk |
| --- | --- | --- |
| XFF parsing position | `X-Forwarded-For` is parsed at a fixed trusted-proxy count (configured at deploy time). If the proxy count is misconfigured, a client-supplied XFF header can spoof the apparent source IP. | Operators must configure `TRUSTED_PROXY_COUNT` to match their reverse-proxy topology exactly. |
| Origin header presence | The proxy CSRF gate (`src/lib/proxy/csrf-gate.ts` → `src/lib/auth/session/csrf.ts:assertOrigin`) requires the `Origin` header on every cookie-bearing mutating request. A missing `Origin` is rejected with 403 (`if (!origin) return forbidden()`); cookieless / Bearer-only routes are intentionally outside this gate's scope. | A trusted server-to-server caller that deliberately sets `Origin` to the configured `APP_URL` is accepted by design. Three pre-auth, cookieless KEEP-inline `assertOrigin` exceptions remain (`/api/auth/passkey/options`, `/api/auth/passkey/options/email`, `/api/auth/passkey/verify`). |
| IP-bound rate-limit key derivation | Rate-limit keys are derived from the resolved client IP (after XFF parsing). IPv6 is bucketed at the /64 prefix to prevent subnet-rotation bypass (see D5). | Same as XFF misconfiguration above. |

### 3.5 Denial of Service

| Threat | Component | Mitigation | Residual risk |
| --- | --- | --- | --- |
| D1: Brute force login attempts | TB1 | Redis-backed rate limiting on auth endpoints | Distributed attacks from many IPs |
| D2: Expensive KDF computation exhausts client | Client | Argon2id parameters tuned for target hardware; fallback to PBKDF2 on resource-constrained devices | User on very low-end device gets PBKDF2 (lower security) |
| D3: Large attachment upload exhausts storage | TB1 | File size limits enforced server-side; per-user storage quotas | Quota enforcement depends on billing/admin configuration |
| D4: API abuse via extension token | TB5 | Token scope limits operations; rate limiting applies equally | Token holder can make rapid requests within scope |
| D5: IPv6 subnet rotation bypasses rate limiting | All IP-based rate limits | Rate limit keys use /64 prefix for IPv6 (treats entire subnet as one entity) | Attacker with /48 or larger allocation |
| D5a: Bearer-token caller bypasses tenant IP restriction | `/api/v1/*`, `/api/extension/*`, `/api/mcp`, `/api/mcp/token`, `/api/mobile/*`, SCIM | `enforceAccessRestriction` / `checkAccessRestrictionWithAudit` enforce tenant `allowedCidrs` on Bearer-authenticated routes as well as session-cookie routes. Every credential-ISSUING Bearer endpoint gates on the resolved tenantId BEFORE the mint/rotation so a stolen credential cannot be redeemed off-network: the MCP gateway POST + SSE, the MCP OAuth token endpoint (auth-code exchange + refresh rotation), the extension bridge-code→token exchange, the iOS AutoFill token mint, and the iOS token lifecycle. Exception: OAuth token **revocation** (`/api/mcp/revoke`, RFC 7009) is intentionally NOT IP-gated — revocation must succeed from any network so a compromised token can always be killed | Restriction only applies when `allowedCidrs` is configured; unconfigured tenants have no IP restriction on any route |
| D6: DCR endpoint abuse (mass registration) | /api/mcp/register | IP rate limit (20/hr, IPv6 /64), global cap (1000 unclaimed, a table-bloat backstop) + 15min auto-expiry (lazy sweep at registration + worker) so the pool drains fast and can only be held full by a sustained attack. Open DCR (RFC 7591) cannot fully prevent cross-tenant exhaustion; these raise the cost (~10x, one-shot→sustained ~200 /64s) but do not eliminate it for a determined IPv6 attacker (see D5) | Distributed registration from many IPs / IPv6 /64 rotation |
| D7: OAuth consent form CSRF (localhost redirect) | /api/mcp/authorize | CSP `form-action` allows `http://localhost:*` and `http://127.0.0.1:*` in all environments. [RFC 8252 §7.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3) specifies the loopback IP literal (`127.0.0.1` / `[::1]`) for native app OAuth callbacks and [§8.3](https://www.rfc-editor.org/rfc/rfc8252#section-8.3) explicitly marks `localhost` as NOT RECOMMENDED; the `localhost` form is a pragmatic accommodation for real clients (Claude Code/Desktop) that use it | XSS prerequisite; form-action alone cannot exfiltrate data without script execution |
| D8: Large request bodies buffered before authentication | proxy (`next.config.ts` `experimental.proxyClientMaxBodySize`) | The limit is the largest route body cap (20 MB: the attachment migrate and upload envelopes), not more; each route enforces its own cap on the bytes it reads; deployments must cap request bodies at the ingress, with 20 MB allowed only on the re-key, migrate and upload paths ([deployment guide](../operations/deployment.md)) | Without the ingress limit, up to 20 MB × concurrent requests is held in memory on any matched route before the session is checked |

### 3.6 Elevation of Privilege

| Threat | Component | Mitigation | Residual risk |
| --- | --- | --- | --- |
| E1: Regular user accesses admin functions | Server | Role-based access control; org-auth middleware validates membership and role | Logic bugs in role checks |
| E2: Team member escalates to owner role | Server | Team role changes require owner-level auth; audit logged | Compromised owner account |
| E3: Emergency access grantee exceeds granted scope | Server | Emergency access provides read-only vault export; no write access | Grantee can copy all vault data once activated |
| E4: Extension gains broader permissions than declared | TB5 | Manifest declares minimum required permissions; scope-limited bearer token | Chrome permission model is the trust anchor |

## 4. Key Mitigations Summary

| Control | Threats mitigated |
| --- | --- |
| E2E encryption (AES-256-GCM) | I1, T1 |
| AAD binding (per-scope) | T2 |
| PBKDF2 (600k) / Argon2id | I5, I6, D2 |
| Auth.js database sessions | S1 |
| WebAuthn / Passkey | S4 |
| FORCE RLS + tenant isolation | S5 |
| CSP (nonce + strict-dynamic; `form-action` localhost dev-only) | S1 (XSS mitigation), D7 |
| Rate limiting (Redis) | D1, D4 |
| Audit logging | R1, R2, R3, R4, T6 |
| Team re-key pass (new ItemKey per entry after rotation) | I7 |
| Sentry scrubbing | I4 |
| Extension token lifecycle | S3, E4 |
| Extension `vaultSecretKey` wrapping (AES-256-GCM, ephemeral non-extractable key) and DPoP-bound bearer token | I3 |
| Passkey bridge rpId validation (sender.tab.url) | S6 |

## 5. Residual Risks (Accepted)

1. **Extension session persistence**: `vaultSecretKey` is AES-256-GCM encrypted with an ephemeral non-extractable `CryptoKey` held only in service worker memory before being written to `chrome.storage.session`; if the SW process is terminated the key is lost, the ciphertext becomes unreadable and the vault re-locks (passphrase, not reconnect). The bearer `token` is stored **plain** so the connection survives an SW restart; the compensating control is DPoP sender-binding to a non-extractable key in IndexedDB, checked against the stored `cnfJkt` on hydrate. Residual risk: any trusted extension context (popup, options, offscreen) can read the token while its family is valid, and the `vaultSecretKey` ciphertext persists while the browser session is active (readable only while the SW holds the ephemeral key). Bounded by browser session lifetime and token TTL.

2. **JavaScript GC non-determinism**: Secret key material in JS heap cannot be reliably zeroized. Mitigated by non-extractable CryptoKey usage and explicit clearing on lock events.

3. **Audit pipeline (durable outbox)**: Application-emitted audit events flow through the durable `audit_outbox` Postgres table via two enqueue paths. `enqueueAuditInTx(tx, ...)` writes the outbox row inside the caller's business transaction, so commit atomicity guarantees no audit loss for that path. The common route path `logAuditAsync()` is best-effort: it emits a synchronous structured JSON log line (never throws), then enqueues to `audit_outbox` in its own transaction *after* the business transaction commits — a crash in the narrow window between the business commit and the enqueue loses the outbox row, though the synchronous structured log already captured the event. A separate `audit-outbox-worker` process (`src/workers/audit-outbox-worker.ts`) drains pending rows, applying exponential backoff on failure capped at `max_attempts` (default 8); permanently failed rows are dead-lettered both as an `AUDIT_OUTBOX_DEAD_LETTER` audit row (via `writeDirectAuditLog()`) and via `deadLetterLogger.warn(...)` for external alerting. Worker meta-events (`AUDIT_OUTBOX_REAPED`, `AUDIT_OUTBOX_RETENTION_PURGED`, `AUDIT_OUTBOX_DEAD_LETTER`, `AUDIT_DELIVERY_DEAD_LETTER`) deliberately bypass the outbox via `writeDirectAuditLog()` to avoid R13 re-entrant dispatch loops — events about an outbox failure must not themselves require the outbox.

4. **Compromised IdP**: A compromised Google/SAML identity provider could issue valid authentication tokens. Mitigated by vault passphrase requirement (IdP compromise alone does not decrypt vault data).

5. **Offline brute force against exported data**: An attacker with a database dump can attempt offline brute force against PBKDF2/Argon2id-protected wrapping keys. Mitigated by high iteration counts and memory-hard KDF (Argon2id).

5a. **`GET /api/vault/unlock/data` enables offline passphrase brute force for any token holder**: this endpoint hands any authenticated caller (session or extension/iOS token, scope `vault:unlock-data`) the encrypted secret key and verification artifact needed to verify a passphrase guess **without ever hitting the server again**. It does not itself verify a passphrase, so it cannot be used to detect a correct guess online, and its rate limit is accordingly higher than `/api/vault/unlock`'s. Resistance to the offline attack this enables comes entirely from the PBKDF2 iteration cost (600k), not from this data being secret — the same posture as residual risk 5 above, but reachable by anyone who has stolen a valid long-lived token rather than only a DB dump.

6. **Travel Mode is a client-side UX hint, NOT a security boundary**: `User.travelModeActive` only signals the client to apply `filterTravelSafe()` in `src/lib/auth/policy/travel-mode.ts`. The per-entry `travelSafe` flag is stored INSIDE the E2E-encrypted blob, so the server cannot enforce filtering — `/api/passwords` returns every encrypted entry regardless of the user's travel-mode state. An attacker who obtains a valid session token (device seizure at a border, exported extension token, etc.) can still call the API directly, retrieve every ciphertext, and decrypt anything for which they can compel the passphrase. Travel Mode is therefore useful for in-app discoverability only ("hide sensitive accounts from the picker while traveling"), and MUST NOT be relied on as a defense against compelled access or stolen credentials. Promoting Travel Mode to a real boundary would require either (a) moving `travelSafe` to a non-encrypted column — leaking which entries the user has marked sensitive, or (b) refusing all entry-list responses while `travelModeActive=true` — breaking the in-app UX during travel. Both have substantial UX/privacy costs; the current accepted posture is to keep Travel Mode as a client-side hint and document the limitation here (audit finding H1, 2026-05).

7. **CSP `'wasm-unsafe-eval'` allows WebAssembly compilation in strict mode**: The production CSP retains `'wasm-unsafe-eval'` because `hash-wasm` (the WASM Argon2id implementation used by the vault KDF in `src/lib/crypto/crypto-client.ts`) cannot run without it. An attacker who successfully lands an XSS that survives `'strict-dynamic'` could then compile a WebAssembly module, partially bypassing the `'unsafe-eval'` defense. Mitigations: (a) `'strict-dynamic'` still gates the initial script execution, so an XSS must clear that bar first; (b) `'unsafe-eval'` (JS eval/Function) is NOT permitted in strict mode; (c) `worker-src 'self'` constrains WASM-in-Worker loads to same-origin only. Removing the directive would break vault setup / unlock entirely. Eliminating this risk would require migrating to a non-WASM Argon2id implementation (e.g. pure-JS `@noble/hashes/argon2id`, accepting the speed loss). Supply-chain residual risk: hash-wasm ships a prebuilt WASM tarball from a single maintainer; mitigated by exact-pin in `package.json` + npm lockfile integrity. Tracked as audit finding M2 (2026-05; library swapped from argon2-browser → hash-wasm in 2026-05 A06-2 — RFC 9106 conformance verified by cross-impl agreement with @noble/hashes in `argon2-vectors.test.ts`).

8. **Team re-key pass limits**: the pass that follows a team key rotation gives each entry a new ItemKey, but (a) an entry carried on a holder's `undecryptable` / `key_invalid` claim, or carried as unrecoverable, stays on its old keys until another holder re-keys it; (b) history rows the re-keyer cannot open are retained under their old wrap and stay readable to old-key holders; (c) CEKs are re-wrapped, not replaced; (d) the marker attests the client's claim, not a verified key change; (e) a `TEAM_UPDATE` holder rewriting history and attachments through the pass or migrate is attributed only in the audit log. Full list: [cryptography whitepaper §7.6](cryptography-whitepaper.md).
