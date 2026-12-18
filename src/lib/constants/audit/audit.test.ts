import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTION,
  AUDIT_ACTION_EMERGENCY_PREFIX,
  AUDIT_ACTION_GROUP,
  AUDIT_ACTION_GROUPS_TEAM,
  AUDIT_ACTION_GROUPS_PERSONAL,
  AUDIT_ACTION_GROUPS_TENANT,
  AUDIT_ACTION_VALUES,
  TENANT_WEBHOOK_EVENT_GROUPS,
  TEAM_WEBHOOK_EVENT_GROUPS,
  TENANT_WEBHOOK_SUBSCRIBABLE_ACTIONS,
  TEAM_WEBHOOK_SUBSCRIBABLE_ACTIONS,
  mergeActionGroups,
} from "@/lib/constants";

describe("mergeActionGroups", () => {
  it("merges duplicate key group:admin with Set-based union", () => {
    const result = mergeActionGroups(AUDIT_ACTION_GROUPS_TENANT, AUDIT_ACTION_GROUPS_TEAM);
    const adminActions = result[AUDIT_ACTION_GROUP.ADMIN];

    // Must contain actions from TENANT side
    expect(adminActions).toContain(AUDIT_ACTION.TENANT_ROLE_UPDATE);
    expect(adminActions).toContain(AUDIT_ACTION.ACCESS_DENIED);
    expect(adminActions).toContain(AUDIT_ACTION.HISTORY_PURGE);
    expect(adminActions).toContain(AUDIT_ACTION.AUDIT_LOG_PURGE);

    // Must contain actions from TEAM side
    expect(adminActions).toContain(AUDIT_ACTION.MASTER_KEY_ROTATION);
    expect(adminActions).toContain(AUDIT_ACTION.VAULT_KEY_ROTATION);
    expect(adminActions).toContain(AUDIT_ACTION.TEAM_KEY_ROTATION);

    // No duplicates (Set-based union)
    expect(new Set(adminActions).size).toBe(adminActions.length);
  });

  it("merges duplicate key group:scim preserving all actions", () => {
    const result = mergeActionGroups(AUDIT_ACTION_GROUPS_TENANT, AUDIT_ACTION_GROUPS_TEAM);
    const scimActions = result[AUDIT_ACTION_GROUP.SCIM];

    // The tenant side also carries SCIM_USER_REACTIVATION_REFUSED, a tenant-only
    // refusal; the union keeps every action exactly once.
    const tenantScim = AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.SCIM];
    const teamScim = AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.SCIM];
    const expectedUnion = [...new Set([...tenantScim, ...teamScim])];

    expect(scimActions).toEqual(expectedUnion);
    expect(new Set(scimActions).size).toBe(scimActions.length);
  });

  it("preserves unique keys from both sources", () => {
    const result = mergeActionGroups(AUDIT_ACTION_GROUPS_TENANT, AUDIT_ACTION_GROUPS_TEAM);

    // Keys only in TENANT
    expect(result[AUDIT_ACTION_GROUP.DIRECTORY_SYNC]).toBeDefined();
    expect(result[AUDIT_ACTION_GROUP.BREAKGLASS]).toBeDefined();
    expect(result[AUDIT_ACTION_GROUP.SERVICE_ACCOUNT]).toBeDefined();

    // Keys only in TEAM
    expect(result[AUDIT_ACTION_GROUP.WEBHOOK]).toBeDefined();
    expect(result[AUDIT_ACTION_GROUP.TEAM]).toBeDefined();
    expect(result[AUDIT_ACTION_GROUP.ENTRY]).toBeDefined();
  });

  it("handles empty input", () => {
    const result = mergeActionGroups();
    expect(result).toEqual({});
  });
});

describe("audit constants", () => {
  it("has AUDIT_ACTION_VALUES aligned with AUDIT_ACTION", () => {
    const valuesFromObject = Object.values(AUDIT_ACTION);
    const valuesFromArray = [...AUDIT_ACTION_VALUES];

    expect(new Set(valuesFromArray).size).toBe(valuesFromArray.length);
    expect(new Set(valuesFromArray)).toEqual(new Set(valuesFromObject));
  });

  it("has only valid actions in personal, team, and tenant action groups", () => {
    const valid = new Set(Object.values(AUDIT_ACTION));
    const grouped = [
      ...Object.values(AUDIT_ACTION_GROUPS_PERSONAL).flat(),
      ...Object.values(AUDIT_ACTION_GROUPS_TEAM).flat(),
      ...Object.values(AUDIT_ACTION_GROUPS_TENANT).flat(),
    ];

    for (const action of grouped) {
      expect(valid.has(action)).toBe(true);
    }
  });

  it("defines transfer and entry groups with expected actions", () => {
    expect(AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.ENTRY]).toEqual([
      AUDIT_ACTION.ENTRY_CREATE,
      AUDIT_ACTION.ENTRY_UPDATE,
      AUDIT_ACTION.ENTRY_TRASH,
      AUDIT_ACTION.ENTRY_PERMANENT_DELETE,
      AUDIT_ACTION.ENTRY_RESTORE,
    ]);
    expect(AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.BULK]).toEqual([
      AUDIT_ACTION.ENTRY_BULK_TRASH,
      AUDIT_ACTION.ENTRY_EMPTY_TRASH,
      AUDIT_ACTION.ENTRY_BULK_ARCHIVE,
      AUDIT_ACTION.ENTRY_BULK_UNARCHIVE,
      AUDIT_ACTION.ENTRY_BULK_RESTORE,
      AUDIT_ACTION.ENTRY_BULK_PURGE,
    ]);
    expect(AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.TRANSFER]).toEqual([
      AUDIT_ACTION.ENTRY_BULK_IMPORT,
      AUDIT_ACTION.ENTRY_IMPORT,
      AUDIT_ACTION.ENTRY_EXPORT,
    ]);
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.TRANSFER]).toEqual([
      AUDIT_ACTION.ENTRY_BULK_IMPORT,
      AUDIT_ACTION.ENTRY_EXPORT,
    ]);
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.BULK]).toEqual([
      AUDIT_ACTION.ENTRY_BULK_TRASH,
      AUDIT_ACTION.ENTRY_EMPTY_TRASH,
      AUDIT_ACTION.ENTRY_BULK_ARCHIVE,
      AUDIT_ACTION.ENTRY_BULK_UNARCHIVE,
      AUDIT_ACTION.ENTRY_BULK_RESTORE,
      AUDIT_ACTION.ENTRY_BULK_PURGE,
    ]);
  });

  it("does not overlap ENTRY and TRANSFER groups", () => {
    const personalEntry = new Set(
      AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.ENTRY]
    );
    const personalBulk = new Set(
      AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.BULK]
    );
    const personalTransfer = new Set(
      AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.TRANSFER]
    );

    expect([...personalEntry].filter((action) => personalBulk.has(action))).toEqual([]);
    expect(
      [...personalEntry].filter((action) => personalTransfer.has(action))
    ).toEqual([]);
  });

  it("uses EMERGENCY_ prefix consistently for emergency actions", () => {
    const emergencyActions = Object.values(AUDIT_ACTION).filter((action) =>
      action.startsWith(AUDIT_ACTION_EMERGENCY_PREFIX)
    );

    expect(emergencyActions.length).toBeGreaterThan(0);
    for (const action of emergencyActions) {
      expect(action.startsWith("EMERGENCY_")).toBe(true);
    }
  });

  it("defines BREAKGLASS group with expected actions", () => {
    expect(AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.BREAKGLASS]).toEqual([
      AUDIT_ACTION.PERSONAL_LOG_ACCESS_REQUEST,
      AUDIT_ACTION.PERSONAL_LOG_ACCESS_VIEW,
      AUDIT_ACTION.PERSONAL_LOG_ACCESS_REVOKE,
      AUDIT_ACTION.PERSONAL_LOG_ACCESS_EXPIRE,
    ]);
  });

  it("has TENANT_WEBHOOK_EVENT_GROUPS with expected group keys", () => {
    const keys = Object.keys(TENANT_WEBHOOK_EVENT_GROUPS);
    expect(keys).toEqual([
      AUDIT_ACTION_GROUP.ADMIN,
      AUDIT_ACTION_GROUP.SCIM,
      AUDIT_ACTION_GROUP.DIRECTORY_SYNC,
      AUDIT_ACTION_GROUP.BREAKGLASS,
      AUDIT_ACTION_GROUP.SERVICE_ACCOUNT,
      AUDIT_ACTION_GROUP.MCP_CLIENT,
      AUDIT_ACTION_GROUP.DELEGATION,
      AUDIT_ACTION_GROUP.SHARE,
    ]);
  });

  it("excludes TENANT_WEBHOOK group and privacy-sensitive actions from tenant webhook event groups", () => {
    const keys = new Set(Object.keys(TENANT_WEBHOOK_EVENT_GROUPS));
    expect(keys.has(AUDIT_ACTION_GROUP.TENANT_WEBHOOK)).toBe(false);

    // Privacy-sensitive actions must not be subscribable
    const allSubscribable = new Set<string>(TENANT_WEBHOOK_SUBSCRIBABLE_ACTIONS);
    expect(allSubscribable.has(AUDIT_ACTION.TENANT_WEBHOOK_CREATE)).toBe(false);
    expect(allSubscribable.has(AUDIT_ACTION.PERSONAL_LOG_ACCESS_VIEW)).toBe(false);
    expect(allSubscribable.has(AUDIT_ACTION.PERSONAL_LOG_ACCESS_EXPIRE)).toBe(false);
  });

  it("has TEAM_WEBHOOK_EVENT_GROUPS with expected groups", () => {
    const keys = new Set(Object.keys(TEAM_WEBHOOK_EVENT_GROUPS));

    // Self-referential and tenant-scoped groups excluded
    expect(keys.has(AUDIT_ACTION_GROUP.WEBHOOK)).toBe(false);
    expect(keys.has(AUDIT_ACTION_GROUP.SCIM)).toBe(false);

    // Admin group present with team-scoped subset
    expect(keys.has(AUDIT_ACTION_GROUP.ADMIN)).toBe(true);
    const adminActions = new Set(TEAM_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.ADMIN]);
    expect(adminActions.has(AUDIT_ACTION.POLICY_UPDATE)).toBe(true);
    expect(adminActions.has(AUDIT_ACTION.TEAM_KEY_ROTATION)).toBe(true);
    // Tenant-scoped admin actions excluded
    expect(adminActions.has(AUDIT_ACTION.MASTER_KEY_ROTATION)).toBe(false);
    expect(adminActions.has(AUDIT_ACTION.ADMIN_VAULT_RESET_INITIATE)).toBe(false);
  });

  it("derives SUBSCRIBABLE_ACTIONS from EVENT_GROUPS", () => {
    expect([...TENANT_WEBHOOK_SUBSCRIBABLE_ACTIONS]).toEqual(
      Object.values(TENANT_WEBHOOK_EVENT_GROUPS).flat(),
    );
    expect([...TEAM_WEBHOOK_SUBSCRIBABLE_ACTIONS]).toEqual(
      Object.values(TEAM_WEBHOOK_EVENT_GROUPS).flat(),
    );
  });

  it("delivers SCIM's per-team effects to team webhooks (not the excluded SCIM group)", () => {
    const scimTeamActions = [
      AUDIT_ACTION.SCIM_GROUP_MAPPING_CREATE,
      AUDIT_ACTION.TEAM_MEMBER_SCIM_PENDING,
      AUDIT_ACTION.TEAM_MEMBER_SCIM_PENDING_WITHDRAW,
      AUDIT_ACTION.TEAM_MEMBER_SCIM_REMOVE,
      AUDIT_ACTION.TEAM_MEMBER_SCIM_ROLE_UPDATE,
      AUDIT_ACTION.TEAM_MEMBER_SCIM_APPROVE,
      AUDIT_ACTION.TEAM_MEMBER_SCIM_REJECT,
    ];
    for (const action of scimTeamActions) {
      expect(TEAM_WEBHOOK_SUBSCRIBABLE_ACTIONS).toContain(action);
      expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.TEAM]).toContain(action);
    }
  });

  it("delivers TEAM_MEMBER_INVITE_ACCEPT in the team group and to team webhooks", () => {
    expect(AUDIT_ACTION_VALUES).toContain(AUDIT_ACTION.TEAM_MEMBER_INVITE_ACCEPT);
    expect(TEAM_WEBHOOK_SUBSCRIBABLE_ACTIONS).toContain(AUDIT_ACTION.TEAM_MEMBER_INVITE_ACCEPT);
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.TEAM]).toContain(
      AUDIT_ACTION.TEAM_MEMBER_INVITE_ACCEPT,
    );
  });

  it.each([
    AUDIT_ACTION.TEAM_MEMBER_INVITE_CANCEL,
    AUDIT_ACTION.TEAM_MEMBER_OPERATOR_READMIT,
  ])("delivers %s in the team group and to team webhooks", (action) => {
    expect(AUDIT_ACTION_VALUES).toContain(action);
    expect(TEAM_WEBHOOK_SUBSCRIBABLE_ACTIONS).toContain(action);
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.TEAM]).toContain(action);
  });

  it.each([
    AUDIT_ACTION.SA_ENTRY_GRANT_CREATE,
    AUDIT_ACTION.SA_ENTRY_GRANT_REFRESH,
    AUDIT_ACTION.SA_ENTRY_GRANT_REVOKE,
    AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS,
    AUDIT_ACTION.SA_ENTRY_GRANT_ACCESS_REFUSED,
  ])("delivers %s through group:machineAccess only, not to group:team subscribers", (action) => {
    expect(TEAM_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.MACHINE_ACCESS]).toContain(action);
    expect(TEAM_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.TEAM]).not.toContain(action);
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.MACHINE_ACCESS]).toContain(action);
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.TEAM]).not.toContain(action);
  });

  it("delivers the team re-key actions in the team admin group and to team webhooks", () => {
    const rekeyActions = [
      AUDIT_ACTION.TEAM_KEY_ROTATION_CARRY,
      AUDIT_ACTION.TEAM_ENTRY_REKEY,
      AUDIT_ACTION.TEAM_ATTACHMENT_MIGRATE,
    ];
    for (const action of rekeyActions) {
      expect(AUDIT_ACTION_VALUES).toContain(action);
      expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.ADMIN]).toContain(action);
      expect(TEAM_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.ADMIN]).toContain(action);
    }
  });

  it("every action belongs to at least one scope group (PERSONAL, TEAM, or TENANT)", () => {
    const allGrouped = new Set([
      ...Object.values(AUDIT_ACTION_GROUPS_PERSONAL).flat(),
      ...Object.values(AUDIT_ACTION_GROUPS_TEAM).flat(),
      ...Object.values(AUDIT_ACTION_GROUPS_TENANT).flat(),
    ]);
    const ungrouped = AUDIT_ACTION_VALUES.filter((a) => !allGrouped.has(a));
    expect(ungrouped).toEqual([]);
  });

  it("MAINTENANCE group exists only in TENANT scope", () => {
    expect(AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.MAINTENANCE]).toBeDefined();
    expect(AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.MAINTENANCE]).toBeUndefined();
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.MAINTENANCE]).toBeUndefined();
  });

  it("SSH group exists only in PERSONAL scope (not TEAM, not TENANT)", () => {
    expect(AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.SSH]).toBeDefined();
    expect(AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.SSH]).toBeUndefined();
    expect(AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.SSH]).toBeUndefined();
  });

  it("SSH group contains SSH_KEY_SIGN and SSH_KEY_SIGN_DENIED", () => {
    const sshGroup = AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.SSH];
    expect(sshGroup).toContain(AUDIT_ACTION.SSH_KEY_SIGN);
    expect(sshGroup).toContain(AUDIT_ACTION.SSH_KEY_SIGN_DENIED);
  });

  it("SSH group is excluded from tenant webhook event groups", () => {
    expect(TENANT_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.SSH]).toBeUndefined();
    expect(TEAM_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.SSH]).toBeUndefined();
  });

  it("MAINTENANCE group is excluded from webhook event groups", () => {
    expect(TENANT_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.MAINTENANCE]).toBeUndefined();
    expect(TEAM_WEBHOOK_EVENT_GROUPS[AUDIT_ACTION_GROUP.MAINTENANCE]).toBeUndefined();
  });
});

// T4 fix: positive exhaustive checks for ADMIN_VAULT_RESET_* group membership.
// One `it` per group array — catches drop-thru when future enum additions
// silently bypass a group on the assumption "the next one was added too".
describe("ADMIN_VAULT_RESET_* group membership (T4)", () => {
  const ALL_FOUR = [
    AUDIT_ACTION.ADMIN_VAULT_RESET_INITIATE,
    AUDIT_ACTION.ADMIN_VAULT_RESET_APPROVE,
    AUDIT_ACTION.ADMIN_VAULT_RESET_EXECUTE,
    AUDIT_ACTION.ADMIN_VAULT_RESET_REVOKE,
  ] as const;

  it("INITIATE/APPROVE/EXECUTE/REVOKE are all in AUDIT_ACTION_VALUES", () => {
    const values = new Set<string>(AUDIT_ACTION_VALUES);
    for (const action of ALL_FOUR) {
      expect(values.has(action)).toBe(true);
    }
  });

  it("INITIATE/APPROVE/EXECUTE/REVOKE are all in AUDIT_ACTION_GROUPS_PERSONAL[AUTH]", () => {
    const personalAuth = new Set(
      AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.AUTH],
    );
    for (const action of ALL_FOUR) {
      expect(personalAuth.has(action)).toBe(true);
    }
  });

  it("INITIATE/APPROVE/EXECUTE/REVOKE are all in AUDIT_ACTION_GROUPS_TENANT[ADMIN]", () => {
    const tenantAdmin = new Set(
      AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.ADMIN],
    );
    for (const action of ALL_FOUR) {
      expect(tenantAdmin.has(action)).toBe(true);
    }
  });

  // TEAM.ADMIN intentionally excludes REVOKE: that group is the team-admin
  // audit feed, and the team admin only needs the consequential gates
  // (INITIATE/APPROVE/EXECUTE). REVOKE is a tenant-admin-only operational
  // action — surfaced via the TENANT.ADMIN group instead. APPROVE is
  // included because it is the gate that unlocks execution.
  it("INITIATE/APPROVE/EXECUTE are in AUDIT_ACTION_GROUPS_TEAM[ADMIN] but REVOKE is not", () => {
    const teamAdmin = new Set(
      AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.ADMIN],
    );
    expect(teamAdmin.has(AUDIT_ACTION.ADMIN_VAULT_RESET_INITIATE)).toBe(true);
    expect(teamAdmin.has(AUDIT_ACTION.ADMIN_VAULT_RESET_APPROVE)).toBe(true);
    expect(teamAdmin.has(AUDIT_ACTION.ADMIN_VAULT_RESET_EXECUTE)).toBe(true);
    expect(teamAdmin.has(AUDIT_ACTION.ADMIN_VAULT_RESET_REVOKE)).toBe(false);
  });
});

// A04-4 (C2.AC2 / C8.AC3): MASTER_KEY_ROTATION_* group membership.
// Master-key rotation is a tenant-scoped infrastructure action, not a per-user
// auth event and not a team-scoped action — placement matches the existing
// MASTER_KEY_ROTATION (which lives only in AUDIT_ACTION_GROUPS[ADMIN] and
// AUDIT_ACTION_GROUPS_TENANT[ADMIN]). The negative assertions catch a future
// drop-thru where the four phase actions accidentally inherit ADMIN_VAULT_RESET_*
// placement (PERSONAL.AUTH and TEAM.ADMIN).
describe("MASTER_KEY_ROTATION_* group membership (A04-4 C2.AC2)", () => {
  const ALL_FOUR = [
    AUDIT_ACTION.MASTER_KEY_ROTATION_INITIATE,
    AUDIT_ACTION.MASTER_KEY_ROTATION_APPROVE,
    AUDIT_ACTION.MASTER_KEY_ROTATION_EXECUTE,
    AUDIT_ACTION.MASTER_KEY_ROTATION_REVOKE,
  ] as const;

  it("all four are in AUDIT_ACTION_VALUES", () => {
    const values = new Set<string>(AUDIT_ACTION_VALUES);
    for (const action of ALL_FOUR) {
      expect(values.has(action)).toBe(true);
    }
  });

  it("all four are in AUDIT_ACTION_GROUPS_TENANT[ADMIN]", () => {
    const tenantAdmin = new Set(
      AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.ADMIN],
    );
    for (const action of ALL_FOUR) {
      expect(tenantAdmin.has(action)).toBe(true);
    }
  });

  it("none of the four are in AUDIT_ACTION_GROUPS_PERSONAL[AUTH]", () => {
    const personalAuth = new Set(
      AUDIT_ACTION_GROUPS_PERSONAL[AUDIT_ACTION_GROUP.AUTH],
    );
    for (const action of ALL_FOUR) {
      expect(personalAuth.has(action)).toBe(false);
    }
  });

  it("none of the four are in AUDIT_ACTION_GROUPS_TEAM[ADMIN]", () => {
    const teamAdmin = new Set(
      AUDIT_ACTION_GROUPS_TEAM[AUDIT_ACTION_GROUP.ADMIN],
    );
    for (const action of ALL_FOUR) {
      expect(teamAdmin.has(action)).toBe(false);
    }
  });
});

describe("tenant audit action groups for containment rows", () => {
  it("lists SHARE_REVOKE and SEND_REVOKE in the tenant SHARE and SEND groups", () => {
    expect(AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.SHARE]).toContain(AUDIT_ACTION.SHARE_REVOKE);
    expect(AUDIT_ACTION_GROUPS_TENANT[AUDIT_ACTION_GROUP.SEND]).toContain(AUDIT_ACTION.SEND_REVOKE);
  });

  it("keeps the webhook subscribable list free of duplicates", () => {
    expect(new Set(TENANT_WEBHOOK_SUBSCRIBABLE_ACTIONS).size).toBe(
      TENANT_WEBHOOK_SUBSCRIBABLE_ACTIONS.length,
    );
  });

  it("keeps SEND_REVOKE non-subscribable", () => {
    expect(TENANT_WEBHOOK_SUBSCRIBABLE_ACTIONS).not.toContain(AUDIT_ACTION.SEND_REVOKE);
  });
});
