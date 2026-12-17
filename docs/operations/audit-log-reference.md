# Audit Log Reference

This document lists all audit log action types (150+), their scopes, metadata fields, and UI/export behavior.

---

## Common Fields

Every audit log record contains these base fields:

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique log entry ID |
| `action` | AuditAction | Action type (see tables below) |
| `scope` | AuditScope | `PERSONAL`, `TEAM`, or `TENANT` |
| `userId` | string | User who performed the action |
| `tenantId` | string? | Tenant context (TENANT/TEAM scope) |
| `teamId` | string? | Team context (TEAM scope) |
| `targetType` | string? | Type of the affected resource |
| `targetId` | string? | ID of the affected resource |
| `metadata` | JSON? | Action-specific structured data |
| `ip` | string? | Client IP address |
| `userAgent` | string? | Client User-Agent header |
| `createdAt` | DateTime | Timestamp |

### ip/userAgent Availability

- **HTTP request routes**: Always included via `extractRequestMeta(req)`
- **Auth.js events** (AUTH_LOGIN via OAuth/SAML/Magic Link, AUTH_LOGOUT): Not available (Auth.js limitation)
- **System events** (WEBHOOK_DELIVERY_FAILED, TENANT_WEBHOOK_DELIVERY_FAILED, DIRECTORY_SYNC_STALE_RESET, TEAM_E2E_MIGRATION, PERSONAL_LOG_ACCESS_EXPIRE): Not available (no HTTP context)
- **Passkey AUTH_LOGIN**: Included (custom route with request access)

### Special userId Values

Audit records use sentinel UUIDs paired with an `actorType` discriminator for non-human actions. The two sentinel values are defined in `src/lib/constants/app.ts`:

| Sentinel UUID | `actorType` | Used by | Reason |
|---------------|------------|---------|--------|
| `00000000-0000-4000-8000-000000000000` (`ANONYMOUS_ACTOR_ID`) | `ANONYMOUS` | SHARE_ACCESS_VERIFY_SUCCESS, SHARE_ACCESS_VERIFY_FAILED | No session required for share verification |
| `00000000-0000-4000-8000-000000000001` (`SYSTEM_ACTOR_ID`) | `SYSTEM` | WEBHOOK_DELIVERY_FAILED, TENANT_WEBHOOK_DELIVERY_FAILED, DIRECTORY_SYNC_STALE_RESET, TEAM_E2E_MIGRATION | Background processing with no user context |

For `ACCESS_DENIED` events, `userId` may fall back to the `ANONYMOUS_ACTOR_ID` sentinel with `actorType=ANONYMOUS` when no session exists at the time of denial.

### ActorType

The `actorType` field classifies the actor on every audit record:

| Value | Actor | Notes |
|-------|-------|-------|
| `HUMAN` | Authenticated user (session or operator token) | Default for all user-initiated actions |
| `SERVICE_ACCOUNT` | Service account via `sa_` Bearer token | `userId` is the SA's representing user UUID |
| `MCP_AGENT` | MCP client via `mcp_` token | `userId` is the agent's representing user UUID when applicable |
| `SYSTEM` | Background processing (no user context) | Paired with `SYSTEM_ACTOR_ID` sentinel UUID |
| `ANONYMOUS` | No session (share access, access denied) | Paired with `ANONYMOUS_ACTOR_ID` sentinel UUID |

SIEM rules that previously matched `userId="system"` or `userId="anonymous"` string literals should migrate to matching on the sentinel UUID + `actorType` tuple.

---

## Metadata UI Display Policy

Metadata fields fall into two categories:

| Category | Policy | Examples |
|----------|--------|----------|
| **User-meaningful** | Display in UI and export | `provider`, `entryCount`, `attempts`, `lockMinutes`, `deletedEntries`, `revokedCount`, `format`, `filename` |
| **Internal / diagnostic** | Export only (CSV/JSONL) | `keyVersion`, `resetId`, `wrapVersion`, `credentialId`, `ownerId`, `granteeId`, `declinedBy`, `rejectedBy`, `webhookId` |

### Rationale

- **UI**: Shows only fields that help users understand what happened at a glance
- **Export**: Contains ALL metadata via `JSON.stringify(log.metadata)` for forensic analysis and compliance
- **No data loss**: Internal fields are always persisted in DB and included in exports

### Recommended UI Additions

These user-meaningful fields should be rendered in `getTargetLabel()` with i18n support:

| Field | Action(s) | Display format |
|-------|-----------|----------------|
| `provider` | AUTH_LOGIN | "Provider: google" / "Provider: passkey" |
| `entryCount` | EMERGENCY_VAULT_ACCESS | "Entries accessed: 42" |
| `attempts` | VAULT_UNLOCK_FAILED | "Failed attempts: 3" |
| `lockMinutes` | VAULT_LOCKOUT_TRIGGERED | "Locked for: 15 min" |
| `deletedEntries` | VAULT_RESET_EXECUTED, ADMIN_VAULT_RESET_EXECUTE | "Deleted entries: 10" |
| `revokedCount` | SESSION_REVOKE_ALL | "Revoked sessions: 5" |

---

## Action Types by Group

### Authentication (`group:auth`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `AUTH_LOGIN` | PERSONAL | — | `{ provider }` | provider |
| `AUTH_LOGOUT` | PERSONAL | — | — | — |
| `VAULT_UNLOCK_FAILED` | PERSONAL | — | `{ attempts }` or `{ reason: "lock_timeout" }` | attempts |
| `VAULT_LOCKOUT_TRIGGERED` | PERSONAL | — | `{ attempts, lockMinutes }` | attempts, lockMinutes |
| `SESSION_REVOKE` | PERSONAL | Session | — | — |
| `SESSION_REVOKE_ALL` | PERSONAL | — | `{ revokedCount }` | revokedCount |
| `SESSION_EVICTED` | PERSONAL | Session | `{ reason, maxConcurrentSessions, newSessionIp, newSessionUa }` | reason |

**Notes:**
- AUTH_LOGIN: Auth.js providers (Google/SAML/Magic Link) have no ip/userAgent. Passkey includes ip/userAgent.
- AUTH_LOGIN: `provider` field added by `fix-audit-log-consistency` branch (Auth.js via `account?.provider`, passkey hardcoded `"passkey"`).
- SESSION_EVICTED: Logged when a new session exceeds the concurrent session limit and evicts the oldest session.

### Vault & Recovery (`group:auth`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `VAULT_SETUP` | PERSONAL | — | `{ kdfType, kdfIterations, kdfMemory?, kdfParallelism? }` | — (export-only) |
| `RECOVERY_KEY_CREATED` | PERSONAL | — | `{ keyVersion }` | — (export-only) |
| `RECOVERY_KEY_REGENERATED` | PERSONAL | — | `{ keyVersion }` | — (export-only) |
| `RECOVERY_PASSPHRASE_RESET` | PERSONAL | — | `{ keyVersion, recoveryKeyRegenerated, lockoutReset }` | — (export-only) |
| `VAULT_PASSPHRASE_CHANGE` | PERSONAL | — | committed: `{ phase: "committed" }`; completed: `{ phase: "completed", invalidationFailed, invalidatedSessions, invalidatedExtensionTokens, invalidatedApiKeys, invalidatedMcpAccessTokens, invalidatedMcpRefreshTokens, invalidatedDelegationSessions, invalidatedOperatorTokens, cacheTombstoneFailures }` (counts are null when invalidation failed) | — (export-only) |
| `VAULT_RESET_EXECUTED` | PERSONAL | — | `{ deletedEntries, deletedAttachments }` | deletedEntries |

**Notes:**
- `keyVersion` added to RECOVERY_KEY_CREATED/REGENERATED by `audit-metadata-standardize` branch.
- VAULT_SETUP: `kdfMemory` and `kdfParallelism` are only present when `kdfType=1` (Argon2id).

### Entry Operations (`group:entry`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `ENTRY_CREATE` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | `{ source, filename, parentAction }` (import) or — | — (import details shown by ENTRY_IMPORT) |
| `ENTRY_UPDATE` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | — | — |
| `ENTRY_TRASH` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | `{ permanent: false }` | — |
| `ENTRY_DELETE` | TEAM | TeamPasswordEntry | `{ permanent }` | permanent flag |
| `ENTRY_PERMANENT_DELETE` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | `{ permanent: true }` | permanent flag |
| `ENTRY_RESTORE` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | — | — |

**Notes:**
- ENTRY_TRASH: Used by both personal and team bulk-trash operations (single-item soft delete).
- ENTRY_PERMANENT_DELETE: Used by team empty-trash in addition to personal permanent delete.

### Bulk Actions (`group:bulk`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `ENTRY_BULK_TRASH` | PERSONAL/TEAM | PasswordEntry | `{ bulk, requestedCount, movedCount, entryIds }` | bulkTrashMeta template |
| `ENTRY_EMPTY_TRASH` | PERSONAL/TEAM | PasswordEntry | `{ operation, deletedCount, entryIds }` | emptyTrashMeta template |
| `ENTRY_BULK_ARCHIVE` | PERSONAL/TEAM | PasswordEntry | `{ bulk, operation, requestedCount, processedCount, archivedCount, entryIds }` | bulkArchiveMeta template |
| `ENTRY_BULK_UNARCHIVE` | PERSONAL/TEAM | PasswordEntry | `{ bulk, operation, requestedCount, processedCount, unarchivedCount, entryIds }` | bulkUnarchiveMeta template |
| `ENTRY_BULK_RESTORE` | PERSONAL/TEAM | PasswordEntry | `{ bulk, operation, requestedCount, restoredCount, entryIds }` | bulkRestoreMeta template |

**Notes:**
- `entryIds` arrays are export-only (not displayed in UI).
- Count fields are rendered via i18n templates (e.g., `bulkTrashMeta`).

### Import / Export (`group:transfer`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `ENTRY_IMPORT` | PERSONAL | PasswordEntry | `{ format, encrypted, filename, requestedCount, successCount, failedCount }` | importMeta template |
| `ENTRY_EXPORT` | PERSONAL/TEAM | — | `{ format, encrypted, entryCount, filename, includeTeams }` | exportMeta template |

### Attachments (`group:attachment`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `ATTACHMENT_UPLOAD` | PERSONAL/TEAM | Attachment | `{ filename, sizeBytes, entryId }` | filename |
| `ATTACHMENT_DELETE` | PERSONAL/TEAM | Attachment | `{ filename }` | filename |

### Folders (`group:folder`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `FOLDER_CREATE` | PERSONAL/TEAM | Folder / TeamFolder | — | — |
| `FOLDER_UPDATE` | PERSONAL/TEAM | Folder / TeamFolder | — | — |
| `FOLDER_DELETE` | PERSONAL/TEAM | Folder / TeamFolder | — | — |

### History (`group:history`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `ENTRY_HISTORY_RESTORE` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | `{ restoredFromChangedAt }` | — (export-only) |
| `HISTORY_PURGE` | PERSONAL/TEAM | PasswordEntry / TeamPasswordEntry | `{ purgedCount }` | purgedCount |

### Share Links (`group:share`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `SHARE_CREATE` | PERSONAL/TEAM | PasswordShare | `{ expiresIn, maxViews }` | — (export-only) |
| `SHARE_REVOKE` | PERSONAL/TEAM/TENANT | PasswordShare | `{ revokedByTeamAdmin, creatorId }` when a team OWNER/ADMIN revoked another member's link (#995); `{ targetUserId, revokedById }` (TENANT) when a tenant admin's containment revoked the member's link; none when the creator did | — |
| `SHARE_ACCESS_VERIFY_SUCCESS` | PERSONAL | PasswordShare | `{ ip }` | — (export-only) |
| `SHARE_ACCESS_VERIFY_FAILED` | PERSONAL | PasswordShare | `{ ip }` | — (export-only) |

**Notes:**
- SHARE_ACCESS_VERIFY_SUCCESS/FAILED: userId is `"anonymous"` (no session required).

### Send (`group:send`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `SEND_CREATE` | PERSONAL | PasswordShare | `{ expiresIn, maxViews }` | — (export-only) |
| `SEND_REVOKE` | PERSONAL/TENANT | PasswordShare | `{ targetUserId, revokedById }` (TENANT) when a tenant admin's containment revoked the member's Send; none when the creator did | — |

### Team Management (`group:team`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `TEAM_MEMBER_ADD` | TEAM | TeamMember | `{ userId, role, reactivated }` | role |
| `TEAM_MEMBER_INVITE` | TEAM | TeamInvitation | `{ inviteeEmail }` | inviteeEmail |
| `TEAM_MEMBER_REMOVE` | TEAM | TeamMember | `{ removedUserId, removedRole }` | removedRole |
| `TEAM_ROLE_UPDATE` | TEAM | TeamMember | `{ newRole, previousRole, transfer }` | roleChange template |
| `SCIM_GROUP_MAPPING_CREATE` | TEAM | Team | `{ displayName }` | displayName |
| `TEAM_MEMBER_SCIM_PENDING` | TEAM | TeamMember | `{ scimTokenId, role, previousRole?, previouslyActive? }` | role |
| `TEAM_MEMBER_SCIM_PENDING_WITHDRAW` | TEAM | TeamMember | `{ scimTokenId, role }` | role |
| `TEAM_MEMBER_SCIM_REMOVE` | TEAM | TeamMember | `{ scimTokenId, role, departed? }` | role |
| `TEAM_MEMBER_SCIM_ROLE_UPDATE` | TEAM | TeamMember | `{ scimTokenId, role, previousRole }` | role |
| `TEAM_MEMBER_SCIM_APPROVE` | TEAM | TeamMember | `{ memberId, role, batchId? }` | role |
| `TEAM_MEMBER_SCIM_REJECT` | TEAM | TeamMember | `{ memberId, role, batchId? }` | role |
| `TEAM_MEMBER_INVITE_ACCEPT` | TEAM | TeamMember | `{ invitationId, role, readmitted }` | role |
| `TEAM_MEMBER_INVITE_CANCEL` | TEAM | TeamInvitation | `{ email, role }` | email, role |
| `TEAM_MEMBER_OPERATOR_READMIT` | TEAM | TeamMember | `{ operator, readmitted, createdAt, tenantDeactivatedAt }` | operator |

**Notes:**
- TEAM_MEMBER_ADD: Logged when a member is directly added (not via invitation). `reactivated` is true when a previously removed member is re-added.
- SCIM_GROUP_MAPPING_CREATE and the TEAM_MEMBER_SCIM_* actions (scim-team-admission-approval plan) are TEAM-scoped, in `group:team` rather than `group:scim` below, so team webhooks (which exclude `group:scim`) still deliver them. A SCIM group add now leaves an admitted member PENDING — deactivated, no key — until a team OWNER/ADMIN approves (TEAM_MEMBER_SCIM_APPROVE) or rejects (TEAM_MEMBER_SCIM_REJECT) it; `metadata.scimTokenId` is also present on all of these. The bulk routes (`members/bulk-approve`, `members/bulk-reject`) write one APPROVE / REJECT row per member and add the same `metadata.batchId` (a per-request UUID) to every row of one request; the single routes omit it.
- TEAM_MEMBER_SCIM_PENDING: `previousRole` is set when a pending row's role is raised, or when an ACTIVE member was added to a higher-role group; the latter also sets `previouslyActive: true` — the active membership ended and waits for approval at `role` (scim-team-role-raise-approval plan). The target user is `targetId`.
- TEAM_MEMBER_SCIM_ROLE_UPDATE: a demotion only — an active member added to a lower-role group, changed at once (`role` is the new role). A SCIM raise is never applied in place; it is a TEAM_MEMBER_SCIM_PENDING with `previouslyActive: true`.

### Machine Access (`group:machineAccess`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `SA_ENTRY_GRANT_CREATE` | TEAM | TeamPasswordEntry | `{ grantId, serviceAccountId, fingerprint }` | — (export-only) |
| `SA_ENTRY_GRANT_REFRESH` | TEAM | TeamPasswordEntry | `{ grantId, serviceAccountId, fingerprint, previousFingerprint? }` (`previousFingerprint` only when the recipient key changed) | — (export-only) |
| `SA_ENTRY_GRANT_REVOKE` | TEAM | TeamPasswordEntry | `{ grantId, serviceAccountId, fingerprint }` | — (export-only) |
| `SA_ENTRY_GRANT_ACCESS` | TEAM | TeamPasswordEntry | `{ entryId }`; actor SERVICE_ACCOUNT, `serviceAccountId` set; enqueued in the transaction that reads the grant | — (export-only) |
| `SA_ENTRY_GRANT_ACCESS_REFUSED` | TEAM | TeamPasswordEntry | `{ entryId }`; a fetch of a grant that is not live (a broken job); same actor and enqueue as `SA_ENTRY_GRANT_ACCESS` | — (export-only) |

**Notes:**
- A group of its own rather than `group:team`: `SA_ENTRY_GRANT_ACCESS` fires on every unattended fetch, so a team webhook subscribed to membership changes would otherwise receive the job volume too. Subscribe to `group:machineAccess` explicitly to receive these.

### Emergency Access (`group:emergency`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `EMERGENCY_GRANT_CREATE` | PERSONAL | EmergencyAccessGrant | `{ granteeEmail, waitDays }` | eaGrantCreatedFor template |
| `EMERGENCY_GRANT_ACCEPT` | PERSONAL | EmergencyAccessGrant | `{ ownerId }` | eaGrantAcceptedBy template |
| `EMERGENCY_GRANT_REJECT` | PERSONAL | EmergencyAccessGrant | `{ ownerId, declinedBy }` or `{ ownerId, rejectedBy }` | eaGrantRejectedBy template |
| `EMERGENCY_GRANT_CONFIRM` | PERSONAL | EmergencyAccessGrant | `{ ownerId, granteeId, wrapVersion, keyVersion }` | eaGrantConfirmedFor template |
| `EMERGENCY_ACCESS_REQUEST` | PERSONAL | EmergencyAccessGrant | `{ ownerId, granteeId, waitDays }` | eaAccessRequestedBy template |
| `EMERGENCY_ACCESS_ACTIVATE` | PERSONAL | EmergencyAccessGrant | `{ ownerId, granteeId, earlyApproval }` | eaAccessActivatedFor template |
| `EMERGENCY_ACCESS_REVOKE` | PERSONAL / TENANT | EmergencyAccessGrant | `{ ownerId, granteeId, permanent }` (+ `revokedById` when TENANT) | eaAccessRevokedFor template |
| `EMERGENCY_VAULT_ACCESS` | PERSONAL | EmergencyAccessGrant | `{ ownerId, granteeId, entryCount }` | viewedByOwner template, entryCount |

**Notes:**
- `ownerId` added to GRANT_CONFIRM, ACCESS_REQUEST, ACCESS_REVOKE, decline/reject by `audit-metadata-standardize` branch.
- `granteeId` added to ACCESS_REQUEST, VAULT_ACCESS by `audit-metadata-standardize` branch.
- `declinedBy`/`rejectedBy` added by `audit-metadata-standardize` branch (captures who performed the action when granteeId is NULL in PENDING state).
- `ownerId`, `granteeId`, `wrapVersion`, `keyVersion`, `declinedBy`, `rejectedBy` are export-only (internal IDs).
- `earlyApproval` added by `fix-audit-log-consistency` branch.
- UI renders emergency access using `relatedUsers` map to resolve user IDs to names.

### API Keys (`group:apiKeys`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `API_KEY_CREATE` | PERSONAL | ApiKey | `{ name, scopes }` | name |
| `API_KEY_REVOKE` | PERSONAL | ApiKey | — | — |

### Travel Mode (`group:travelMode`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `TRAVEL_MODE_ENABLE` | PERSONAL | — | — | — |
| `TRAVEL_MODE_DISABLE` | PERSONAL | — | — | — |
| `TRAVEL_MODE_DISABLE_FAILED` | PERSONAL | — | — | — |

### Passkeys (`group:webauthn`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `WEBAUTHN_CREDENTIAL_REGISTER` | PERSONAL | WebAuthnCredential | `{ credentialId, deviceType, backedUp, prfSupported }` | deviceType |
| `WEBAUTHN_CREDENTIAL_DELETE` | PERSONAL | WebAuthnCredential | — | — |

### Watchtower

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `WATCHTOWER_ALERT_SENT` | PERSONAL/TEAM | — | `{ newBreachCount, teamId? }` | newBreachCount |

### Admin (`group:admin`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `MASTER_KEY_ROTATION` | TEAM | — | `{ targetVersion, revokedShares }` | — (export-only) |
| `TEAM_E2E_MIGRATION` | TEAM | — | — | — |
| `TEAM_KEY_ROTATION` | TEAM | TeamPasswordEntry | `{ fromVersion, toVersion, entriesRotated, entriesCarried, membersUpdated }` | — (export-only) |
| `TEAM_KEY_ROTATION_CARRY` | TEAM | TeamPasswordEntry | `{ reason, teamKeyVersion }` | — (export-only) |
| `TEAM_ENTRY_REKEY` | TEAM | TeamPasswordEntry | `{ fromItemKeyVersion, toItemKeyVersion, fromTeamKeyVersion, toTeamKeyVersion, retained }` | — (export-only) |
| `TEAM_ATTACHMENT_MIGRATE` | TEAM | Attachment | `{ entryId, fromEncryptionMode, toItemKeyVersion }` | — (export-only) |
| `TEAM_MEMBER_KEY_PRUNED` | TEAM | Team | `{ keyVersions, rows, holderUserIds, holderUserIdsOmitted }` | — (export-only) |
| `TEAM_MEMBER_KEY_DISTRIBUTE` | TEAM | TeamMember | — | — |
| `POLICY_UPDATE` | TEAM | Team | `{ ...policyFields }` | — (export-only) |
| `AUDIT_LOG_DOWNLOAD` | PERSONAL/TEAM/TENANT | — | `{ format, from?, to?, actions?, actorType? }` — the filters the download applied (dates as ISO instants; the tenant download always applies a range); tenant download adds `actorUserId?`, `scope?`, `teamId?` | format |
| `ADMIN_VAULT_RESET_INITIATE` | TENANT | User | `{ resetId }` | — (export-only) |
| `ADMIN_VAULT_RESET_EXECUTE` | TENANT | User | `{ deletedEntries, deletedAttachments, ... }` | deletedEntries |
| `ADMIN_VAULT_RESET_REVOKE` | TENANT | User | `{ revokedById, resetId }` (admin revoke) or `{ resetId, initiatedById, reason: "INITIATOR_DEPARTED" }` (departure) | — (export-only) |
| `TENANT_ROLE_UPDATE` | TENANT | TenantMember | `{ newRole, previousRole, transfer }` | roleChange template |
| `TENANT_MEMBER_PASSKEY_REVOKE` | TENANT | WebAuthnCredential | `{ targetUserId, credentialId, registeredInTenant, sessions, extensionTokens, apiKeys, ... }` | — (export-only) |
| `TENANT_MEMBER_PASSKEY_REVOKE_ALL` | TENANT | User | `{ targetUserId, passkeys, credentialIds, credentialIdsOmitted, sessions, extensionTokens, apiKeys, ..., <kind>Contained, <kind>Skipped, unlinkedAccountIds, unlinkedAccountIdsOmitted }` | — (export-only) |
| `EMERGENCY_ACCESS_REVOKE` | TENANT | EmergencyAccessGrant | `{ ownerId, granteeId, permanent: true, revokedById }` | — (export-only) |
| `ACCOUNT_PROVIDER_REKEYED` | TENANT | TenantMember | `{ movedUserId, previousProvider, provider, claims, claimsOmitted, runId, by }` | — (export-only) |

**Notes:**
- `resetId` added to ADMIN_VAULT_RESET_INITIATE by `audit-metadata-standardize` branch.
- System events (TEAM_E2E_MIGRATION) have no ip/userAgent.
- TEAM_KEY_ROTATION: `targetType` is TeamPasswordEntry, `targetId` is teamId. Written in the rotation's transaction, so a rotation that rolls back leaves no row.
- TEAM_KEY_ROTATION_CARRY: one row per entry a rotation left unchanged (written in the rotation's transaction beside the summary TEAM_KEY_ROTATION row); `targetId` is the entry id, `reason` is `not_held`, `undecryptable` or `key_invalid` as claimed by the rotating member (the row's actor), `teamKeyVersion` the entry's version. An `undecryptable` / `key_invalid` carry is that member's unverifiable claim; the entry stays on its old key until another holder re-keys it.
- TEAM_ENTRY_REKEY / TEAM_ATTACHMENT_MIGRATE: written in the re-key / migrate transaction (team-key-rotation-rekey plan C2/C4). The original history and attachment attribution is kept although the actor rewrote the ciphertext. TEAM_ENTRY_REKEY: `fromTeamKeyVersion` is the team key version the replaced ItemKey was created under (0 when unknown), `retained` lists the history rows left as they were (`{ id, teamKeyVersion, itemKeyVersion }` each). TEAM_ATTACHMENT_MIGRATE: `toItemKeyVersion` is the ItemKey version the attachment's CEK is now wrapped under.
- TEAM_MEMBER_KEY_PRUNED: the retention GC worker deleted old team key versions no row of the team references (#1009; `RETENTION_GC_TEAM_KEY_PRUNE_ENABLED`). Actor SYSTEM, no IP, user agent `retention-gc-worker`; one row per team per tick, written in the prune's transaction. `targetId` is the team id, `keyVersions` the versions deleted, `rows` the `team_member_keys` rows deleted, `holderUserIds` the first 100 user ids that held any of them (sorted), `holderUserIdsOmitted` how many more — the record of who held a version once its rows are gone.
- TENANT_ROLE_UPDATE: `transfer` is true for ownership transfers.
- Departure revocations of footholds the member created (member-foothold-containment C4): when a tenant membership ends (tenant deactivation, SCIM DELETE, a deactivated create) or a deactivated member returns, the same transaction revokes, after the credentials, the live service-account tokens the member minted in the tenant (`SERVICE_ACCOUNT_TOKEN_REVOKE`, `{ serviceAccountId, targetUserId, reason: "CREATOR_DEPARTED" }`) and the admin vault resets they initiated that are not yet approved, executed, revoked or expired (`ADMIN_VAULT_RESET_REVOKE`, `targetId` the reset's target user, `{ resetId, initiatedById, reason: "INITIATOR_DEPARTED" }`). One row per revoked item, actor the departure's actor; the reset's target is not notified. Approved resets stay.
- ACCOUNT_PROVIDER_REKEYED: `tenant-domain rekey-accounts --apply` moved a member's account from the legacy `saml-jackson` provider (`previousProvider`) to a per-connection provider (`provider`) and re-encrypted its stored OAuth tokens under the new provider (#954). One row per moved account, written in the move's transaction, so a run that rolls back leaves none. Actor SYSTEM; `by` is the operator's self-asserted `--by` label; `targetId` is the member's `tenant_members` id, `movedUserId` the user. `claims` is the first 10 of the tenant's claims bound to `provider` that the move was checked against, `claimsOmitted` how many more; `runId` is shared by every row of one run. The provider account id and the tokens are not recorded.
- TENANT_MEMBER_PASSKEY_REVOKE: a tenant admin deleted a member's passkey (#974). Written in the transaction that deletes the credential and revokes the member's sessions and tokens in every tenant (the passkey is user-global); the counts are those revocations. `registeredInTenant` is false for a passkey registered under another tenant; that tenant gets its own row (see below).
- TENANT_MEMBER_PASSKEY_REVOKE_ALL: a tenant admin deleted every passkey a member has, in every tenant, with the same revocations in the same transaction (#974). `passkeys` is how many were deleted, `credentialIds` the first 10 public credential ids (each cut to 512 characters), `credentialIdsOmitted` how many more there were. The containment path: under the member's credential lock no passkey can be registered meanwhile. It is written for a member with no passkeys too (`passkeys: 0`): their sessions and tokens still end (#1016).
- TENANT_MEMBER_PASSKEY_REVOKE_ALL with containment (#1016): when the admin also chose linked accounts to unlink or footholds the member created to revoke, they are written in the same transaction, after the passkeys and sessions, and the row adds per kind `<kind>Contained` (rows written) and `<kind>Skipped` (named ids that matched nothing live of the member's in this tenant), for the kinds the request named: `accounts`, `scimTokens`, `serviceAccounts`, `serviceAccountTokens`, `mcpClients`, `breakglassGrants`, `tenantWebhooks`, `vaultResets`, `shareLinks`, `auditDeliveryTargets`, `emergencyAccessGrants`. `unlinkedAccountIds` is the first 10 unlinked account ids, `unlinkedAccountIdsOmitted` how many more. An unlinked account is recorded only here. Every other revoked row also gets its own row from the admin, in the same transaction: `SCIM_TOKEN_REVOKE` (`{ targetUserId }`), `SERVICE_ACCOUNT_UPDATE` and `MCP_CLIENT_UPDATE` (`{ isActive: false, tokensRevoked, targetUserId }` — the service account's tokens, or the MCP client's access and refresh tokens, are revoked with it, so a later reactivation revives none), `SERVICE_ACCOUNT_TOKEN_REVOKE` (`{ serviceAccountId, targetUserId }`; a named token already revoked with its contained service account in the same step adds `revokedWithServiceAccount: true` and counts as contained, not skipped), `PERSONAL_LOG_ACCESS_REVOKE` (`{ grantId, requesterId, targetUserId, revokedById }` — here `requesterId` is the contained member, who requested the grant, and `targetUserId` and the row's `targetId` are the break-glass target whose personal logs the grant opened, not the contained member; `revokedById` is the admin), `TENANT_WEBHOOK_DELETE` (`{ webhookId, url, targetUserId }`), `ADMIN_VAULT_RESET_REVOKE` (`{ resetId, initiatedById, revokedById }`), the TENANT-scope `SHARE_REVOKE` / `SEND_REVOKE` (`{ targetUserId, revokedById }`; team share links the member created included), `AUDIT_DELIVERY_TARGET_DEACTIVATE` (`{ targetId, kind, targetUserId, pendingDeliveries }`, the last the queued deliveries it parked; deliveries already queued for it stay PENDING, unclaimed, and expire as FAILED with an `AUDIT_DELIVERY_DEAD_LETTER` `error: "target inactive"` row after `OUTBOX_RETENTION_HOURS` unless the target is reactivated first) and the TENANT-scope `EMERGENCY_ACCESS_REVOKE` (the grantee is not emailed). Delivery targets with no recorded creator (`created_by_id` NULL) are not listed or covered.
- AUDIT_DELIVERY_TARGET_DEACTIVATE / AUDIT_DELIVERY_TARGET_REACTIVATE from the delivery-target settings record `{ targetId, kind, pendingDeliveries }`: the queued deliveries the toggle parks (deactivate) or releases to the destination (reactivate). A parked delivery is not sent; one still parked after `OUTBOX_RETENTION_HOURS` expires as FAILED with an `AUDIT_DELIVERY_DEAD_LETTER` row (`error: "target inactive"`).
- Both passkey revoke actions also write a row into each other tenant a revoked passkey was registered under, in the same transaction: actor SYSTEM (`userId` the system actor, no IP or user agent), metadata `{ targetUserId, revokedFromTenantId, ... }` naming only that tenant's passkeys (`credentialId` + `registeredInTenant: true`, or `passkeys` / `credentialIds` / `credentialIdsOmitted`) — not the revoking admin, nor the session/token counts across the member's tenants. With containment, an unlinked account or a revoked emergency-access grant filed under another tenant is counted into that tenant's row (`accountsUnlinked`, `emergencyAccessGrantsRevoked`); a tenant reached only through them gets one row too (`passkeys: 0`). Never two rows per tenant.

### SCIM Provisioning (`group:scim`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `SCIM_TOKEN_CREATE` | TENANT | ScimToken | `{ description, expiresInDays }` | description |
| `SCIM_TOKEN_REVOKE` | TENANT | ScimToken | — | — |
| `SCIM_USER_CREATE` | TENANT | ScimExternalMapping | `{ email, externalId }` | email |
| `SCIM_USER_UPDATE` | TENANT | ScimExternalMapping | PUT: `{ email, externalId, active }` / PATCH: `{ active?, name? }` | email, active |
| `SCIM_USER_DEACTIVATE` | TENANT | ScimExternalMapping | — | — |
| `SCIM_USER_REACTIVATE` | TENANT | ScimExternalMapping | — | — |
| `SCIM_USER_DELETE` | TENANT | ScimExternalMapping | — | — |
| `SCIM_GROUP_UPDATE` | TENANT | Team | `{ displayName, members }` | displayName |

### Team Webhooks (`group:webhook`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `WEBHOOK_CREATE` | TEAM | — | `{ webhookId, url }` | — (export-only) |
| `WEBHOOK_DELETE` | TEAM | — | `{ webhookId, url }` | — (export-only) |
| `WEBHOOK_DELIVERY_FAILED` | TEAM | — | `{ webhookId, url, failCount }` | failCount |

**Notes:**
- WEBHOOK_DELIVERY_FAILED is a system event: no ip/userAgent, userId is `"system"`.

### Tenant Webhooks (`group:tenantWebhook`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `TENANT_WEBHOOK_CREATE` | TENANT | — | `{ webhookId, url }` | — (export-only) |
| `TENANT_WEBHOOK_DELETE` | TENANT | — | `{ webhookId, url }` | — (export-only) |
| `TENANT_WEBHOOK_DELIVERY_FAILED` | TENANT | — | `{ webhookId, url, failCount }` | failCount |

**Notes:**
- TENANT_WEBHOOK_DELIVERY_FAILED is a system event: no ip/userAgent, userId is `"system"`.
- Tenant webhooks subscribe to a subset of tenant audit actions (19 total). Excludes the TENANT_WEBHOOK group itself (prevents self-referential loops) and privacy-sensitive actions (PERSONAL_LOG_ACCESS_VIEW, PERSONAL_LOG_ACCESS_EXPIRE).

### Directory Sync (`group:directorySync`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `DIRECTORY_SYNC_CONFIG_CREATE` | TENANT | DirectorySyncConfig | `{ provider, syncIntervalMinutes }` | provider |
| `DIRECTORY_SYNC_CONFIG_UPDATE` | TENANT | DirectorySyncConfig | `{ provider, syncIntervalMinutes }` | provider |
| `DIRECTORY_SYNC_CONFIG_DELETE` | TENANT | DirectorySyncConfig | — | — |
| `DIRECTORY_SYNC_RUN` | TENANT | DirectorySyncConfig | `{ dryRun, force, usersCreated, usersUpdated, usersDeactivated }` | usersCreated, usersUpdated, usersDeactivated |
| `DIRECTORY_SYNC_STALE_RESET` | TENANT | DirectorySyncConfig | `{ staleSince }` | — (export-only) |

**Notes:**
- DIRECTORY_SYNC_STALE_RESET is a system event: no ip/userAgent.

### Break-Glass Access (`group:breakglass`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `PERSONAL_LOG_ACCESS_REQUEST` | TENANT | User | `{ targetUserId, targetUserEmail, reason, incidentRef, grantId }` | targetUserEmail, reason |
| `PERSONAL_LOG_ACCESS_VIEW` | TENANT | User | `{ grantId, targetUserId }` | — (export-only) |
| `PERSONAL_LOG_ACCESS_REVOKE` | TENANT | User | `{ grantId, requesterId, targetUserId, revokedById }` | — (export-only) |
| `PERSONAL_LOG_ACCESS_EXPIRE` | TENANT | User | `{ grantId, targetUserId }` | — (export-only) |

**Notes:**
- Break-Glass allows tenant admins to access a user's personal audit logs with justification.
- PERSONAL_LOG_ACCESS_VIEW: Rate-limited to one audit log entry per hour per grant (in-memory deduplication).
- PERSONAL_LOG_ACCESS_EXPIRE: System event (no ip/userAgent), lazily recorded on first access attempt after grant expiration.
- `requesterId`, `revokedById`, `grantId`, `targetUserId` are export-only (internal IDs).

### Service Accounts (`group:serviceAccount`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `SERVICE_ACCOUNT_KEY_REGISTER` | TENANT | ServiceAccount | `{ fingerprint, invalidatedGrantCount }` (grants moved from live to invalidated by this registration) | — (export-only) |
| `SERVICE_ACCOUNT_KEY_CLEAR` | TENANT | ServiceAccount | `{ fingerprint, invalidatedGrantCount }` (`fingerprint` is the cleared key's) | — (export-only) |

### Access Control

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `ACCESS_DENIED` | TENANT | — | `{ clientIp, reason }` | — (export-only) |

**Notes:**
- Logged when IP/network access restrictions block a request.
- userId may be `"unknown"` if no session exists at the time of denial.

### MCP Clients (`group:mcpClient`)

| Action | Scope | targetType | metadata | UI display |
|--------|-------|------------|----------|------------|
| `MCP_CLIENT_CREATE` | TENANT | McpClient | `{ name }` | name |
| `MCP_CLIENT_UPDATE` | TENANT | McpClient | `{ name }` (containment: `{ isActive: false, tokensRevoked, targetUserId }`) | name |
| `MCP_CLIENT_DELETE` | TENANT | McpClient | `{ name }` | name |
| `MCP_CLIENT_DCR_REGISTER` | TENANT | McpClient | `{ clientName, ip }` | clientName |
| `MCP_CLIENT_DCR_CLAIM` | TENANT | McpClient | `{ clientId, tenantId }` | clientId |
| `MCP_CLIENT_DCR_CLEANUP` | TENANT | — | `{ purgedCount, triggeredBy, sweepIntervalMs }` | purgedCount |
| `MCP_CLIENT_DCR_CLEANUP_DEPRECATED_CALL` | TENANT | — | `{ tokenSubjectUserId, tokenId, deprecated, replacement }` | — (deprecation notice) |
| `MCP_CONSENT_GRANT` | TENANT | McpClient | `{ clientId, scopes }` | scopes |
| `MCP_CONSENT_DENY` | TENANT | McpClient | `{ clientId }` | — |
| `MCP_REFRESH_TOKEN_ROTATE` | TENANT | McpAccessToken | `{ clientId }` | — |
| `MCP_REFRESH_TOKEN_REPLAY` | TENANT | McpAccessToken | `{ clientId, presentedClientId, familyId, reason }` | — (security event) |

**Notes:**
- `MCP_CLIENT_DCR_REGISTER` is a system event (no user session at registration time).
- `MCP_REFRESH_TOKEN_REPLAY` is a security event indicating potential token theft. `clientId` is the token-row-derived (stored) client id — authoritative attribution; `presentedClientId` is the `client_id` the caller claimed in the request body, which an attacker replaying a stolen token controls.

---

## Action Group Definitions

### Personal Scope (15 groups)

| Group | Actions |
|-------|---------|
| `group:auth` | AUTH_LOGIN, AUTH_LOGOUT, VAULT_UNLOCK_FAILED, VAULT_LOCKOUT_TRIGGERED, RECOVERY_KEY_CREATED, RECOVERY_KEY_REGENERATED, RECOVERY_PASSPHRASE_RESET, VAULT_PASSPHRASE_CHANGE, VAULT_SETUP, VAULT_RESET_EXECUTED, SESSION_REVOKE, SESSION_REVOKE_ALL, SESSION_EVICTED, WATCHTOWER_ALERT_SENT, ADMIN_VAULT_RESET_INITIATE, ADMIN_VAULT_RESET_EXECUTE, ADMIN_VAULT_RESET_REVOKE |
| `group:entry` | ENTRY_CREATE, ENTRY_UPDATE, ENTRY_TRASH, ENTRY_PERMANENT_DELETE, ENTRY_RESTORE |
| `group:bulk` | ENTRY_BULK_TRASH, ENTRY_EMPTY_TRASH, ENTRY_BULK_ARCHIVE, ENTRY_BULK_UNARCHIVE, ENTRY_BULK_RESTORE |
| `group:transfer` | ENTRY_IMPORT, ENTRY_EXPORT |
| `group:attachment` | ATTACHMENT_UPLOAD, ATTACHMENT_DELETE |
| `group:team` | TEAM_MEMBER_INVITE, TEAM_MEMBER_REMOVE, TEAM_ROLE_UPDATE |
| `group:folder` | FOLDER_CREATE, FOLDER_UPDATE, FOLDER_DELETE |
| `group:history` | ENTRY_HISTORY_RESTORE, HISTORY_PURGE |
| `group:share` | SHARE_CREATE, SHARE_REVOKE, SHARE_ACCESS_VERIFY_SUCCESS, SHARE_ACCESS_VERIFY_FAILED |
| `group:send` | SEND_CREATE, SEND_REVOKE |
| `group:emergency` | EMERGENCY_GRANT_CREATE, EMERGENCY_GRANT_ACCEPT, EMERGENCY_GRANT_REJECT, EMERGENCY_GRANT_CONFIRM, EMERGENCY_ACCESS_REQUEST, EMERGENCY_ACCESS_ACTIVATE, EMERGENCY_ACCESS_REVOKE, EMERGENCY_VAULT_ACCESS |
| `group:apiKeys` | API_KEY_CREATE, API_KEY_REVOKE |
| `group:travelMode` | TRAVEL_MODE_ENABLE, TRAVEL_MODE_DISABLE, TRAVEL_MODE_DISABLE_FAILED |
| `group:webauthn` | WEBAUTHN_CREDENTIAL_REGISTER, WEBAUTHN_CREDENTIAL_DELETE |
| `group:delegation` | DELEGATION_CREATE, DELEGATION_REVOKE, DELEGATION_EXPIRE, DELEGATION_READ, DELEGATION_CHECK |

### Team Scope (11 groups)

| Group | Actions |
|-------|---------|
| `group:entry` | ENTRY_CREATE, ENTRY_UPDATE, ENTRY_TRASH, ENTRY_PERMANENT_DELETE, ENTRY_RESTORE |
| `group:bulk` | ENTRY_BULK_TRASH, ENTRY_EMPTY_TRASH, ENTRY_BULK_ARCHIVE, ENTRY_BULK_UNARCHIVE, ENTRY_BULK_RESTORE |
| `group:transfer` | ENTRY_EXPORT |
| `group:attachment` | ATTACHMENT_UPLOAD, ATTACHMENT_DELETE |
| `group:folder` | FOLDER_CREATE, FOLDER_UPDATE, FOLDER_DELETE |
| `group:history` | ENTRY_HISTORY_RESTORE, HISTORY_PURGE |
| `group:team` | TEAM_MEMBER_ADD, TEAM_MEMBER_INVITE, TEAM_MEMBER_REMOVE, TEAM_ROLE_UPDATE, TEAM_MEMBER_TENANT_DEACTIVATE, TEAM_MEMBER_TENANT_RESTORE, TEAM_OWNER_ASSIGNED_BY_TENANT_ADMIN, SCIM_GROUP_MAPPING_CREATE, TEAM_MEMBER_SCIM_PENDING, TEAM_MEMBER_SCIM_PENDING_WITHDRAW, TEAM_MEMBER_SCIM_REMOVE, TEAM_MEMBER_SCIM_ROLE_UPDATE, TEAM_MEMBER_SCIM_APPROVE, TEAM_MEMBER_SCIM_REJECT, TEAM_MEMBER_INVITE_ACCEPT, TEAM_MEMBER_INVITE_CANCEL, TEAM_MEMBER_OPERATOR_READMIT |
| `group:machineAccess` | SA_ENTRY_GRANT_CREATE, SA_ENTRY_GRANT_REFRESH, SA_ENTRY_GRANT_REVOKE, SA_ENTRY_GRANT_ACCESS, SA_ENTRY_GRANT_ACCESS_REFUSED |
| `group:share` | SHARE_CREATE, SHARE_REVOKE, SHARE_ACCESS_VERIFY_SUCCESS, SHARE_ACCESS_VERIFY_FAILED |
| `group:admin` | MASTER_KEY_ROTATION, TEAM_E2E_MIGRATION, TEAM_KEY_ROTATION, TEAM_KEY_ROTATION_CARRY, TEAM_ENTRY_REKEY, TEAM_ATTACHMENT_MIGRATE, TEAM_MEMBER_KEY_PRUNED, TEAM_MEMBER_KEY_DISTRIBUTE, POLICY_UPDATE, AUDIT_LOG_DOWNLOAD, WATCHTOWER_ALERT_SENT, ADMIN_VAULT_RESET_INITIATE, ADMIN_VAULT_RESET_EXECUTE |
| `group:scim` | SCIM_TOKEN_CREATE, SCIM_TOKEN_REVOKE, SCIM_USER_CREATE, SCIM_USER_UPDATE, SCIM_USER_DEACTIVATE, SCIM_USER_REACTIVATE, SCIM_USER_DELETE, SCIM_GROUP_UPDATE |
| `group:webhook` | WEBHOOK_CREATE, WEBHOOK_DELETE, WEBHOOK_DELIVERY_FAILED |

### Tenant Scope (12 groups)

| Group | Actions |
|-------|---------|
| `group:admin` | ADMIN_VAULT_RESET_INITIATE, ADMIN_VAULT_RESET_APPROVE, ADMIN_VAULT_RESET_EXECUTE, ADMIN_VAULT_RESET_REVOKE, TENANT_ROLE_UPDATE, TENANT_MEMBER_LOCKOUT_CLEAR, TENANT_MEMBER_PASSKEY_REVOKE, TENANT_MEMBER_PASSKEY_REVOKE_ALL, EMERGENCY_ACCESS_REVOKE, USER_TENANT_REALIGNED, ACCOUNT_PROVIDER_REKEYED, POLICY_UPDATE, TEAM_POLICY_CLAMPED_BY_TENANT, ACCESS_DENIED, MASTER_KEY_ROTATION, MASTER_KEY_ROTATION_INITIATE, MASTER_KEY_ROTATION_APPROVE, MASTER_KEY_ROTATION_EXECUTE, MASTER_KEY_ROTATION_REVOKE, VERIFIER_PEPPER_ROTATE_BEGIN, VERIFIER_PEPPER_ROTATE_COMPLETE, VERIFIER_PEPPER_ROTATE_ROLLBACK, VERIFIER_PEPPER_MISSING, AUDIT_LOG_DOWNLOAD, HISTORY_PURGE, AUDIT_LOG_PURGE, PASSKEY_ENFORCEMENT_BLOCKED, OPERATOR_TOKEN_CREATE, OPERATOR_TOKEN_REVOKE |
| `group:scim` | SCIM_TOKEN_CREATE, SCIM_TOKEN_REVOKE, SCIM_USER_CREATE, SCIM_USER_UPDATE, SCIM_USER_DEACTIVATE, SCIM_USER_REACTIVATE, SCIM_USER_REACTIVATION_REFUSED, SCIM_USER_DELETE, SCIM_GROUP_UPDATE |
| `group:directorySync` | DIRECTORY_SYNC_CONFIG_CREATE, DIRECTORY_SYNC_CONFIG_UPDATE, DIRECTORY_SYNC_CONFIG_DELETE, DIRECTORY_SYNC_RUN, DIRECTORY_SYNC_STALE_RESET, DIRECTORY_SYNC_ACTIVATION_REFUSED |
| `group:breakglass` | PERSONAL_LOG_ACCESS_REQUEST, PERSONAL_LOG_ACCESS_VIEW, PERSONAL_LOG_ACCESS_REVOKE, PERSONAL_LOG_ACCESS_EXPIRE |
| `group:tenantWebhook` | TENANT_WEBHOOK_CREATE, TENANT_WEBHOOK_DELETE, TENANT_WEBHOOK_DELIVERY_FAILED |
| `group:serviceAccount` | SERVICE_ACCOUNT_CREATE, SERVICE_ACCOUNT_UPDATE, SERVICE_ACCOUNT_DELETE, SERVICE_ACCOUNT_TOKEN_CREATE, SERVICE_ACCOUNT_TOKEN_REVOKE, SERVICE_ACCOUNT_KEY_REGISTER, SERVICE_ACCOUNT_KEY_CLEAR, ACCESS_REQUEST_CREATE, ACCESS_REQUEST_APPROVE, ACCESS_REQUEST_DENY |
| `group:mcpClient` | MCP_CLIENT_CREATE, MCP_CLIENT_UPDATE, MCP_CLIENT_DELETE, MCP_CLIENT_DCR_REGISTER, MCP_CLIENT_DCR_CLAIM, MCP_CLIENT_DCR_CLEANUP, MCP_CLIENT_DCR_CLEANUP_DEPRECATED_CALL, MCP_CONSENT_GRANT, MCP_CONSENT_DENY, MCP_REFRESH_TOKEN_ROTATE, MCP_REFRESH_TOKEN_REPLAY, MCP_REFRESH_TOKEN_FAMILY_REVOKED |
| `group:delegation` | DELEGATION_CREATE, DELEGATION_REVOKE, DELEGATION_EXPIRE, DELEGATION_READ, DELEGATION_CHECK |
| `group:maintenance` | AUDIT_OUTBOX_REAPED, AUDIT_OUTBOX_DEAD_LETTER, AUDIT_OUTBOX_RETENTION_PURGED, AUDIT_OUTBOX_METRICS_VIEW, AUDIT_OUTBOX_PURGE_EXECUTED, RETENTION_GC_SWEEP, CREDENTIAL_RETENTION_PURGED, TRASH_RETENTION_PURGED, HISTORY_RETENTION_PURGED, LOG_RETENTION_PURGED, SECURITY_RECORD_RETENTION_PURGED, AUDIT_DELIVERY_FAILED, AUDIT_DELIVERY_DEAD_LETTER, AUDIT_WEBHOOK_DELIVERY_DEAD_LETTER, AUDIT_ANCHOR_PUBLISHED, AUDIT_ANCHOR_PUBLISH_FAILED, AUDIT_ANCHOR_PUBLISH_PAUSED, AUDIT_ANCHOR_KEY_ROTATED, AUDIT_CHAIN_VERIFY, RATE_LIMIT_FAIL_CLOSED |
| `group:auditDeliveryTarget` | AUDIT_DELIVERY_TARGET_CREATE, AUDIT_DELIVERY_TARGET_DEACTIVATE, AUDIT_DELIVERY_TARGET_REACTIVATE |
| `group:share` | SHARE_REVOKE (containment only) |
| `group:send` | SEND_REVOKE (containment only) |

---

## Operator Listing: Pre-existing SCIM Admissions (C7)

`scim-team-admission-approval` leaves memberships SCIM admitted before this
change active (SC1 — no retroactive backfill). The query below lists them, so
an operator can review memberships that gained team access without going
through the new approval step.

```sql
SELECT tm.team_id, tm.user_id, tm.role, tm.created_at
  FROM team_members tm
 WHERE tm.scim_managed = true
   AND tm.deactivated_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM audit_logs al
      WHERE al.action = 'TEAM_MEMBER_SCIM_APPROVE'
        AND al.team_id = tm.team_id
        AND al.target_id = tm.user_id::text
   )
 ORDER BY tm.team_id, tm.user_id;
```

Read-only. Run it as the table owner (`passwd_user`, the role
`MIGRATION_DATABASE_URL` points at in dev) — under `passwd_app` with FORCE RLS
it returns an empty set regardless of the real answer, because every row
belongs to some other tenant's RLS-scoped view:

```bash
psql "$MIGRATION_DATABASE_URL" -c "
  SELECT tm.team_id, tm.user_id, tm.role, tm.created_at
    FROM team_members tm
   WHERE tm.scim_managed = true
     AND tm.deactivated_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM audit_logs al
        WHERE al.action = 'TEAM_MEMBER_SCIM_APPROVE'
          AND al.team_id = tm.team_id
          AND al.target_id = tm.user_id::text
     )
   ORDER BY tm.team_id, tm.user_id;
"
```

Run against the dev database (2026-11-03): 0 rows — no pre-existing
`scim_managed` active membership lacked a `TEAM_MEMBER_SCIM_APPROVE` row at
the time this query was written and verified (seeded and rolled back a
matching row first to confirm the query returns a non-empty result when one
exists). A non-empty result in a real deployment means the listed
memberships were admitted by a SCIM group sync before this change and never
went through team approval — review them manually; a UI listing is a
follow-up issue.

---

## AUDIT_TARGET_TYPE Constants (18)

| Constant | Value |
|----------|-------|
| `PASSWORD_ENTRY` | PasswordEntry |
| `TEAM_PASSWORD_ENTRY` | TeamPasswordEntry |
| `ATTACHMENT` | Attachment |
| `FOLDER` | Folder |
| `TEAM_FOLDER` | TeamFolder |
| `EMERGENCY_ACCESS_GRANT` | EmergencyAccessGrant |
| `PASSWORD_SHARE` | PasswordShare |
| `SESSION` | Session |
| `TEAM` | Team |
| `TEAM_MEMBER` | TeamMember |
| `TEAM_INVITATION` | TeamInvitation |
| `API_KEY` | ApiKey |
| `WEBAUTHN_CREDENTIAL` | WebAuthnCredential |
| `SCIM_TOKEN` | ScimToken |
| `SCIM_EXTERNAL_MAPPING` | ScimExternalMapping |
| `DIRECTORY_SYNC_CONFIG` | DirectorySyncConfig |
| `TENANT_MEMBER` | TenantMember |

**Note:** Break-Glass actions use the string `"User"` directly (not a constant).

---

## UI Display

### Personal Audit Log (`/dashboard/audit-logs`)

- **Layout**: Card-based vertical list with action icon, label, target, date, and IP
- **Filtering**: Date range (from/to) + action group filter with search
- **Pagination**: Cursor-based, 50 per page
- **Entry names**: Client-side decrypted from `encryptedOverview` blobs
- **Emergency access**: Resolves user IDs to names via `relatedUsers` map
- **i18n**: All action labels and metadata templates localized (en/ja)

### Team Audit Log (`/dashboard/teams/[teamId]/audit-logs`)

- Same card-based layout with user avatar display
- "Operated by" shows team member info
- Export can be disabled by team policy (`allowExport`)
- Entry names decrypted client-side using team key

### Tenant Audit Log (`/dashboard/tenant` — audit-logs tab)

- Embedded as `TenantAuditLogCard` within the tenant settings page (no standalone route)
- Accessible to tenant admins only
- Shows TENANT-scoped actions (admin resets, SCIM, directory sync, break-glass, tenant webhooks)

### Metadata Display in UI

| Pattern | Display format | Example |
|---------|---------------|---------|
| Bulk operations | "Selected: X / Moved: Y / Not moved: Z" | `bulkTrashMeta` |
| Empty trash | "Permanently deleted from trash: N" | `emptyTrashMeta` |
| Import | "File: X / Format: Y / Success: N / Failed: M" | `importMeta` |
| Export | "File: X / Count: N / Format: Y / Encrypted: yes/no" | `exportMeta` |
| Role change | "MEMBER -> ADMIN" | `roleChange` |
| Emergency access | Context-specific text with user names | `eaGrantCreatedFor`, etc. |
| Permanent delete | "Permanently deleted" label | `permanentDelete` |

---

## Export Formats

### CSV Download (`GET /api/audit-logs/download?format=csv`)

Headers: `id, action, targetType, targetId, ip, userAgent, createdAt, userId, userName, userEmail, metadata`

- Streaming response (no memory buffer)
- CSV injection prevention (escapes `=`, `+`, `-`, `@`, `\t`, `\r`)
- Batch processing: 500 records per chunk
- Max date range: 90 days
- Rate limit: 2 downloads/minute/user
- `metadata` column: `JSON.stringify(log.metadata ?? {})` — ALL fields included, no filtering

### JSONL Download (`GET /api/audit-logs/download?format=jsonl`)

One JSON object per line (NDJSON format). Same fields as CSV. Metadata is native JSON (not stringified).

### Team Download (`GET /api/teams/[teamId]/audit-logs/download`)

Same formats (CSV/JSONL). Requires `TEAM_UPDATE` permission. Respects team `allowExport` policy.

---

## Branch Change Summary

Changes across two feature branches that standardize audit log output:

### `fix-audit-log-consistency` (13 files)

| Change | Files |
|--------|-------|
| String literals -> `AUDIT_TARGET_TYPE.USER` constant | admin-reset, tenant reset routes |
| `extractRequestMeta(req)` spread pattern | recovery-key, vault reset routes |
| `metadata: { provider }` added to AUTH_LOGIN | `auth.ts` (Auth.js), passkey verify route |
| Duplicate `ip` in metadata removed | rotate-master-key route |
| `ownerId` added to emergency approve | approve route |
| `granteeId`, `earlyApproval` added to emergency activate/vault | vault route |

### `audit-metadata-standardize` (8 files)

| Change | Files |
|--------|-------|
| `keyVersion` added to RECOVERY_KEY_CREATED/REGENERATED | recovery-key generate route |
| `resetId` added to ADMIN_VAULT_RESET_INITIATE | tenant reset-vault route |
| `ownerId` added to GRANT_CONFIRM, ACCESS_REQUEST, ACCESS_REVOKE | confirm, request, revoke routes |
| `granteeId` added to ACCESS_REQUEST, VAULT_ACCESS | request, vault/entries routes |
| `declinedBy`/`rejectedBy` added to decline/reject | decline, reject routes |

---

## Source Files

| Component | Path |
|-----------|------|
| Constants | `src/lib/constants/audit/audit.ts`, `src/lib/constants/audit/audit-target.ts` |
| Logging function (`logAuditAsync`) | `src/lib/audit/audit.ts` — `logAudit`/`logAuditBatch` are deprecated; use `logAuditAsync`. Context helpers `personalAuditBase`, `teamAuditBase`, `tenantAuditBase` (#389) are enforced by the `*AuditBase` convention. |
| Auth adapter (SESSION_EVICTED) | `src/lib/auth/session/auth-adapter.ts` |
| Access restriction (ACCESS_DENIED) | `src/lib/auth/policy/access-restriction.ts` |
| Webhook dispatcher | `src/lib/webhook-dispatcher.ts` |
| Personal API | `src/app/api/audit-logs/route.ts` |
| Team API | `src/app/api/teams/[teamId]/audit-logs/route.ts` |
| Tenant API | `src/app/api/tenant/audit-logs/route.ts` |
| Personal download | `src/app/api/audit-logs/download/route.ts` |
| Team download | `src/app/api/teams/[teamId]/audit-logs/download/route.ts` |
| Tenant download | `src/app/api/tenant/audit-logs/download/route.ts` |
| Break-Glass routes | `src/app/api/tenant/breakglass/route.ts`, `src/app/api/tenant/breakglass/[id]/route.ts`, `src/app/api/tenant/breakglass/[id]/logs/route.ts` |
| Tenant webhooks | `src/app/api/tenant/webhooks/route.ts`, `src/app/api/tenant/webhooks/[webhookId]/route.ts` |
| Personal UI | `src/app/[locale]/dashboard/audit-logs/page.tsx` |
| Team UI | `src/app/[locale]/dashboard/teams/[teamId]/audit-logs/page.tsx` |
| Tenant UI (tab) | `src/components/settings/account/tenant-audit-log-card.tsx` (embedded in `src/app/[locale]/dashboard/tenant/page.tsx`) |
| i18n (en) | `messages/en/AuditLog.json` |
| i18n (ja) | `messages/ja/AuditLog.json` |
