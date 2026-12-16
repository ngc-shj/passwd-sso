/**
 * AAD (Additional Authenticated Data) builders for AES-256-GCM encryption.
 * Ported from src/lib/crypto-aad.ts for CLI compatibility.
 */

const AAD_VERSION = 1;
const SCOPE_PERSONAL = "PV";
const SCOPE_TEAM = "OV";
const SCOPE_SA_GRANT = "SG";

function buildAADBytes(
  scope: string,
  expectedFieldCount: number,
  fields: string[],
): Uint8Array {
  if (scope.length !== 2) {
    throw new Error(`AAD scope must be exactly 2 ASCII chars, got "${scope}"`);
  }
  if (fields.length !== expectedFieldCount) {
    throw new Error(
      `AAD scope "${scope}" expects ${expectedFieldCount} fields, got ${fields.length}`,
    );
  }

  const encoder = new TextEncoder();
  const encodedFields = fields.map((f) => encoder.encode(f));

  const headerSize = 4;
  const fieldsSize = encodedFields.reduce((sum, ef) => sum + 2 + ef.length, 0);
  const totalSize = headerSize + fieldsSize;

  const buf = new ArrayBuffer(totalSize);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  let offset = 0;

  bytes[offset] = scope.charCodeAt(0);
  bytes[offset + 1] = scope.charCodeAt(1);
  offset += 2;

  view.setUint8(offset, AAD_VERSION);
  offset += 1;

  view.setUint8(offset, fields.length);
  offset += 1;

  for (const encoded of encodedFields) {
    if (encoded.length > 0xffff) {
      throw new Error(`AAD field too long: ${encoded.length} bytes (max 65535)`);
    }
    view.setUint16(offset, encoded.length, false);
    offset += 2;
    bytes.set(encoded, offset);
    offset += encoded.length;
  }

  return bytes;
}

// Mirror of src/lib/crypto/crypto-aad.ts VAULT_TYPE. Keep in sync —
// any change to the wire string values would break decrypt interop.
export const VAULT_TYPE = {
  BLOB: "blob",
  OVERVIEW: "overview",
} as const;
export type VaultType = (typeof VAULT_TYPE)[keyof typeof VAULT_TYPE];

export function buildPersonalEntryAAD(
  userId: string,
  entryId: string,
  vaultType: VaultType,
): Uint8Array {
  return buildAADBytes(SCOPE_PERSONAL, 3, [userId, entryId, vaultType]);
}

// Mirror of buildTeamEntryAAD in src/lib/crypto/crypto-aad.ts.
export function buildTeamEntryAAD(
  teamId: string,
  entryId: string,
  vaultType: VaultType,
  itemKeyVersion: number,
): Uint8Array {
  return buildAADBytes(SCOPE_TEAM, 4, [
    teamId,
    entryId,
    vaultType,
    String(itemKeyVersion),
  ]);
}

// Mirror of SaGrantWrapContext / buildSaGrantWrapAAD in
// src/lib/crypto/crypto-aad.ts.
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
