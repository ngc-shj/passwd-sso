/**
 * Database helper for E2E test seeding and cleanup.
 *
 * Safety guards:
 * 1. DATABASE_URL must contain "test", "ci", "e2e", or "localhost"
 * 2. E2E_ALLOW_DB_MUTATION=true must be explicitly set
 * 3. All operations are scoped to emails matching 'e2e-%@test.local'
 *
 * IMPORTANT: Table/column names use the actual PostgreSQL names (snake_case)
 * as defined by @@map / @map in prisma/schema.prisma, NOT Prisma model names.
 */
import pg from "pg";
// Sessions are stored as an HMAC DIGEST of the token, never the raw value, so a
// DB read cannot be replayed as a cookie. Seeding must apply the SAME transform
// the app uses to look rows up — import the production function rather than
// re-implementing it, or the two drift and every seeded session silently fails
// to authenticate.
import { hashSessionToken } from "../../src/lib/auth/session/session-cache";

// ─── Safety Guards ──────────────────────────────────────────────

export function assertTestDatabase(): void {
  const url = process.env.DATABASE_URL ?? "";
  if (!/\b(test|ci|e2e|localhost)\b/i.test(url)) {
    throw new Error(
      `E2E tests require a test/CI database. Current DATABASE_URL does not match safety pattern. Aborting.`
    );
  }
  if (process.env.E2E_ALLOW_DB_MUTATION !== "true") {
    throw new Error(
      "Set E2E_ALLOW_DB_MUTATION=true to confirm E2E DB writes."
    );
  }
}

// ─── Pool Management ────────────────────────────────────────────

let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

// ─── Test Tenant Constant ────────────────────────────────────────

export const E2E_TENANT = {
  id: "00000000-0000-4000-a000-00000000e2e0",
  name: "E2E Test Tenant",
  slug: "e2e-test-tenant",
} as const;

/**
 * A dedicated tenant whose passkey requirement is past its grace period
 * (session-passkey-gate.spec.ts). Kept apart from E2E_TENANT so the
 * requirement never blocks the shared users every other spec signs in as.
 */
export const E2E_PASSKEY_TENANT = {
  id: "00000000-0000-4000-a000-00000000e2e1",
  name: "E2E Passkey Required Tenant",
  slug: "e2e-passkey-required-tenant",
} as const;

/** Every tenant the suite seeds; cleanup() removes each. */
const E2E_TENANT_IDS: readonly string[] = [E2E_TENANT.id, E2E_PASSKEY_TENANT.id];

type E2ETenant = { id: string; name: string; slug: string };

// ─── Test User Constants ────────────────────────────────────────

export const TEST_USERS = {
  /** Vault fully set up — general unlock/CRUD/lock/relock/locale tests */
  vaultReady: {
    id: "00000000-0000-4000-e2e0-000000000001",
    email: "e2e-vault-ready@test.local",
    name: "E2E Vault Ready",
  },
  /** No vault setup — setup wizard tests */
  fresh: {
    id: "00000000-0000-4000-e2e0-000000000002",
    email: "e2e-fresh@test.local",
    name: "E2E Fresh User",
  },
  /** Vault set up — dedicated to lockout test (destructive: triggers account lock) */
  lockout: {
    id: "00000000-0000-4000-e2e0-000000000003",
    email: "e2e-lockout@test.local",
    name: "E2E Lockout User",
  },
  /** Vault set up — dedicated to vault-reset test (destructive: deletes vault) */
  reset: {
    id: "00000000-0000-4000-e2e0-000000000004",
    email: "e2e-reset@test.local",
    name: "E2E Reset User",
  },
  /** Vault set up — dedicated to vault-reset validation test (non-destructive) */
  resetValidation: {
    id: "00000000-0000-4000-e2e0-000000000005",
    email: "e2e-reset-validation@test.local",
    name: "E2E Reset Validation User",
  },
  /** Vault set up — team owner for team tests */
  teamOwner: {
    id: "00000000-0000-4000-e2e0-000000000006",
    email: "e2e-team-owner@test.local",
    name: "E2E Team Owner",
  },
  /** Vault set up — team member for invitation tests */
  teamMember: {
    id: "00000000-0000-4000-e2e0-000000000007",
    email: "e2e-team-member@test.local",
    name: "E2E Team Member",
  },
  /** Vault set up — emergency access grantor */
  eaGrantor: {
    id: "00000000-0000-4000-e2e0-000000000008",
    email: "e2e-ea-grantor@test.local",
    name: "E2E EA Grantor",
  },
  /** Vault set up — emergency access grantee */
  eaGrantee: {
    id: "00000000-0000-4000-e2e0-000000000009",
    email: "e2e-ea-grantee@test.local",
    name: "E2E EA Grantee",
  },
  /** Vault set up — tenant admin with ADMIN role */
  tenantAdmin: {
    id: "00000000-0000-4000-e2e0-00000000000a",
    email: "e2e-tenant-admin@test.local",
    name: "E2E Tenant Admin",
  },
  /** Vault set up — dedicated to passphrase change test (destructive) */
  passphraseChange: {
    id: "00000000-0000-4000-e2e0-00000000000b",
    email: "e2e-passphrase-change@test.local",
    name: "E2E Passphrase Change",
  },
  /** Vault set up — dedicated to key rotation test (destructive) */
  keyRotation: {
    id: "00000000-0000-4000-e2e0-00000000000c",
    email: "e2e-key-rotation@test.local",
    name: "E2E Key Rotation",
  },
  /**
   * Vault set up — dedicated to the step-up credential-binding dialog-
   * selection test (state-incompatible: this spec puts the session's
   * provider/auth_credential_id into webauthn states no other spec expects;
   * sharing vaultReady would leak that state into the ~25 specs using it).
   */
  stepUpCredentialBinding: {
    id: "00000000-0000-4000-e2e0-00000000000d",
    email: "e2e-stepup-credential-binding@test.local",
    name: "E2E Step-Up Credential Binding",
  },
} as const;

export const TEST_PASSPHRASE = "E2ETestPassphrase!2026";

// ─── Seeding ────────────────────────────────────────────────────

export interface SeedUserOptions {
  id: string;
  email: string;
  name: string;
  /** The user's tenant; E2E_TENANT when omitted. */
  tenantId?: string;
  vaultFields?: {
    accountSalt: string;
    encryptedSecretKey: string;
    secretKeyIv: string;
    secretKeyAuthTag: string;
    masterPasswordServerHash: string;
    masterPasswordServerSalt: string;
    passphraseVerifierHmac: string;
    keyVersion: number;
    // Optional ECDH fields for team E2E encryption
    ecdhPublicKey?: string;
    encryptedEcdhPrivateKey?: string;
    ecdhPrivateKeyIv?: string;
    ecdhPrivateKeyAuthTag?: string;
  };
}

export async function seedTenant(tenant: E2ETenant = E2E_TENANT): Promise<void> {
  const p = getPool();
  const now = new Date().toISOString();
  await p.query(
    `INSERT INTO tenants (id, name, slug, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, slug = EXCLUDED.slug, updated_at = EXCLUDED.updated_at`,
    [tenant.id, tenant.name, tenant.slug, now, now]
  );
}

/** Set a tenant's passkey requirement (`enabledAt` null clears it). */
export async function setTenantPasskeyRequirement(
  tenantId: string,
  requirement: { enabledAt: Date | null; graceDays: number | null }
): Promise<void> {
  const p = getPool();
  await p.query(
    `UPDATE tenants
        SET require_passkey = $2,
            require_passkey_enabled_at = $3,
            passkey_grace_period_days = $4
      WHERE id = $1`,
    [
      tenantId,
      requirement.enabledAt !== null,
      requirement.enabledAt?.toISOString() ?? null,
      requirement.graceDays,
    ]
  );
}

export async function seedTenantMember(
  userId: string,
  role: "OWNER" | "ADMIN" | "MEMBER" = "MEMBER"
): Promise<void> {
  const p = getPool();
  const now = new Date().toISOString();
  await p.query(
    `INSERT INTO tenant_members (id, tenant_id, user_id, role, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at`,
    [crypto.randomUUID(), E2E_TENANT.id, userId, role, now, now]
  );
}

export async function seedUser(options: SeedUserOptions): Promise<void> {
  const p = getPool();
  const now = new Date().toISOString();
  const tenantId = options.tenantId ?? E2E_TENANT.id;

  if (options.vaultFields) {
    const v = options.vaultFields;
    const seeded = await p.query(
      `INSERT INTO users (
        id, email, name,
        tenant_id, email_verified, vault_setup_at, created_at, updated_at,
        account_salt, encrypted_secret_key, secret_key_iv, secret_key_auth_tag,
        master_password_server_hash, master_password_server_salt,
        passphrase_verifier_hmac, passphrase_verifier_version,
        key_version,
        ecdh_public_key, encrypted_ecdh_private_key,
        ecdh_private_key_iv, ecdh_private_key_auth_tag
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      ON CONFLICT (id) DO UPDATE SET
        email = EXCLUDED.email,
        name = EXCLUDED.name,
        tenant_id = EXCLUDED.tenant_id,
        email_verified = EXCLUDED.email_verified,
        vault_setup_at = EXCLUDED.vault_setup_at,
        updated_at = EXCLUDED.updated_at,
        account_salt = EXCLUDED.account_salt,
        encrypted_secret_key = EXCLUDED.encrypted_secret_key,
        secret_key_iv = EXCLUDED.secret_key_iv,
        secret_key_auth_tag = EXCLUDED.secret_key_auth_tag,
        master_password_server_hash = EXCLUDED.master_password_server_hash,
        master_password_server_salt = EXCLUDED.master_password_server_salt,
        passphrase_verifier_hmac = EXCLUDED.passphrase_verifier_hmac,
        passphrase_verifier_version = EXCLUDED.passphrase_verifier_version,
        key_version = EXCLUDED.key_version,
        ecdh_public_key = EXCLUDED.ecdh_public_key,
        encrypted_ecdh_private_key = EXCLUDED.encrypted_ecdh_private_key,
        ecdh_private_key_iv = EXCLUDED.ecdh_private_key_iv,
        ecdh_private_key_auth_tag = EXCLUDED.ecdh_private_key_auth_tag
      WHERE users.ecdh_public_key IS NULL`,
      [
        options.id,
        options.email,
        options.name,
        tenantId,
        now, // email_verified
        now, // vault_setup_at
        now, // created_at
        now, // updated_at
        v.accountSalt,
        v.encryptedSecretKey,
        v.secretKeyIv,
        v.secretKeyAuthTag,
        v.masterPasswordServerHash,
        v.masterPasswordServerSalt,
        v.passphraseVerifierHmac,
        1, // verifier version
        v.keyVersion,
        v.ecdhPublicKey ?? null,
        v.encryptedEcdhPrivateKey ?? null,
        v.ecdhPrivateKeyIv ?? null,
        v.ecdhPrivateKeyAuthTag ?? null,
      ]
    );
    // users_ecdh_key_guard refuses an ECDH key replaced by another, so a user
    // that already holds one is not re-seeded: rewriting the private half
    // alone would leave a public key that no longer matches it.
    if (seeded.rowCount === 0) {
      throw new Error(
        `seedUser: user ${options.id} already has an ECDH public key; clean up the previous run before seeding it again`
      );
    }
  } else {
    // Reset all vault fields to NULL so a "fresh" user stays fresh even if a
    // previous test run set up their vault. A user holding an ECDH public key
    // is not reset: users_ecdh_key_guard would refuse the UI's later vault
    // setup over it (P -> P'), so that is refused here instead.
    const seeded = await p.query(
      `INSERT INTO users (id, email, name, tenant_id, email_verified, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email,
         name = EXCLUDED.name,
         tenant_id = EXCLUDED.tenant_id,
         email_verified = EXCLUDED.email_verified,
         updated_at = EXCLUDED.updated_at,
         vault_setup_at = NULL,
         account_salt = NULL,
         encrypted_secret_key = NULL,
         secret_key_iv = NULL,
         secret_key_auth_tag = NULL,
         master_password_server_hash = NULL,
         master_password_server_salt = NULL,
         passphrase_verifier_hmac = NULL,
         key_version = 0
       WHERE users.ecdh_public_key IS NULL`,
      [options.id, options.email, options.name, tenantId, now, now, now]
    );
    if (seeded.rowCount === 0) {
      throw new Error(
        `seedUser: user ${options.id} already has an ECDH public key and cannot be reset to a fresh user; clean up the previous run before seeding it again`
      );
    }
  }

  // Ensure tenant_members row exists (required for RLS tenant resolution)
  await p.query(
    `INSERT INTO tenant_members (id, tenant_id, user_id, role, created_at, updated_at)
     VALUES ($1, $2, $3, 'MEMBER', $4, $5)
     ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [crypto.randomUUID(), tenantId, options.id, now, now]
  );
}

export async function seedSession(
  userId: string,
  sessionToken: string,
  expiresHours = 8,
  tenantId: string = E2E_TENANT.id
): Promise<void> {
  const p = getPool();
  const expires = new Date(Date.now() + expiresHours * 60 * 60 * 1000);
  await p.query(
    `INSERT INTO sessions (id, session_token, user_id, tenant_id, expires)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (session_token) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       tenant_id = EXCLUDED.tenant_id,
       expires = EXCLUDED.expires`,
    [
      crypto.randomUUID(),
      hashSessionToken(sessionToken),
      userId,
      tenantId,
      expires.toISOString(),
    ]
  );
}

/**
 * Reset a session's created_at to now() so it passes step-up
 * (requireRecentCurrentAuthMethod, STEP_UP_WINDOW_MS = 15min). Sessions seeded
 * in global-setup go stale once the suite has run >15min; call this right
 * before a step-up-gated destructive action (permanent purge / vault reset).
 */
export async function refreshSessionRecency(sessionToken: string): Promise<void> {
  const p = getPool();
  await p.query(
    `UPDATE sessions SET created_at = now() WHERE session_token = $1`,
    [hashSessionToken(sessionToken)]
  );
}

/**
 * Mark every live service-account grant on an entry invalidated by an ItemKey
 * change — the row the `item_key_id` trigger writes after a re-key. Lets a spec
 * drive the refresh dialog without first driving the whole rotation and
 * re-key UI.
 */
export async function invalidateSaGrantsForItemKeyChange(entryId: string): Promise<number> {
  const { rowCount } = await getPool().query(
    `UPDATE service_account_entry_grants
        SET invalidated_at = now(), invalidated_reason = 'ITEM_KEY_CHANGED', updated_at = now()
      WHERE entry_id = $1 AND invalidated_at IS NULL`,
    [entryId]
  );
  return rowCount ?? 0;
}

/**
 * Force a session outside the step-up recency window so a gated mutation returns
 * SESSION_STEP_UP_REQUIRED. Inverse of refreshSessionRecency; the interval is far
 * past the 15-minute window so the test is robust to clock jitter.
 */
export async function makeSessionStale(sessionToken: string): Promise<void> {
  const p = getPool();
  await p.query(
    `UPDATE sessions SET created_at = now() - interval '1 hour' WHERE session_token = $1`,
    [hashSessionToken(sessionToken)]
  );
}

/**
 * Seed a minimal webauthn_credentials row for a user. Returns its row id, the
 * value a real passkey sign-in would write to sessions.auth_credential_id.
 * Column values beyond the ones a dialog-selection test cares about (owner,
 * credential id) are placeholders — no ceremony is ever run against this row.
 */
export async function seedWebauthnCredential(
  userId: string,
  credentialId: string
): Promise<string> {
  const p = getPool();
  const id = crypto.randomUUID();
  await p.query(
    `INSERT INTO webauthn_credentials (
       id, user_id, tenant_id, credential_id, public_key, device_type, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (credential_id) DO NOTHING`,
    [id, userId, E2E_TENANT.id, credentialId, "e2e-test-public-key", "singleDevice", new Date().toISOString()]
  );
  return id;
}

export async function deleteWebauthnCredential(credentialRowId: string): Promise<void> {
  const p = getPool();
  await p.query(`DELETE FROM webauthn_credentials WHERE id = $1`, [credentialRowId]);
}

export async function deleteUserWebauthnCredentials(userId: string): Promise<void> {
  const p = getPool();
  await p.query(`DELETE FROM webauthn_credentials WHERE user_id = $1`, [userId]);
}

/**
 * Put a session into the state a real passkey sign-in leaves
 * (`provider='webauthn'`, `auth_credential_id` = the verified credential's
 * row id) — or the unbound/legacy shape when `credentialRowId` is null.
 * Which dialog a stale session opens (PasskeyReauthDialog vs
 * RecentSessionRequiredDialog) depends only on this state, not on
 * `passkey_verified_at`: a freshly-seeded session already has it NULL, which
 * the webauthn branch of evaluateStepUpFreshness treats as stale regardless
 * of the binding — so no timestamp manipulation is needed here.
 */
export async function bindSessionToWebauthnCredential(
  sessionToken: string,
  credentialRowId: string | null
): Promise<void> {
  const p = getPool();
  await p.query(
    `UPDATE sessions SET provider = 'webauthn', auth_credential_id = $2 WHERE session_token = $1`,
    [hashSessionToken(sessionToken), credentialRowId]
  );
}

/**
 * `metadata.blockedPath` of every PASSKEY_ENFORCEMENT_BLOCKED row in
 * audit_outbox for the user that the tenant audit log can show: TENANT scope
 * in `tenantId`. A PERSONAL-scoped row is left out, so a writer that regresses
 * to it fails the poll. Read from the outbox, not audit_logs: the row exists
 * as soon as the refusing request returns, whether or not a worker has drained
 * it yet.
 */
export async function passkeyBlockedOutboxPaths(userId: string, tenantId: string): Promise<string[]> {
  const p = getPool();
  const { rows } = await p.query<{ blocked_path: string | null }>(
    `SELECT payload->'metadata'->>'blockedPath' AS blocked_path
       FROM audit_outbox
      WHERE payload->>'userId' = $1
        AND tenant_id = $2
        AND payload->>'action' = 'PASSKEY_ENFORCEMENT_BLOCKED'
        AND payload->>'scope' = 'TENANT'`,
    [userId, tenantId]
  );
  return rows.map((r) => r.blocked_path ?? "");
}

export async function seedVaultKey(
  userId: string,
  verificationArtifact: {
    ciphertext: string;
    iv: string;
    authTag: string;
  },
  tenantId: string = E2E_TENANT.id
): Promise<void> {
  const p = getPool();
  await p.query(
    `INSERT INTO vault_keys (
      id, user_id, tenant_id, version,
      verification_ciphertext, verification_iv, verification_auth_tag,
      created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (user_id, version) DO UPDATE SET
      tenant_id = EXCLUDED.tenant_id,
      verification_ciphertext = EXCLUDED.verification_ciphertext,
      verification_iv = EXCLUDED.verification_iv,
      verification_auth_tag = EXCLUDED.verification_auth_tag`,
    [
      crypto.randomUUID(),
      userId,
      tenantId,
      1,
      verificationArtifact.ciphertext,
      verificationArtifact.iv,
      verificationArtifact.authTag,
      new Date().toISOString(),
    ]
  );
}

// ─── Cleanup ────────────────────────────────────────────────────

/**
 * Delete all E2E test data. Scoped to e2e-%@test.local users only.
 * Order follows FK dependencies (children first).
 *
 * Table/column mapping (Prisma model → PostgreSQL):
 *   PersonalLogAccessGrant → personal_log_access_grants (requester_id, target_user_id) — onDelete: Restrict
 *   WebAuthnCredential     → webauthn_credentials       (user_id)
 *   PasswordEntryHistory   → password_entry_histories   (entry_id via password_entries)
 *   TeamPasswordEntryHistory→team_password_entry_histories (entry_id via team_password_entries)
 *   TeamPasswordEntry      → team_password_entries      (team_id)
 *   TeamTag                → team_tags                  (team_id)
 *   TeamFolder             → team_folders               (team_id)
 *   TeamMemberKey          → team_member_keys           (team_id)
 *   TeamInvitation         → team_invitations           (team_id)
 *   TeamMember             → team_members               (team_id)
 *   Team                   → teams                      (tenant_id)
 *   EmergencyAccessGrant   → emergency_access_grants    (owner_id, grantee_id)
 *   ApiKey                 → api_keys                   (user_id)
 *   Notification           → notifications              (user_id)
 *   Folder                 → folders                    (user_id)
 *   AuditLog               → audit_logs                 (user_id)
 *   Attachment             → attachments                (created_by_id)
 *   PasswordShare          → password_shares            (created_by_id)
 *   PasswordEntry          → password_entries           (user_id)
 *   Tag                    → tags                       (user_id)
 *   VaultKey               → vault_keys                 (user_id)
 *   ExtensionToken         → extension_tokens           (user_id)
 *   Session                → sessions                   (user_id)
 *   User                   → users
 *   AuditOutbox            → audit_outbox               (tenant_id)
 *   TenantMember           → tenant_members             (tenant_id)
 *   Tenant                 → tenants
 */
export async function cleanup(): Promise<void> {
  const p = getPool();

  // Find e2e user IDs
  const { rows } = await p.query<{ id: string }>(
    `SELECT id FROM users WHERE email LIKE 'e2e-%@test.local'`
  );
  if (rows.length === 0) {
    // Still clean up tenant even if no users found
    await cleanupTenants(p);
    return;
  }

  const userIds = rows.map((r) => r.id);

  // Phase 1: Leaf tables with onDelete: Restrict (must delete before users)
  await p.query(
    `DELETE FROM personal_log_access_grants WHERE requester_id = ANY($1) OR target_user_id = ANY($1)`,
    [userIds]
  );
  await p.query(
    `DELETE FROM webauthn_credentials WHERE user_id = ANY($1)`,
    [userIds]
  );
  // Cascades to the account's tokens, access requests and entry grants (whose
  // created_by_id is Restrict too).
  await p.query(
    `DELETE FROM service_accounts WHERE created_by_id = ANY($1)`,
    [userIds]
  );

  // Phase 1b: Team tables — find all teams belonging to the E2E tenant, then delete children
  const { rows: teamRows } = await p.query<{ id: string }>(
    `SELECT id FROM teams WHERE tenant_id = $1`,
    [E2E_TENANT.id]
  );
  if (teamRows.length > 0) {
    const teamIds = teamRows.map((r) => r.id);
    await p.query(
      `DELETE FROM team_password_entry_histories WHERE entry_id IN (
        SELECT id FROM team_password_entries WHERE team_id = ANY($1)
      )`,
      [teamIds]
    );
    await p.query(
      `DELETE FROM team_password_entries WHERE team_id = ANY($1)`,
      [teamIds]
    );
    await p.query(`DELETE FROM team_tags WHERE team_id = ANY($1)`, [teamIds]);
    await p.query(
      `DELETE FROM team_folders WHERE team_id = ANY($1)`,
      [teamIds]
    );
    await p.query(
      `DELETE FROM team_member_keys WHERE team_id = ANY($1)`,
      [teamIds]
    );
    await p.query(
      `DELETE FROM team_invitations WHERE team_id = ANY($1)`,
      [teamIds]
    );
    await p.query(
      `DELETE FROM team_members WHERE team_id = ANY($1)`,
      [teamIds]
    );
  }
  await p.query(`DELETE FROM teams WHERE tenant_id = $1`, [E2E_TENANT.id]);

  // Phase 1c: Other user-scoped tables
  await p.query(
    `DELETE FROM emergency_access_grants WHERE owner_id = ANY($1) OR grantee_id = ANY($1)`,
    [userIds]
  );
  await p.query(`DELETE FROM api_keys WHERE user_id = ANY($1)`, [userIds]);
  await p.query(`DELETE FROM notifications WHERE user_id = ANY($1)`, [userIds]);
  await p.query(`DELETE FROM folders WHERE user_id = ANY($1)`, [userIds]);

  // Phase 2: Existing cleanup (FK dependency order)
  // password_entry_histories references password_entries, must delete first
  await p.query(
    `DELETE FROM password_entry_histories WHERE entry_id IN (
      SELECT id FROM password_entries WHERE user_id = ANY($1)
    )`,
    [userIds]
  );

  const deletions: Array<{ table: string; column: string }> = [
    { table: "audit_logs", column: "user_id" },
    { table: "attachments", column: "created_by_id" },
    { table: "password_shares", column: "created_by_id" },
    { table: "password_entries", column: "user_id" },
    { table: "tags", column: "user_id" },
    { table: "vault_keys", column: "user_id" },
    { table: "extension_tokens", column: "user_id" },
    { table: "sessions", column: "user_id" },
  ];

  for (const { table, column } of deletions) {
    await p.query(
      `DELETE FROM ${table} WHERE ${column} = ANY($1)`,
      [userIds]
    );
  }

  // Phase 3: Delete users
  await p.query(`DELETE FROM users WHERE id = ANY($1)`, [userIds]);

  // Phase 4: Tenant cleanup
  await cleanupTenants(p);
}

/**
 * Delete each E2E tenant's tenant-keyed rows, then the tenant.
 * audit_outbox.tenant_id → tenants.id (FK). Audit events emitted during the run
 * enqueue rows here keyed by tenant; drain them before deleting the tenant,
 * otherwise the delete violates audit_outbox_tenant_id_fkey.
 */
async function cleanupTenants(p: pg.Pool): Promise<void> {
  for (const tenantId of E2E_TENANT_IDS) {
    await p.query(`DELETE FROM audit_outbox WHERE tenant_id = $1`, [tenantId]);
    await p.query(
      `DELETE FROM tenant_members WHERE tenant_id = $1`,
      [tenantId]
    );
    await p.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
  }
}
