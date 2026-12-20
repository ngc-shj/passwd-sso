/**
 * Which surface a service-account component manages: the tenant's accounts
 * (tenant admin) or one team's bound accounts (team admin,
 * team-admin-service-accounts plan C6). The scope picks the API paths, the
 * issuable token scopes and which actions are offered.
 */
export type ServiceAccountUiScope = { kind: "tenant" } | { kind: "team"; teamId: string };

export const TENANT_SA_UI_SCOPE: ServiceAccountUiScope = { kind: "tenant" };
