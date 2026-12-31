# Step-up reauth (recent-auth) — required API routes

Single source of truth for which API routes require a **recent auth ceremony**
(`requireRecentCurrentAuthMethod(req, session.user.id)`) on top of normal authorization. Keep this
in lockstep with the code: when you add a route that performs a mutation in one of
the **gated classes** below, add the gate AND a row here in the same PR.

## What step-up is, and when it applies

Step-up is a second gate, distinct from authorization. After `auth()` +
`requireTenantPermission` / `requireTeamPermission` confirm *who you are* and *what
you may do*, step-up confirms the session was **recently** re-authenticated — so a
hijacked-but-not-recently-verified session (stolen cookie, unattended device) cannot
perform a high-impact mutation.

Placement (the locked pattern): **after** the authorization check, **before** any
mutation. Prefer **before** the existence lookup too, so a non-recent caller cannot
use 404-vs-403 as an existence oracle (the `members/[*]` routes follow this; the
`webhooks/[webhookId]` DELETE keeps step-up after existence to match its tenant
counterpart — both are acceptable, existence-first only leaks within-team IDs to an
already-authorized admin).

```ts
const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
if (stepUpError) return stepUpError;
```

The second argument is the user the route's `auth()` resolved — the actor, never
a route param or body id naming the target of the mutation. The gate refuses
(401) a session row owned by anyone else, so passing the target id would bind the
freshness check to the wrong user.

## Gated classes (require step-up)

A mutation is in scope when it touches one of these:

1. **Identity / access grant** — adding/removing a member, changing a member role,
   distributing a team key to a member (grants or revokes vault-key access);
   service accounts; passkey registration and removal; break-glass grants.
2. **Key custody** — key rotation, key material lifecycle.
3. **External sink / integration config** — webhooks, audit delivery targets,
   directory-sync, MCP clients (an attacker-controlled sink exfiltrates data).
4. **Security policy** — tenant/team security policy (timeouts, CIDR allowlist,
   lockout thresholds, passkey requirements).
5. **Container lifecycle destruction** — deleting a team (destroys all team vault
   data + key material).
6. **Secret minting / high-privilege token issuance** — operator tokens, SCIM
   tokens, service-account tokens, API keys, JIT approval, browser extension and
   iOS sign-in codes, MCP consent — and revoking the tokens and keys whose routes
   are listed below.
7. **Irreversible vault-data destruction** — permanent (hard) delete of password
   entries: single permanent delete, empty-trash, bulk-purge, full self-reset,
   AND team deletion (which cascades to all team password entries). A leaked
   session cookie alone must not be able to wipe vault data. This class is
   mechanically enforced by `scripts/checks/check-permanent-delete-stepup.sh`
   (see Maintenance), including the cascade-via-parent case (`team.delete`).

**NOT gated** (ordinary content CRUD — gating these hurts UX with no real benefit;
the threat is the *governance/identity/key* surface, not individual records):
passwords create/update, **soft-delete (move to trash)**, restore, favorite,
attachments, history; folders, tags; invitation *accept* (the invitee, not an
admin); and `/api/teams/[teamId]` **PUT** (team rename/description only —
`updateTeamSchema` is `name`+`description`, no key/identity/policy consequence;
security-relevant team settings live in the team `policy` PUT, which IS gated).
Note: **permanent** (hard) delete of passwords IS gated (class 7) — only the
recoverable soft-delete/trash path is friction-free. An update keeps the last 20
versions of an entry's full blob and none of its overview, so repeated overwrites
can push the original out; step-up does not cover that.

Emergency access gives another person the vault key, so it counts as classes 1 and 2
when a route is classified. Whether to gate it is undecided: its mutations that need
only a session are in the Deferred table, except declining a grant, which gives no
access and is in `scripts/checks/stepup-ungated-routes.txt` with the invitation-token
routes.

## Tenant routes (gated)

This table is machine-readable: one row per route, with the gated methods in the
second column. Keep it in step with the route handlers.

| Route | Method(s) | Class |
|-------|-----------|-------|
| `/api/tenant/webhooks` | POST | external sink |
| `/api/tenant/webhooks/[webhookId]` | DELETE | external sink |
| `/api/tenant/policy` | PATCH | security policy |
| `/api/tenant/members/[userId]` | PUT | identity (role change, ownership transfer) |
| `/api/tenant/members/[userId]/reset-vault` | POST | key custody (vault reset) |
| `/api/tenant/members/[userId]/reset-vault/[resetId]/approve` | POST | key custody (second-admin approval of a vault reset) |
| `/api/tenant/members/[userId]/clear-lockout` | POST | identity (clears a member's vault-unlock lockout) |
| `/api/tenant/members/[userId]/passkeys` | DELETE | identity (revokes all of a member's passkeys) |
| `/api/tenant/members/[userId]/passkeys/[credentialId]` | DELETE | identity (revokes one of a member's passkeys) |
| `/api/tenant/teams/[teamId]/owner` | POST | identity (assigns the OWNER of a team that has none) |
| `/api/tenant/audit-delivery-targets` | POST | external sink |
| `/api/tenant/audit-delivery-targets/[id]` | PATCH | external sink |
| `/api/tenant/breakglass` | POST | high-privilege grant |
| `/api/tenant/breakglass/[id]` | DELETE | high-privilege grant |
| `/api/tenant/mcp-clients` | POST | integration config / secret mint |
| `/api/tenant/mcp-clients/[id]` | PUT, DELETE | integration config |
| `/api/tenant/scim-tokens` | POST | secret mint |
| `/api/tenant/scim-tokens/[tokenId]` | DELETE | token lifecycle |
| `/api/directory-sync` | POST | integration config |
| `/api/directory-sync/[id]` | PUT, DELETE | integration config |
| `/api/tenant/service-accounts` | POST | identity |
| `/api/tenant/service-accounts/[id]` | PUT, DELETE | identity |
| `/api/tenant/service-accounts/[id]/public-key` | PUT, DELETE | key custody (the public key entry keys are wrapped to) |
| `/api/tenant/service-accounts/[id]/tokens` | POST | secret mint |
| `/api/tenant/service-accounts/[id]/tokens/[tokenId]` | DELETE | token lifecycle |
| `/api/tenant/operator-tokens` | POST | secret mint |
| `/api/tenant/access-requests/[id]/approve` | POST | high-privilege grant (JIT) |
| `/api/tenant/access-requests/[id]/deny` | POST | high-privilege grant (JIT) |

## Team routes (gated)

This table is machine-readable: one row per route, with the gated methods in the
second column. Keep it in step with the route handlers.

| Route | Method(s) | Class |
|-------|-----------|-------|
| `/api/teams/[teamId]/webhooks` | POST | external sink |
| `/api/teams/[teamId]/webhooks/[webhookId]` | DELETE | external sink |
| `/api/teams/[teamId]/policy` | PUT | security policy |
| `/api/teams/[teamId]/members/[memberId]` | PUT, DELETE | identity (role change / removal) |
| `/api/teams/[teamId]/members` | POST | identity (add member → grants key access) |
| `/api/teams/[teamId]/members/[memberId]/confirm-key` | POST | key custody (key distribution) |
| `/api/teams/[teamId]/members/[memberId]/approve` | POST | identity (admits a SCIM-pending member to the team) |
| `/api/teams/[teamId]/members/[memberId]/reject` | POST | identity (discards a SCIM-pending membership) |
| `/api/teams/[teamId]/members/bulk-approve` | POST | identity (admits up to SCIM_BULK_ADMISSION_MAX SCIM-pending members) |
| `/api/teams/[teamId]/members/bulk-reject` | POST | identity (discards up to SCIM_BULK_ADMISSION_MAX SCIM-pending memberships) |
| `/api/teams/[teamId]/rotate-key` | POST | key custody (key rotation) |
| `/api/teams/[teamId]/passwords/[id]/attachments/[attachmentId]/migrate` | PUT | key custody (re-wraps a legacy attachment under the entry ItemKey; rewrites its ciphertext) |
| `/api/teams/[teamId]/passwords/[id]/rekey` | POST | key custody (replaces the entry ItemKey; rewrites the entry, its history and its attachment CEK wraps) |
| `/api/teams/[teamId]/passwords/[id]/sa-grants` | POST | key custody (gives a service account the entry ItemKey) |
| `/api/teams/[teamId]/passwords/[id]/sa-grants/[grantId]` | DELETE | key custody (revokes a service account's grant) |
| `/api/teams/[teamId]/service-accounts/manage` | POST | identity |
| `/api/teams/[teamId]/service-accounts/[saId]` | PUT, DELETE | identity |
| `/api/teams/[teamId]/service-accounts/[saId]/public-key` | PUT, DELETE | key custody (the public key entry keys are wrapped to) |
| `/api/teams/[teamId]/service-accounts/[saId]/tokens` | POST | secret mint |
| `/api/teams/[teamId]/service-accounts/[saId]/tokens/[tokenId]` | DELETE | token lifecycle |
| `/api/teams/[teamId]` | DELETE | lifecycle destruction (deletes team = all vault data + key material) |

## Personal credential and authorization routes (gated)

Routes that act on the caller's own account. Each one issues or revokes something
that outlives the session (an API key, a passkey) or lets another client act for the
user (a bridge code, an OAuth grant), so a stolen session cookie alone must not be
enough.

| Route | Method(s) | Class |
|-------|-----------|-------|
| `/api/api-keys` | POST | secret mint |
| `/api/api-keys/[id]` | DELETE | token lifecycle |
| `/api/webauthn/register/options` | POST | identity (starts passkey registration) |
| `/api/webauthn/register/verify` | POST | identity (registers a passkey) |
| `/api/webauthn/credentials/[id]` | DELETE | identity (deletes a passkey) |
| `/api/extension/bridge-code` | POST | secret mint (browser extension sign-in) |
| `/api/mobile/authorize` | GET | secret mint (iOS app sign-in); a stale session is redirected to sign-in, not answered 403 |
| `/api/mcp/authorize` | GET | high-privilege grant (entry to the MCP consent page); a stale session is redirected to sign-in, not answered 403 |
| `/api/mcp/authorize/consent` | POST | high-privilege grant (MCP client consent); a stale session is redirected back to `/api/mcp/authorize`, not answered 403 |

## Vault-data permanent-delete routes (gated — class 7)

Irreversible hard-deletes of password entries. Soft-delete (trash) is NOT here.
Enforced by `scripts/checks/check-permanent-delete-stepup.sh`.

| Route | Method(s) | Note |
|-------|-----------|------|
| `/api/passwords/[id]` | DELETE | only when `?permanent=true` (soft-delete is friction-free); also 403s token callers (this route is Bearer-reachable) |
| `/api/passwords/empty-trash` | POST | purges all trashed entries |
| `/api/passwords/bulk-purge` | POST | purges selected trashed entries |
| `/api/teams/[teamId]/passwords/[id]` | DELETE | only when `?permanent=true`; the permanent path can hard-delete a LIVE entry (not just trashed) |
| `/api/teams/[teamId]/passwords/empty-trash` | POST | purges all trashed team entries |
| `/api/teams/[teamId]/passwords/bulk-purge` | POST | purges selected trashed team entries |
| `/api/vault/reset` | POST | self-reset — wholesale-deletes ALL of the user's vault data |
| `/api/teams/[teamId]` | DELETE | team deletion cascades to all team password entries (also listed under Team routes as lifecycle destruction) |

**Exempt** (matches a delete primitive but intentionally not step-up'd):
`/api/vault/admin-reset` — dual-admin-approved one-time token (`AdminVaultReset.tokenHash`);
initiator ≠ target, so the session-recency helper is inapplicable and the token
ceremony is stronger. Recorded in `scripts/checks/stepup-delete-exempt.txt`.

## Deferred / not-yet-gated (tracked)

| Route | Method | Why deferred |
|-------|--------|--------------|
| `/api/teams/[teamId]/invitations` | POST | invite is a *precursor* to membership; no immediate key access (the grant happens at member-add / confirm-key, both gated). Re-evaluate if invites ever auto-grant access. |
| `/api/teams/[teamId]/invitations/[invId]` | DELETE | cancel invite — low impact (no access change). |
| `/api/directory-sync/[id]/run` | POST | not decided. A run can add, reactivate and deactivate members, and `force` skips the limit on how many; its config routes are gated. |
| `/api/tenant/access-requests` | POST | not decided. Files a JIT request; nothing is granted until the approve route, which is gated. Also reachable by an `sa_` token, which has no session. |
| `/api/tenant/members/[userId]/reset-vault/[resetId]/revoke` | POST | not decided. Cancels a pending vault reset, so it prevents a deletion; starting and approving a reset are gated. |
| `/api/user/mcp-tokens` | DELETE | not decided. Revokes the caller's MCP grants; `/api/api-keys/[id]` DELETE is gated. |
| `/api/user/mcp-tokens/[id]` | DELETE | not decided. Same as above, for one grant. |
| `/api/emergency-access` | POST | not decided. Creates a grant. Once the grantee accepts, the owner's unlocked browser sends the wrapped vault key on its own, with no prompt; access then needs a request plus the wait period or `[id]/approve`. |
| `/api/emergency-access/[id]/accept` | POST | not decided. The invited account registers the public key the vault key is wrapped to, on its session alone; the service-account public-key routes are gated. |
| `/api/emergency-access/[id]/confirm` | POST | not decided. Stores the vault key wrapped for the grantee. The owner's client calls it in the background while the vault is unlocked, so a step-up refusal here would not reach the user. |
| `/api/emergency-access/[id]/request` | POST | not decided. The grantee starts the wait period, after which access opens; the owner is emailed and can refuse until then. |
| `/api/emergency-access/[id]/approve` | POST | not decided. Activates a requested grant at once, skipping the wait period, on the owner's session alone. |
| `/api/emergency-access/[id]/revoke` | POST | not decided. With `permanent`, ends the grant and erases the wrapped key; without it, refuses a pending request and leaves the grant in place. |
| `/api/passwords/[id]/attachments/[attachmentId]/migrate` | PUT | not decided. Re-wraps a legacy attachment under a new key; the team counterpart is gated. |
| `/api/vault/setup` | POST | not decided. Registers the user's first public key, refused once a vault exists. A team admin's unlocked browser wraps the team key to it on its own (`confirm-key`, gated on the admin's session). |
| `/api/sessions` | DELETE | not decided. Signs out the caller's other sessions and revokes their extension and iOS tokens; `/api/api-keys/[id]` DELETE is gated. |
| `/api/vault/delegation` | POST | not decided. Lets an MCP token the user already consented to (gated) use named entries. |

## Maintenance

- **Adding a route**: if its mutation is in a gated class above, add
  `requireRecentCurrentAuthMethod(req, session.user.id)` (the actor `auth()`
  resolved) after authz/before mutation AND a row here.
- **R19 test obligation**: every gated route's test file (co-located AND any
  centralized `src/__tests__/` test importing the handler) must mock
  `@/lib/auth/session/recent-current-auth-method` with a pass-through default, plus a
  reject test asserting the mutation spy is not called. Missing the centralized mock
  silently 401s every existing test for that handler.
- This doc is the lightweight stand-in for a centralized operation-sensitivity guard
  (the structural SSoT — see PR #606 SC2), and its tables are machine-read. Two
  gates in `pre-pr.sh` and CI hold it to the code:
  - `scripts/checks/check-stepup-route-table.mjs` compares every table with the
    handlers, method by method. It fails on a gated row whose handler does not
    enforce step-up, a handler that enforces it without a row, a
    POST/PUT/PATCH/DELETE under `src/app/api` that is classified nowhere, and an
    entry for a route or method that no longer exists. A mutation that needs no
    step-up goes in `scripts/checks/stepup-ungated-routes.txt` with a reason; one
    whose need is an open question goes in the Deferred table above. It does not
    check that the call precedes the mutation, or a GET that changes state unless
    it is listed or calls the helper; its header lists the limits.
  - `scripts/checks/check-permanent-delete-stepup.sh` starts from the delete
    primitives instead: a route file that hard-deletes password entries without
    step-up — and is not in `scripts/checks/stepup-delete-exempt.txt` — fails,
    whatever the tables say (class 7).
