import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
} from "@/lib/crypto/crypto-sa-grant";
import { SA_GRANT_REASON, SA_GRANT_STATUS, type SaGrantReason, type SaGrantStatus } from "./sa-grant-status";

export interface SaGrantRow {
  id: string;
  /** Present on the team-wide list only. */
  entryId?: string;
  serviceAccountId: string;
  serviceAccountName: string;
  status: SaGrantStatus;
  reason: SaGrantReason | null;
  recipientKeyFingerprint: string;
  createdAt: string;
  refreshedAt: string | null;
}

export interface TeamServiceAccount {
  id: string;
  name: string;
  isActive: boolean;
  ecdhPublicKey: string | null;
  ecdhPublicKeyFingerprint: string | null;
  ecdhPublicKeyRegisteredAt: string | null;
}

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

/** Fingerprints compare case-insensitively after trimming surrounding whitespace. */
export function normalizeFingerprint(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * The form in which a stored fingerprint is shown: enough to recognise a key
 * by eye, never the full value a paste would accept. Stored fingerprints are
 * DB rows, so showing one in full would let a copy from the page stand in for
 * the host's output.
 */
export function displayFingerprint(value: string): string {
  const normalized = normalizeFingerprint(value);
  return normalized.length <= 16 ? normalized : `${normalized.slice(0, 8)}…${normalized.slice(-8)}`;
}

/**
 * True when the pasted text is the full 64-hex fingerprint the browser
 * computed. A suffix or a prefix never matches (a short value is grindable by
 * whoever registers the key).
 */
export function fingerprintPasteMatches(pasted: string, computed: string | null): boolean {
  if (computed === null) return false;
  const normalized = normalizeFingerprint(pasted);
  return FINGERPRINT_RE.test(normalized) && normalized === normalizeFingerprint(computed);
}

/** Why a team service account cannot be offered for a new grant on an entry. */
export const SA_GRANT_INELIGIBLE = {
  ALREADY_GRANTED: "already_granted",
  INACTIVE: "inactive",
  NO_PUBLIC_KEY: "no_public_key",
} as const;

export type SaGrantIneligibleReason = (typeof SA_GRANT_INELIGIBLE)[keyof typeof SA_GRANT_INELIGIBLE];

/**
 * The reason `sa` cannot be granted this entry, or null when it can. An
 * existing grant is refreshed from its row, so it wins over the other reasons.
 */
export function saGrantIneligibleReason(
  sa: TeamServiceAccount,
  grantedServiceAccountIds: ReadonlySet<string>,
): SaGrantIneligibleReason | null {
  if (grantedServiceAccountIds.has(sa.id)) return SA_GRANT_INELIGIBLE.ALREADY_GRANTED;
  if (!sa.isActive) return SA_GRANT_INELIGIBLE.INACTIVE;
  if (sa.ecdhPublicKey === null) return SA_GRANT_INELIGIBLE.NO_PUBLIC_KEY;
  return null;
}

export interface BulkRefreshGroup {
  serviceAccount: TeamServiceAccount;
  grants: SaGrantRow[];
}

/**
 * Rows the bulk refresh offers, grouped by service account: the ItemKey changed
 * (a re-key) and the recipient key is still the one the grant was wrapped to.
 * An SA_KEY_CHANGED row, or a row whose recipient fingerprint differs from the
 * SA's current one, is refreshed one at a time from the entry. Both stored
 * fingerprints are DB rows, so this only decides what is offered: every group
 * still needs the host fingerprint pasted once (all of an SA's grants share
 * its one key).
 */
export function selectBulkRefreshGroups(
  grants: readonly SaGrantRow[],
  serviceAccounts: readonly TeamServiceAccount[],
): BulkRefreshGroup[] {
  const byId = new Map(serviceAccounts.map((sa) => [sa.id, sa]));
  const groups = new Map<string, BulkRefreshGroup>();
  for (const g of grants) {
    if (g.status !== SA_GRANT_STATUS.INVALIDATED || g.reason !== SA_GRANT_REASON.ITEM_KEY_CHANGED) continue;
    const sa = byId.get(g.serviceAccountId);
    if (
      !sa ||
      sa.ecdhPublicKeyFingerprint === null ||
      normalizeFingerprint(sa.ecdhPublicKeyFingerprint) !== normalizeFingerprint(g.recipientKeyFingerprint)
    ) {
      continue;
    }
    const group = groups.get(sa.id);
    if (group) group.grants.push(g);
    else groups.set(sa.id, { serviceAccount: sa, grants: [g] });
  }
  return [...groups.values()];
}

/**
 * Canonicalise a pasted public JWK and compute its fingerprint. A WebCrypto
 * export carries key_ops and ext, which the canonical form refuses, so they
 * are dropped first; every other member (a private `d` included) is left for
 * canonicalEcPublicJwk to judge.
 */
export async function canonicalizePastedJwk(
  input: string,
): Promise<{ canonical: string; fingerprint: string }> {
  let text = input.trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const { key_ops: _keyOps, ext: _ext, ...rest } = parsed as Record<string, unknown>;
      text = JSON.stringify(rest);
    }
  } catch {
    // Not JSON: canonicalEcPublicJwk refuses it with its own error.
  }
  const canonical = await canonicalEcPublicJwk(text);
  return { canonical, fingerprint: await saPublicKeyFingerprint(canonical) };
}
