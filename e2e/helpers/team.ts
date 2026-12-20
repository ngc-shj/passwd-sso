/**
 * Database helper for seeding Team and TeamMember rows in E2E tests.
 */
import { E2E_TENANT, getPool } from "./db";

/**
 * Deterministic id of the team pre-seeded in global-setup. Tests use this
 * directly instead of scraping it from the UI, so a teams-list rendering
 * regression fails the test loudly rather than silently skipping.
 */
export const E2E_TEAM_ID = "00000000-0000-4000-e2e0-000000e2e000";

export interface SeedTeamOptions {
  id: string;
  tenantId?: string;
  name: string;
  slug: string;
  /** The user who creates the team (will also be added as OWNER via seedTeamMember) */
  createdById: string;
}

export async function seedTeam(options: SeedTeamOptions): Promise<void> {
  const p = getPool();
  const tenantId = options.tenantId ?? E2E_TENANT.id;
  const now = new Date().toISOString();

  await p.query(
    `INSERT INTO teams (id, tenant_id, name, slug, team_key_version, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id,
       name = EXCLUDED.name,
       slug = EXCLUDED.slug,
       team_key_version = EXCLUDED.team_key_version,
       updated_at = EXCLUDED.updated_at`,
    [options.id, tenantId, options.name, options.slug, 1, now, now]
  );
}

export interface SeedTeamMemberOptions {
  teamId: string;
  userId: string;
  tenantId?: string;
  role: "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";
}

export async function seedTeamMember(
  options: SeedTeamMemberOptions
): Promise<void> {
  const p = getPool();
  const tenantId = options.tenantId ?? E2E_TENANT.id;
  const now = new Date().toISOString();

  await p.query(
    `INSERT INTO team_members (id, team_id, user_id, tenant_id, role, key_distributed, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (team_id, user_id) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id,
       role = EXCLUDED.role,
       key_distributed = EXCLUDED.key_distributed,
       updated_at = EXCLUDED.updated_at`,
    [
      crypto.randomUUID(),
      options.teamId,
      options.userId,
      tenantId,
      options.role,
      false, // key_distributed — full key exchange handled by the app
      now,
      now,
    ]
  );
}

/** The id of the team with this slug in the E2E tenant (a team the spec created through the UI). */
export async function teamIdBySlug(slug: string, tenantId: string = E2E_TENANT.id): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM teams WHERE tenant_id = $1 AND slug = $2`,
    [tenantId, slug]
  );
  if (rows.length !== 1) throw new Error(`teamIdBySlug: expected one team with slug ${slug}, found ${rows.length}`);
  return rows[0].id;
}

/** Whether the member's team key has been distributed (key_distributed). */
export async function isTeamKeyDistributed(teamId: string, userId: string): Promise<boolean> {
  const { rows } = await getPool().query<{ key_distributed: boolean }>(
    `SELECT key_distributed FROM team_members WHERE team_id = $1 AND user_id = $2 AND deactivated_at IS NULL`,
    [teamId, userId]
  );
  return rows[0]?.key_distributed === true;
}

/**
 * Set the tenant policy allowTeamServiceAccountManagement; returns the value it
 * replaced so the caller can restore it.
 */
export async function setTeamServiceAccountManagement(
  enabled: boolean,
  tenantId: string = E2E_TENANT.id
): Promise<boolean> {
  const { rows } = await getPool().query<{ previous: boolean }>(
    `UPDATE tenants t SET allow_team_service_account_management = $2
       FROM (SELECT allow_team_service_account_management AS previous FROM tenants WHERE id = $1) old
      WHERE t.id = $1
     RETURNING old.previous`,
    [tenantId, enabled]
  );
  if (rows.length !== 1) throw new Error(`setTeamServiceAccountManagement: tenant ${tenantId} not found`);
  return rows[0].previous;
}
