export const API_PATH = {
  API_ROOT: "/api",
  AUTH_SESSION: "/api/auth/session",
  EXTENSION: "/api/extension",
  EXTENSION_TOKEN: "/api/extension/token",
  EXTENSION_TOKEN_REFRESH: "/api/extension/token/refresh",
  EXTENSION_TOKEN_EXCHANGE: "/api/extension/token/exchange",
  EXTENSION_BRIDGE_CODE: "/api/extension/bridge-code",
  EXTENSION_KEY_RESET: "/api/extension/key/reset",
  PASSWORDS: "/api/passwords",
  PASSWORDS_BULK_TRASH: "/api/passwords/bulk-trash",
  PASSWORDS_BULK_ARCHIVE: "/api/passwords/bulk-archive",
  PASSWORDS_BULK_RESTORE: "/api/passwords/bulk-restore",
  PASSWORDS_BULK_PURGE: "/api/passwords/bulk-purge",
  PASSWORDS_BULK_IMPORT: "/api/passwords/bulk-import",
  PASSWORDS_EMPTY_TRASH: "/api/passwords/empty-trash",
  PASSWORDS_GENERATE: "/api/passwords/generate",
  FOLDERS: "/api/folders",
  TAGS: "/api/tags",
  MAINTENANCE_PURGE_HISTORY: "/api/maintenance/purge-history",
  TEAMS: "/api/teams",
  TEAMS_INVITATIONS_ACCEPT: "/api/teams/invitations/accept",
  TEAMS_PENDING_KEY_DISTRIBUTIONS: "/api/teams/pending-key-distributions",
  AUDIT_LOGS: "/api/audit-logs",
  SHARE_LINKS: "/api/share-links",
  SHARE_LINKS_MINE: "/api/share-links/mine",
  SENDS: "/api/sends",
  SENDS_FILE: "/api/sends/file",
  AUDIT_LOGS_IMPORT: "/api/audit-logs/import",
  AUDIT_LOGS_EXPORT: "/api/audit-logs/export",
  VAULT: "/api/vault",
  VAULT_STATUS: "/api/vault/status",
  VAULT_SETUP: "/api/vault/setup",
  VAULT_UNLOCK_DATA: "/api/vault/unlock/data",
  VAULT_UNLOCK: "/api/vault/unlock",
  VAULT_UNLOCK_VERIFY: "/api/vault/unlock/verify",
  VAULT_CHANGE_PASSPHRASE: "/api/vault/change-passphrase",
  VAULT_ROTATE_KEY: "/api/vault/rotate-key",
  VAULT_ROTATE_KEY_DATA: "/api/vault/rotate-key/data",
  VAULT_RECOVERY_KEY_GENERATE: "/api/vault/recovery-key/generate",
  VAULT_RECOVERY_KEY_RECOVER: "/api/vault/recovery-key/recover",
  VAULT_RESET: "/api/vault/reset",
  VAULT_ADMIN_RESET: "/api/vault/admin-reset",
  VAULT_SSH_SIGN_AUTHORIZE: "/api/vault/ssh/sign-authorize",
  EMERGENCY_ACCESS: "/api/emergency-access",
  EMERGENCY_ACCESS_ACCEPT: "/api/emergency-access/accept",
  EMERGENCY_ACCESS_REJECT: "/api/emergency-access/reject",
  EMERGENCY_PENDING_CONFIRMATIONS: "/api/emergency-access/pending-confirmations",
  WATCHTOWER: "/api/watchtower",
  WATCHTOWER_START: "/api/watchtower/start",
  WATCHTOWER_HIBP: "/api/watchtower/hibp",
  WATCHTOWER_ALERT: "/api/watchtower/alert",
  CSP_REPORT: "/api/csp-report",
  SESSIONS: "/api/sessions",
  // Subtree root for all per-user routes. The proxy classifies the whole
  // `/api/user` subtree as session-required via this prefix, so a new
  // `/api/user/*` route is auth-gated at the proxy without needing a manual
  // entry in SESSION_REQUIRED_PREFIXES (a check-route-classification guard
  // enforces this). Individual leaf constants below are kept for callers that
  // build concrete URLs.
  USER: "/api/user",
  USER_LOCALE: "/api/user/locale",
  USER_FAVICON: "/api/user/favicon",
  USER_FAVICON_PREF: "/api/user/favicon-pref",
  NOTIFICATIONS: "/api/notifications",
  NOTIFICATIONS_COUNT: "/api/notifications/count",
  SCIM_V2: "/api/scim/v2",
  TENANT: "/api/tenant",
  TENANT_MEMBERS: "/api/tenant/members",
  API_KEYS: "/api/api-keys",
  TENANT_SCIM_TOKENS: "/api/tenant/scim-tokens",
  TENANT_OPERATOR_TOKENS: "/api/tenant/operator-tokens",
  DIRECTORY_SYNC: "/api/directory-sync",
  TENANT_POLICY: "/api/tenant/policy",
  TENANT_ROLE: "/api/tenant/role",
  TENANT_AUDIT_LOGS: "/api/tenant/audit-logs",
  TENANT_BREAKGLASS: "/api/tenant/breakglass",
  TENANT_WEBHOOKS: "/api/tenant/webhooks",
  TENANT_TEAMS: "/api/tenant/teams",
  TENANT_TEAMS_OWNERLESS: "/api/tenant/teams/ownerless",
  TENANT_AUDIT_DELIVERY_TARGETS: "/api/tenant/audit-delivery-targets",
  TRAVEL_MODE: "/api/travel-mode",
  WEBAUTHN: "/api/webauthn",
  WEBAUTHN_REGISTER_OPTIONS: "/api/webauthn/register/options",
  WEBAUTHN_REGISTER_VERIFY: "/api/webauthn/register/verify",
  WEBAUTHN_AUTHENTICATE_OPTIONS: "/api/webauthn/authenticate/options",
  WEBAUTHN_AUTHENTICATE_VERIFY: "/api/webauthn/authenticate/verify",
  WEBAUTHN_CREDENTIALS: "/api/webauthn/credentials",
  AUTH_PASSKEY_OPTIONS: "/api/auth/passkey/options",
  AUTH_PASSKEY_OPTIONS_EMAIL: "/api/auth/passkey/options/email",
  AUTH_PASSKEY_REAUTH_OPTIONS: "/api/auth/passkey/reauth/options",
  AUTH_PASSKEY_REAUTH_VERIFY: "/api/auth/passkey/reauth/verify",
  AUTH_PASSKEY_VERIFY: "/api/auth/passkey/verify",
  HEALTH_LIVE: "/api/health/live",
  HEALTH_READY: "/api/health/ready",
  TENANT_SERVICE_ACCOUNTS: "/api/tenant/service-accounts",
  TENANT_MCP_CLIENTS: "/api/tenant/mcp-clients",
  TENANT_ACCESS_REQUESTS: "/api/tenant/access-requests",
  VAULT_DELEGATION: "/api/vault/delegation",
  USER_MCP_TOKENS: "/api/user/mcp-tokens",
  USER_AUTH_PROVIDER: "/api/user/auth-provider",
  USER_PASSKEY_STATUS: "/api/user/passkey-status",
  MCP_AUTHORIZE: "/api/mcp/authorize",
  MCP_AUTHORIZE_CONSENT: "/api/mcp/authorize/consent",
  MOBILE_AUTHORIZE: "/api/mobile/authorize",
  MOBILE_FAVICON: "/api/mobile/favicon",
  MOBILE_FAVICON_PREF: "/api/mobile/favicon-pref",
} as const;

export const apiPath = {
  emergencyConfirm: (grantId: string) => `/api/emergency-access/${grantId}/confirm`,
  emergencyGrantById: (grantId: string) => `${API_PATH.EMERGENCY_ACCESS}/${grantId}`,
  emergencyGrantAction: (grantId: string, action: string) =>
    `${API_PATH.EMERGENCY_ACCESS}/${grantId}/${action}`,
  emergencyGrantVault: (grantId: string) =>
    `${API_PATH.EMERGENCY_ACCESS}/${grantId}/vault`,
  emergencyGrantVaultEntries: (grantId: string) =>
    `${API_PATH.EMERGENCY_ACCESS}/${grantId}/vault/entries`,
  teamById: (teamId: string) => `${API_PATH.TEAMS}/${teamId}`,
  teamMembers: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/members`,
  teamMembersSearch: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/members/search`,
  teamMemberById: (teamId: string, memberId: string) =>
    `${API_PATH.TEAMS}/${teamId}/members/${memberId}`,
  teamInvitations: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/invitations`,
  teamInvitationById: (teamId: string, invitationId: string) =>
    `${API_PATH.TEAMS}/${teamId}/invitations/${invitationId}`,
  teamPasswords: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/passwords`,
  teamPasswordById: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}`,
  teamPasswordFavorite: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/favorite`,
  teamPasswordRestore: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/restore`,
  teamPasswordAttachments: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/attachments`,
  teamPasswordAttachmentById: (teamId: string, entryId: string, attachmentId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/attachments/${attachmentId}`,
  teamPasswordAttachmentMigrate: (teamId: string, entryId: string, attachmentId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/attachments/${attachmentId}/migrate`,
  teamPasswordRekey: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/rekey`,
  teamServiceAccounts: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/service-accounts`,
  teamServiceAccountsManage: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/service-accounts/manage`,
  teamServiceAccountById: (teamId: string, saId: string) =>
    `${API_PATH.TEAMS}/${teamId}/service-accounts/${saId}`,
  teamServiceAccountPublicKey: (teamId: string, saId: string) =>
    `${API_PATH.TEAMS}/${teamId}/service-accounts/${saId}/public-key`,
  teamServiceAccountTokens: (teamId: string, saId: string) =>
    `${API_PATH.TEAMS}/${teamId}/service-accounts/${saId}/tokens`,
  teamServiceAccountTokenById: (teamId: string, saId: string, tokenId: string) =>
    `${API_PATH.TEAMS}/${teamId}/service-accounts/${saId}/tokens/${tokenId}`,
  teamSaGrants: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/sa-grants`,
  teamPasswordSaGrants: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/sa-grants`,
  teamPasswordSaGrantById: (teamId: string, entryId: string, grantId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/sa-grants/${grantId}`,
  teamMemberKey: (teamId: string, keyVersion?: number) =>
    keyVersion !== undefined
      ? `${API_PATH.TEAMS}/${teamId}/member-key?keyVersion=${keyVersion}`
      : `${API_PATH.TEAMS}/${teamId}/member-key`,
  teamMemberConfirmKey: (teamId: string, memberId: string) =>
    `${API_PATH.TEAMS}/${teamId}/members/${memberId}/confirm-key`,
  teamMemberApprove: (teamId: string, memberId: string) =>
    `${API_PATH.TEAMS}/${teamId}/members/${memberId}/approve`,
  teamMemberReject: (teamId: string, memberId: string) =>
    `${API_PATH.TEAMS}/${teamId}/members/${memberId}/reject`,
  teamMembersBulkApprove: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/members/bulk-approve`,
  teamMembersBulkReject: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/members/bulk-reject`,
  teamTags: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/tags`,
  teamAuditLogs: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/audit-logs`,
  teamPolicy: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/policy`,
  passwordById: (entryId: string) => `${API_PATH.PASSWORDS}/${entryId}`,
  passwordsBulkTrash: () => API_PATH.PASSWORDS_BULK_TRASH,
  passwordsBulkArchive: () => API_PATH.PASSWORDS_BULK_ARCHIVE,
  passwordsBulkRestore: () => API_PATH.PASSWORDS_BULK_RESTORE,
  passwordsBulkPurge: () => API_PATH.PASSWORDS_BULK_PURGE,
  passwordsBulkImport: () => API_PATH.PASSWORDS_BULK_IMPORT,
  teamPasswordsBulkImport: (teamId: string) => `/api/teams/${teamId}/passwords/bulk-import`,
  passwordsEmptyTrash: () => API_PATH.PASSWORDS_EMPTY_TRASH,
  passwordRestore: (entryId: string) =>
    `${API_PATH.PASSWORDS}/${entryId}/restore`,
  passwordAttachments: (entryId: string) =>
    `${API_PATH.PASSWORDS}/${entryId}/attachments`,
  passwordAttachmentById: (entryId: string, attachmentId: string) =>
    `${API_PATH.PASSWORDS}/${entryId}/attachments/${attachmentId}`,
  passwordAttachmentMigrate: (entryId: string, attachmentId: string) =>
    `${API_PATH.PASSWORDS}/${entryId}/attachments/${attachmentId}/migrate`,
  sendById: (sendId: string) => `${API_PATH.SENDS}/${sendId}`,
  shareLinkById: (shareId: string) => `${API_PATH.SHARE_LINKS}/${shareId}`,
  shareLinkAccessLogs: (shareId: string) =>
    `${API_PATH.SHARE_LINKS}/${shareId}/access-logs`,
  folderById: (folderId: string) => `${API_PATH.FOLDERS}/${folderId}`,
  teamFolders: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/folders`,
  teamFolderById: (teamId: string, folderId: string) =>
    `${API_PATH.TEAMS}/${teamId}/folders/${folderId}`,
  passwordHistory: (entryId: string) =>
    `${API_PATH.PASSWORDS}/${entryId}/history`,
  passwordHistoryRestore: (entryId: string, historyId: string) =>
    `${API_PATH.PASSWORDS}/${entryId}/history/${historyId}/restore`,
  teamPasswordHistory: (teamId: string, entryId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/history`,
  teamPasswordHistoryById: (teamId: string, entryId: string, historyId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/history/${historyId}`,
  teamPasswordHistoryRestore: (teamId: string, entryId: string, historyId: string) =>
    `${API_PATH.TEAMS}/${teamId}/passwords/${entryId}/history/${historyId}/restore`,
  sessionById: (sessionId: string) => `${API_PATH.SESSIONS}/${sessionId}`,
  notificationById: (id: string) => `${API_PATH.NOTIFICATIONS}/${id}`,
  teamPasswordsBulkTrash: (teamId: string) => `/api/teams/${teamId}/passwords/bulk-trash`,
  teamPasswordsBulkArchive: (teamId: string) => `/api/teams/${teamId}/passwords/bulk-archive`,
  teamPasswordsBulkRestore: (teamId: string) => `/api/teams/${teamId}/passwords/bulk-restore`,
  teamPasswordsBulkPurge: (teamId: string) => `/api/teams/${teamId}/passwords/bulk-purge`,
  teamPasswordsEmptyTrash: (teamId: string) => `/api/teams/${teamId}/passwords/empty-trash`,
  tenantScimTokens: () => API_PATH.TENANT_SCIM_TOKENS,
  tenantScimTokenById: (tokenId: string) =>
    `${API_PATH.TENANT_SCIM_TOKENS}/${tokenId}`,
  tenantOperatorTokens: () => API_PATH.TENANT_OPERATOR_TOKENS,
  tenantOperatorTokenById: (id: string) =>
    `${API_PATH.TENANT_OPERATOR_TOKENS}/${id}`,
  tenantMemberById: (userId: string) =>
    `${API_PATH.TENANT_MEMBERS}/${userId}`,
  tenantMemberResetVault: (userId: string) =>
    `${API_PATH.TENANT_MEMBERS}/${userId}/reset-vault`,
  tenantMemberResetVaultRevoke: (userId: string, resetId: string) =>
    `${API_PATH.TENANT_MEMBERS}/${userId}/reset-vault/${resetId}/revoke`,
  tenantMemberClearLockout: (userId: string) =>
    `${API_PATH.TENANT_MEMBERS}/${userId}/clear-lockout`,
  tenantMemberPasskeys: (userId: string) =>
    `${API_PATH.TENANT_MEMBERS}/${userId}/passkeys`,
  tenantMemberPasskeyById: (userId: string, credentialId: string) =>
    `${API_PATH.TENANT_MEMBERS}/${userId}/passkeys/${credentialId}`,
  teamRotateKey: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/rotate-key`,
  teamRotateKeyData: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/rotate-key/data`,
  teamRekey: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/rekey`,
  teamWebhooks: (teamId: string) => `${API_PATH.TEAMS}/${teamId}/webhooks`,
  teamWebhookById: (teamId: string, webhookId: string) =>
    `${API_PATH.TEAMS}/${teamId}/webhooks/${webhookId}`,
  directorySyncById: (configId: string) =>
    `${API_PATH.DIRECTORY_SYNC}/${configId}`,
  directorySyncRun: (configId: string) =>
    `${API_PATH.DIRECTORY_SYNC}/${configId}/run`,
  directorySyncLogs: (configId: string) =>
    `${API_PATH.DIRECTORY_SYNC}/${configId}/logs`,
  webauthnCredentialById: (credentialId: string) =>
    `${API_PATH.WEBAUTHN_CREDENTIALS}/${credentialId}`,
  webauthnCredentialPrf: (credentialRowId: string) =>
    `${API_PATH.WEBAUTHN_CREDENTIALS}/${credentialRowId}/prf`,
  webauthnCredentialPrfOptions: (credentialRowId: string) =>
    `${API_PATH.WEBAUTHN_CREDENTIALS}/${credentialRowId}/prf/options`,
  tenantAuditLogs: () => API_PATH.TENANT_AUDIT_LOGS,
  tenantAuditLogsDownload: () => `${API_PATH.TENANT_AUDIT_LOGS}/download`,
  tenantBreakglass: () => API_PATH.TENANT_BREAKGLASS,
  tenantBreakglassById: (grantId: string) =>
    `${API_PATH.TENANT_BREAKGLASS}/${grantId}`,
  tenantBreakglassLogs: (grantId: string) =>
    `${API_PATH.TENANT_BREAKGLASS}/${grantId}/logs`,
  tenantWebhooks: () => API_PATH.TENANT_WEBHOOKS,
  tenantTeamOwner: (teamId: string) => `/api/tenant/teams/${teamId}/owner`,
  tenantWebhookById: (webhookId: string) =>
    `${API_PATH.TENANT_WEBHOOKS}/${webhookId}`,
  tenantAuditDeliveryTargets: () => API_PATH.TENANT_AUDIT_DELIVERY_TARGETS,
  tenantAuditDeliveryTargetById: (targetId: string) =>
    `${API_PATH.TENANT_AUDIT_DELIVERY_TARGETS}/${targetId}`,
  tenantServiceAccounts: () => API_PATH.TENANT_SERVICE_ACCOUNTS,
  tenantServiceAccountById: (saId: string) =>
    `${API_PATH.TENANT_SERVICE_ACCOUNTS}/${saId}`,
  tenantServiceAccountPublicKey: (saId: string) =>
    `${API_PATH.TENANT_SERVICE_ACCOUNTS}/${saId}/public-key`,
  tenantServiceAccountTokens: (saId: string) =>
    `${API_PATH.TENANT_SERVICE_ACCOUNTS}/${saId}/tokens`,
  tenantServiceAccountTokenById: (saId: string, tokenId: string) =>
    `${API_PATH.TENANT_SERVICE_ACCOUNTS}/${saId}/tokens/${tokenId}`,
  tenantMcpClients: () => API_PATH.TENANT_MCP_CLIENTS,
  tenantMcpClientById: (clientId: string) =>
    `${API_PATH.TENANT_MCP_CLIENTS}/${clientId}`,
  tenantAccessRequests: () => API_PATH.TENANT_ACCESS_REQUESTS,
  tenantAccessRequestApprove: (requestId: string) =>
    `${API_PATH.TENANT_ACCESS_REQUESTS}/${requestId}/approve`,
  tenantAccessRequestDeny: (requestId: string) =>
    `${API_PATH.TENANT_ACCESS_REQUESTS}/${requestId}/deny`,
  vaultDelegation: () => API_PATH.VAULT_DELEGATION,
  vaultDelegationById: (sessionId: string) => `${API_PATH.VAULT_DELEGATION}/${sessionId}`,
  userMcpTokens: () => API_PATH.USER_MCP_TOKENS,
  userMcpTokenById: (tokenId: string) => `${API_PATH.USER_MCP_TOKENS}/${tokenId}`,
} as const;
