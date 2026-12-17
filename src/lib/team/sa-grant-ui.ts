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
 * True when the pasted text is the full 64-hex fingerprint the browser
 * computed. A suffix or a prefix never matches (a short value is grindable by
 * whoever registers the key).
 */
export function fingerprintPasteMatches(pasted: string, computed: string | null): boolean {
  if (computed === null) return false;
  const normalized = normalizeFingerprint(pasted);
  return FINGERPRINT_RE.test(normalized) && normalized === normalizeFingerprint(computed);
}

/**
 * A refresh needs the host fingerprint pasted again only when the service
 * account's key is not the one the grant was wrapped to.
 */
export function refreshNeedsFingerprintPaste(
  serviceAccountFingerprint: string | null,
  grantFingerprint: string,
): boolean {
  return (
    serviceAccountFingerprint === null ||
    normalizeFingerprint(serviceAccountFingerprint) !== normalizeFingerprint(grantFingerprint)
  );
}

/**
 * Rows the bulk refresh may re-wrap without asking for the host fingerprint:
 * the ItemKey changed (a re-key) and the recipient key is still the one the
 * grant was wrapped to. An SA_KEY_CHANGED row, or a row whose recipient
 * fingerprint differs from the SA's current one, needs the per-grant paste.
 */
export function selectBulkRefreshGrants(
  grants: readonly SaGrantRow[],
  serviceAccounts: readonly TeamServiceAccount[],
): SaGrantRow[] {
  const byId = new Map(serviceAccounts.map((sa) => [sa.id, sa]));
  return grants.filter((g) => {
    if (g.status !== SA_GRANT_STATUS.INVALIDATED || g.reason !== SA_GRANT_REASON.ITEM_KEY_CHANGED) return false;
    const sa = byId.get(g.serviceAccountId);
    return (
      !!sa &&
      !refreshNeedsFingerprintPaste(sa.ecdhPublicKeyFingerprint, g.recipientKeyFingerprint)
    );
  });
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
