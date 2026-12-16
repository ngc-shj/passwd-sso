/**
 * AAD (Additional Authenticated Data) builders for AES-256-GCM encryption.
 *
 * AAD binds ciphertext to its context (entry ID, user ID, team ID, etc.)
 * so that ciphertext cannot be transplanted between entries or users.
 *
 * Binary format (length-prefixed, big-endian):
 *   [scope: 2 bytes ASCII] [aadVersion: 1 byte u8] [nFields: 1 byte u8]
 *   [field_len: 2 bytes BE u16] [field: N bytes UTF-8] ...
 *
 * Scopes:
 *   "PV" — Personal Vault entry  (userId, entryId, vaultType)
 *   "OV" — Team Vault entry       (teamId, entryId, vaultType, itemKeyVersion)
 *   "AT" — Attachment             (entryId, attachmentId)
 *   "IK" — ItemKey wrapping       (teamId, entryId, teamKeyVersion)
 *   "AW" — Attachment CEK Wrap (entryId, attachmentId, cekKeyVersion, cekWrapAadVersion)
 *   "TW" — Team attachment CEK wrap (teamId, entryId, attachmentId, itemKeyVersion, cekWrapAadVersion)
 *   "OK" — Team member key wrap   (teamId, toUserId, keyVersion, wrapVersion)
 *   "AR" — Admin reset token      (tenantId, resetId, targetEmailAtInitiate)
 *   "EM" — Emergency escrow wrap  (grantId, ownerId, granteeId, keyVersion, wrapVersion)
 *   "WH" — Webhook secret         (tableName, vN, webhookId, tenantId, [teamId])
 *   "AC" — Account OAuth token    (userId, provider, providerAccountId)
 *   "SG" — Service-account entry grant wrap (teamId, entryId, serviceAccountId, itemKeyId, wrapVersion)
 *
 * This module is the single registry for AAD construction: buildAADBytes is
 * module-private, so every AAD value in the codebase originates from a named
 * builder here. (Enforced by scripts/checks/check-crypto-domains.mjs.)
 */

const AAD_VERSION = 1;

// Scope constants (2 ASCII bytes each)
const SCOPE_PERSONAL = "PV";
const SCOPE_TEAM = "OV";
const SCOPE_ATTACHMENT = "AT";
const SCOPE_ITEM_KEY = "IK";
const SCOPE_ATTACHMENT_WRAP = "AW";
const SCOPE_TEAM_ATTACHMENT_WRAP = "TW";
const SCOPE_TEAM_KEY = "OK";
const SCOPE_ADMIN_RESET = "AR";
const SCOPE_EMERGENCY = "EM";
const SCOPE_WEBHOOK = "WH";
const SCOPE_ACCOUNT_TOKEN = "AC";
const SCOPE_SA_GRANT = "SG";

/**
 * Vault entry sub-blob selector used by Personal (PV) and Team (OV) AAD
 * scopes. Bound into AAD to prevent cross-field replay (an attacker who
 * can write DB cannot swap the overview ciphertext into the blob column).
 *
 * Const-object + derived type pattern (matches AUDIT_ACTION) so callers
 * can `pass VAULT_TYPE.BLOB` instead of bare string literals.
 */
export const VAULT_TYPE = {
  BLOB: "blob",
  OVERVIEW: "overview",
} as const;
export type VaultType = (typeof VAULT_TYPE)[keyof typeof VAULT_TYPE];

/**
 * Encode fields into the length-prefixed binary AAD format.
 *
 * @param scope - 2-char ASCII scope identifier
 * @param expectedFieldCount - expected number of fields for this scope
 * @param fields - string values to encode
 */
function buildAADBytes(
  scope: string,
  expectedFieldCount: number,
  fields: string[]
): Uint8Array {
  if (scope.length !== 2) {
    throw new Error(`AAD scope must be exactly 2 ASCII chars, got "${scope}"`);
  }
  if (fields.length !== expectedFieldCount) {
    throw new Error(
      `AAD scope "${scope}" expects ${expectedFieldCount} fields, got ${fields.length}`
    );
  }

  const encoder = new TextEncoder();

  // Pre-encode all fields to calculate total size
  const encodedFields = fields.map((f) => encoder.encode(f));

  // Header: scope(2) + aadVersion(1) + nFields(1) = 4 bytes
  // Each field: length(2) + data(N)
  const headerSize = 4;
  const fieldsSize = encodedFields.reduce(
    (sum, ef) => sum + 2 + ef.length,
    0
  );
  const totalSize = headerSize + fieldsSize;

  const buf = new ArrayBuffer(totalSize);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  let offset = 0;

  // Scope: 2 ASCII bytes
  bytes[offset] = scope.charCodeAt(0);
  bytes[offset + 1] = scope.charCodeAt(1);
  offset += 2;

  // AAD version: 1 byte
  view.setUint8(offset, AAD_VERSION);
  offset += 1;

  // Number of fields: 1 byte
  view.setUint8(offset, fields.length);
  offset += 1;

  // Fields: [length: 2B BE u16] [data: N bytes UTF-8]
  for (const encoded of encodedFields) {
    if (encoded.length > 0xffff) {
      throw new Error(`AAD field too long: ${encoded.length} bytes (max 65535)`);
    }
    view.setUint16(offset, encoded.length, false); // explicit big-endian
    offset += 2;
    bytes.set(encoded, offset);
    offset += encoded.length;
  }

  return bytes;
}

/**
 * Build AAD for Personal Vault entry encryption.
 *
 * Binds ciphertext to specific user + entry + vault type.
 * vaultType distinguishes "blob" vs "overview" to prevent cross-field replay
 * (mirrors buildTeamEntryAAD).
 *
 * BREAKING (pre-1.0): personal entry data encrypted with the 2-field AAD
 * cannot be decrypted with this 3-field shape.
 */
export function buildPersonalEntryAAD(
  userId: string,
  entryId: string,
  vaultType: VaultType
): Uint8Array {
  return buildAADBytes(SCOPE_PERSONAL, 3, [userId, entryId, vaultType]);
}

/**
 * Build AAD for Team Vault entry encryption.
 *
 * Binds ciphertext to specific team + entry + vault type + itemKeyVersion.
 * vaultType distinguishes "blob" vs "overview" to prevent cross-field replay.
 * itemKeyVersion prevents version mismatch (0=TeamKey direct, >=1=ItemKey).
 * Every parameter is required. Outside tests only crypto-team.ts calls it
 * (sealTeamEntryField / openTeamEntryField; team-entry-aad-strictness.test.ts).
 */
export function buildTeamEntryAAD(
  teamId: string,
  entryId: string,
  vaultType: VaultType,
  itemKeyVersion: number
): Uint8Array {
  return buildAADBytes(SCOPE_TEAM, 4, [
    teamId,
    entryId,
    vaultType,
    String(itemKeyVersion),
  ]);
}

/**
 * Build AAD for ItemKey wrapping (AES-GCM wrap of per-entry ItemKey with TeamKey).
 *
 * Prevents cross-entry transplant of encrypted ItemKey blobs.
 */
export function buildItemKeyWrapAAD(
  teamId: string,
  entryId: string,
  teamKeyVersion: number
): Uint8Array {
  return buildAADBytes(SCOPE_ITEM_KEY, 3, [
    teamId,
    entryId,
    String(teamKeyVersion),
  ]);
}

/**
 * Build AAD for attachment encryption.
 *
 * Binds ciphertext to parent entry + specific attachment.
 */
export function buildAttachmentAAD(
  entryId: string,
  attachmentId: string
): Uint8Array {
  return buildAADBytes(SCOPE_ATTACHMENT, 2, [entryId, attachmentId]);
}

/**
 * Build AAD for attachment CEK (Content Encryption Key) wrapping.
 *
 * Binds the wrapped CEK to its specific attachment, entry, key version, and
 * AAD version — prevents cross-attachment transplant of CEK blobs (mode-2).
 */
export function buildAttachmentCekWrapAAD(
  entryId: string,
  attachmentId: string,
  cekKeyVersion: number,
  cekWrapAadVersion: number,
): Uint8Array {
  return buildAADBytes(SCOPE_ATTACHMENT_WRAP, 4, [
    entryId,
    attachmentId,
    String(cekKeyVersion),
    String(cekWrapAadVersion),
  ]);
}

/**
 * Build AAD for a team attachment CEK wrapped under the entry's ItemKey
 * (mode-2, key derived with HKDF_ITEM_CEKWRAP_INFO).
 *
 * Binds the wrapped CEK to its team, entry, attachment and the ItemKey
 * version it was wrapped under, so a CEK cannot be transplanted between
 * attachments, entries or ItemKeys.
 */
export function buildTeamAttachmentCekWrapAAD(
  teamId: string,
  entryId: string,
  attachmentId: string,
  itemKeyVersion: number,
  cekWrapAadVersion: number,
): Uint8Array {
  return buildAADBytes(SCOPE_TEAM_ATTACHMENT_WRAP, 5, [
    teamId,
    entryId,
    attachmentId,
    String(itemKeyVersion),
    String(cekWrapAadVersion),
  ]);
}

/**
 * Build AAD for Team member key wrapping (scope "OK").
 *
 * Prevents cross-team, cross-user, and cross-version transplant of wrapped
 * TeamMemberKeys.
 */
export interface TeamKeyWrapContext {
  teamId: string;
  toUserId: string;
  keyVersion: number;
  wrapVersion: number;
}
export function buildTeamKeyWrapAAD(ctx: TeamKeyWrapContext): Uint8Array {
  return buildAADBytes(SCOPE_TEAM_KEY, 4, [
    ctx.teamId,
    ctx.toUserId,
    String(ctx.keyVersion),
    String(ctx.wrapVersion),
  ]);
}

/**
 * Build AAD for an admin vault-reset token (scope "AR").
 */
export interface AdminResetAad {
  tenantId: string;
  resetId: string;
  targetEmailAtInitiate: string;
}
export function buildAdminResetAAD(aad: AdminResetAad): Uint8Array {
  return buildAADBytes(SCOPE_ADMIN_RESET, 3, [
    aad.tenantId,
    aad.resetId,
    aad.targetEmailAtInitiate,
  ]);
}

/**
 * Build AAD for an emergency-access ECDH secret-key escrow wrap (scope "EM").
 *
 * wrapVersion enables v1→v2 (PQ-hybrid) migration without breaking data.
 */
export interface EmergencyWrapContext {
  grantId: string;
  ownerId: string;
  granteeId: string;
  keyVersion: number;
  wrapVersion: number;
}
export function buildEmergencyWrapAAD(ctx: EmergencyWrapContext): Uint8Array {
  return buildAADBytes(SCOPE_EMERGENCY, 5, [
    ctx.grantId,
    ctx.ownerId,
    ctx.granteeId,
    String(ctx.keyVersion),
    String(ctx.wrapVersion),
  ]);
}

/**
 * Build AAD for an encrypted webhook secret (scope "WH").
 *
 * teamId is present for TeamWebhook, absent for TenantWebhook. The
 * length-prefixed binary format makes delimiter-collision impossible, so the
 * prior canonical-UUID guard (a pipe-format defense) is no longer needed.
 */
export interface WebhookSecretAADArgs {
  tableName: "TenantWebhook" | "TeamWebhook";
  version: number;
  webhookId: string;
  tenantId: string;
  teamId?: string | null;
}
export function buildWebhookSecretAAD(args: WebhookSecretAADArgs): Uint8Array {
  const { tableName, version, webhookId, tenantId, teamId } = args;
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`webhook AAD: version must be a positive integer (got ${version})`);
  }
  if (tableName !== "TenantWebhook" && tableName !== "TeamWebhook") {
    throw new Error(`webhook AAD: unknown tableName ${tableName}`);
  }
  if (tableName === "TeamWebhook" && !teamId) {
    throw new Error("webhook AAD: TeamWebhook requires teamId");
  }
  if (tableName === "TenantWebhook" && teamId) {
    throw new Error("webhook AAD: TenantWebhook must not carry a teamId");
  }
  const fields = [tableName, `v${version}`, webhookId, tenantId];
  if (teamId) fields.push(teamId);
  return buildAADBytes(SCOPE_WEBHOOK, fields.length, fields);
}

/**
 * Build AAD for an encrypted account OAuth token (scope "AC").
 *
 * Binds ciphertext to the owning user + provider identity. The length-prefixed
 * format removes any delimiter ambiguity, so provider values may contain ":".
 */
export interface AccountTokenAad {
  userId: string;
  provider: string;
  providerAccountId: string;
}
export function buildAccountTokenAAD(aad: AccountTokenAad): Uint8Array {
  return buildAADBytes(SCOPE_ACCOUNT_TOKEN, 3, [
    aad.userId,
    aad.provider,
    aad.providerAccountId,
  ]);
}

/**
 * Build AAD for a service-account entry grant wrap (scope "SG"): an ItemKey
 * wrapped to a service account's ECDH key.
 *
 * Binds the wrap to its team, entry, service account and the ItemKey it
 * carries, so a grant cannot be transplanted to another entry, service
 * account or ItemKey. wrapVersion enables a later algorithm migration.
 */
export interface SaGrantWrapContext {
  teamId: string;
  entryId: string;
  serviceAccountId: string;
  itemKeyId: string;
  wrapVersion: number;
}
export function buildSaGrantWrapAAD(ctx: SaGrantWrapContext): Uint8Array {
  return buildAADBytes(SCOPE_SA_GRANT, 5, [
    ctx.teamId,
    ctx.entryId,
    ctx.serviceAccountId,
    ctx.itemKeyId,
    String(ctx.wrapVersion),
  ]);
}

export const MIN_ACCEPTED_CEK_WRAP_AAD_VERSION = 1;

// Current CEK wrap AAD format version emitted by all client wrap operations.
// When a future format upgrade lands, bump this AND update the floor (after a
// back-window). SSoT for the emit value — keeps upload, rewrap, and migrate
// paths in lockstep.
export const CURRENT_CEK_WRAP_AAD_VERSION = 1;

// AAD_VERSION is exported for callers that stamp it alongside ciphertext.
// buildAADBytes is intentionally NOT exported — it is module-private so that
// every AAD value originates from a named builder above (the single registry).
export { AAD_VERSION };
