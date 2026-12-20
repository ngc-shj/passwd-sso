import { MS_PER_MINUTE, DAYS_PER_YEAR } from "../time";

export const SA_TOKEN_PREFIX = "sa_";

// NOTE: `delegation:check` is intentionally NOT a SA scope. The delegation lookup is
// MCP-client-centric (joins mcpAccessToken.mcpClient). SA support requires a parallel
// serviceAccountId-keyed delegation record AND a route branch using serviceAccountId
// instead of userId. Adding `DELEGATION_CHECK` here without those changes produces a
// silent 403 because the route's `hasUserId` gate rejects SA tokens.
export const SA_TOKEN_SCOPE = {
  PASSWORDS_READ: "passwords:read",
  PASSWORDS_WRITE: "passwords:write",
  PASSWORDS_LIST: "passwords:list",
  TAGS_READ: "tags:read",
  VAULT_STATUS: "vault:status",
  FOLDERS_READ: "folders:read",
  FOLDERS_WRITE: "folders:write",
  TEAM_PASSWORDS_READ: "team:passwords:read",
  TEAM_PASSWORDS_WRITE: "team:passwords:write",
  ACCESS_REQUEST_CREATE: "access-request:create",
  GRANTS_READ: "grants:read",
} as const;

export type SaTokenScope =
  (typeof SA_TOKEN_SCOPE)[keyof typeof SA_TOKEN_SCOPE];

export const SA_TOKEN_SCOPES = Object.values(SA_TOKEN_SCOPE);

/**
 * Scopes that new tokens and JIT requests may carry. The remaining
 * SA_TOKEN_SCOPES values authorise no route for a service account (the /api/v1
 * routes refuse a null userId), so they stay parseable for stored tokens but
 * are no longer issued.
 */
export const SA_TOKEN_ISSUABLE_SCOPES = [
  SA_TOKEN_SCOPE.VAULT_STATUS,
  SA_TOKEN_SCOPE.ACCESS_REQUEST_CREATE,
  SA_TOKEN_SCOPE.GRANTS_READ,
] as const;

/**
 * Scopes a team-issued token may carry (team-admin-service-accounts plan FR4).
 * `access-request:create` stays tenant-issued: JIT requests land in the tenant
 * admins' queue, and the JIT self-approval guard is keyed on the SA's creator.
 */
export const SA_TEAM_TOKEN_ISSUABLE_SCOPES = [
  SA_TOKEN_SCOPE.VAULT_STATUS,
  SA_TOKEN_SCOPE.GRANTS_READ,
] as const;

/** Scopes that must never be issued on a service account token */
export const SA_TOKEN_FORBIDDEN_SCOPES = [
  "vault:unlock",
  "vault:setup",
  "vault:reset",
] as const;

export const MAX_SERVICE_ACCOUNTS_PER_TENANT = 50;

/** Active service accounts bound to one team (counted alongside the tenant cap). */
export const MAX_SERVICE_ACCOUNTS_PER_TEAM = 10;

export const MAX_SA_TOKENS_PER_ACCOUNT = 5;

/** Maximum SA token expiry: 365 days */
export const MAX_SA_TOKEN_EXPIRY_DAYS = DAYS_PER_YEAR;

/** Default SA token expiry: 90 days */
export const DEFAULT_SA_TOKEN_EXPIRY_DAYS = 90;

/** Throttle interval for lastUsedAt updates (ms) */
export const SA_TOKEN_LAST_USED_THROTTLE_MS = 5 * MS_PER_MINUTE;
