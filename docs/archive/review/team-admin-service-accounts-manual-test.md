# Manual Test Plan: team-admin-service-accounts

Tier-2 (authorization / machine identity): team-managed service accounts, the tenant policy, creator authority and durable token revocation.

## Pre-conditions

- Dev server on `:3001` built from this branch, migration `20261220000000_team_admin_service_accounts` applied (`npm run db:migrate`). Do not use the live `:3000` instance; it shares the dev DB.
- One throwaway tenant with:
  - a tenant OWNER (**Owner**);
  - a tenant MEMBER who is ADMIN of team "Ops" and holds the team key (**OpsAdmin**);
  - a tenant MEMBER who is ADMIN of team "Payments" (**PayAdmin**);
  - a tenant MEMBER who is ADMIN of "Ops" with the team key still pending (**PendingAdmin**: added after the last owner unlock, or after a key rotation).
- A team login entry in "Ops".
- The CLI built from this branch (`cd cli && npm run build`), or `curl` for `/api/v1/sa/grants/<entryId>`.
- Each browser session in its own profile; step-up prompts are answered with the actor's own passkey or passphrase.

## Steps

### S1 — Policy on, create and use (scenario 1)

1. Owner: Admin → Machine identity → Token policy → turn on "Let team admins manage their team's service accounts".
2. OpsAdmin: Admin → Teams → Ops → Service accounts. Create `ops-backup`.
3. Register a host key (`passwd-sso sa keygen`), issue a token with `grants:read`.
4. In the Ops vault, grant the entry to `ops-backup` (paste the host fingerprint).
5. Fetch the entry with the token (`passwd-sso run …` or `curl -H "Authorization: Bearer sa_…" /api/v1/sa/grants/<entryId>`).

### S2 — Demotion revokes (scenario 2, C9)

1. Owner (or a team OWNER): Ops → Members → demote OpsAdmin to MEMBER.
2. Retry the S1-5 fetch.
3. Promote OpsAdmin back to ADMIN; retry the fetch.

### S3 — Policy off (scenario 3, FR6)

1. Issue a fresh token as in S1 (OpsAdmin again ADMIN). Owner turns the policy off.
2. OpsAdmin reloads the team page; try the fetch with the token.
3. OpsAdmin deactivates `ops-backup`; then revokes the token.
4. Try to rename `ops-backup` (edit dialog) and to create a new SA.

### S4 — Tenant deactivation (scenario 4, D5)

1. Policy on. Owner deactivates `ops-backup` on the tenant page (tenant → Service accounts).
2. OpsAdmin opens the team page and the edit dialog of `ops-backup`.

### S5 — Tenant footprint (scenario 5, D1)

1. Owner creates `jit-bot` on the tenant page bound to Ops, issues it a TENANT token (`access-request:create`).
2. OpsAdmin on the team page: deactivate `jit-bot`; try reactivate and delete.

### S6 — Cross-team (scenario 6, I1)

1. PayAdmin opens `/ja/admin/teams/<OpsTeamId>/service-accounts` and `/api/teams/<PaymentsTeamId>/service-accounts/<ops-backup id>` (GET), and DELETEs one of its tokens under the Payments URL (devtools `fetch`).

### S7 — Team key pending (scenario 7, D2)

1. PendingAdmin opens `ops-backup` on the team page and tries to register a key.

### S8 — Departure (C9)

1. OpsAdmin issues a TEAM token. Owner removes OpsAdmin from the tenant (tenant Members → remove, or SCIM DELETE).

### S9 — Concurrency (C3), optional

1. In two windows, Owner demotes OpsAdmin while OpsAdmin submits a create; repeat with the policy toggle and with a team key rotation started while OpsAdmin registers a key.

## Expected result

- S1: the SA lists under Ops only (not offered a team picker); token create offers no `access-request:create`; the fetch returns 200 with the entry ciphertext. Ops audit log (Service accounts group) shows create, key, token and grant rows TEAM-scoped.
- S2: right after the demotion the token row shows revoked with reason "creator authority lost"; the fetch answers 401. After re-promotion the token stays revoked.
- S3: the page shows the "turned off" notice instead of the create button; the token still fetches (200). Deactivate and revoke succeed (reason "manual"). The rename and create are refused with the policy message (403 `SA_TEAM_MANAGEMENT_DISABLED`).
- S4: the row says it was deactivated by a tenant admin; the active switch is disabled; a forced team PUT `{isActive:true}` answers 403 `SA_TENANT_DEACTIVATED`. Owner's tenant reactivation still works.
- S5: deactivate succeeds; delete and reactivate are disabled with the footprint reason; forced requests answer 403 `SA_TENANT_FOOTPRINT`.
- S6: every request answers 404; the Ops token is not revoked.
- S7: 403 `SA_TEAM_KEY_REQUIRED`; the SA key and its grants are unchanged.
- S8: the token is revoked with reason "creator departed", with one `SERVICE_ACCOUNT_TOKEN_REVOKE` audit row per token.
- S9: each request either completes before the change or is refused (403/409 `TEAM_BUSY`) after it; no request hangs, none fails with a deadlock, nothing is written by a refused request.

## Rollback

- Turn the policy off (or back to its original value).
- Revoke the tokens and grants, delete `ops-backup` and `jit-bot` (tenant page), clear the registered host keys.
- Restore OpsAdmin's role; delete the throwaway tenant data.

## Adversarial scenarios

- **Supplied teamId:** POST `…/manage` with `teamId` of Payments → 400, no SA created.
- **Laundering:** on a TENANT-deactivated SA, send a team PUT `{ isActive: false, name: "x" }` (policy on) → the source stays TENANT and the following reactivate is still refused.
- **Stale class:** open the edit dialog, have Owner deactivate the SA on the tenant page, then submit a rename with the policy off → 409 `SA_STATE_CHANGED`, nothing written.
- **Authority substitution:** a tenant OWNER who is only a team MEMBER cannot use the team page (403); a TEAM token created by OpsAdmin stops working if OpsAdmin is demoted in the team, even while they stay a tenant member; a TENANT token whose creator was demoted from tenant ADMIN to MEMBER answers 401.
- **Cross-tenant:** a demotion of the same user in another tenant leaves this tenant's tokens working.
