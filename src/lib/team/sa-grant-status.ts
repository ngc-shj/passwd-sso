// team-key-resolution, not team-item-key: this module is imported by client code.
import { itemKeyIdsMatch } from "./team-key-resolution";

/**
 * The one adjudicator for whether a service-account entry grant is served
 * (docs/archive/review/service-account-entry-grants-plan.md C4). The team-side
 * lists and the SA fetch route both call it, so they cannot disagree.
 */

export const SA_GRANT_STATUS = {
  LIVE: "live",
  INVALIDATED: "invalidated",
  PAUSED: "paused",
} as const;

export type SaGrantStatus = (typeof SA_GRANT_STATUS)[keyof typeof SA_GRANT_STATUS];

export const SA_GRANT_REASON = {
  ITEM_KEY_CHANGED: "item_key_changed",
  SA_KEY_CHANGED: "sa_key_changed",
  ITEM_KEY_MISMATCH: "item_key_mismatch",
  SA_KEY_MISMATCH: "sa_key_mismatch",
  SA_KEY_MISSING: "sa_key_missing",
  SA_INACTIVE: "sa_inactive",
  ENTRY_TRASHED: "entry_trashed",
} as const;

export type SaGrantReason = (typeof SA_GRANT_REASON)[keyof typeof SA_GRANT_REASON];

export type SaGrantClassification =
  | { status: typeof SA_GRANT_STATUS.LIVE; reason: null }
  | { status: typeof SA_GRANT_STATUS.INVALIDATED | typeof SA_GRANT_STATUS.PAUSED; reason: SaGrantReason };

export interface SaGrantFacts {
  itemKeyId: string;
  recipientKeyFingerprint: string;
  invalidatedAt: Date | null;
  invalidatedReason: "ITEM_KEY_CHANGED" | "SA_KEY_CHANGED" | null;
}

export interface SaGrantEntryFacts {
  itemKeyId: string | null;
  deletedAt: Date | null;
}

export interface SaGrantAccountFacts {
  isActive: boolean;
  ecdhPublicKeyFingerprint: string | null;
}

/**
 * Precedence, first match wins: persisted invalidation, then the live
 * comparison of the grant with the entry's ItemKey and the SA's key (defence in
 * depth should a trigger have been bypassed), then the transient pauses.
 * `invalidated` needs a refresh; `paused` resumes by itself.
 */
export function classifySaGrant(
  grant: SaGrantFacts,
  entry: SaGrantEntryFacts,
  sa: SaGrantAccountFacts,
): SaGrantClassification {
  if (grant.invalidatedAt !== null || grant.invalidatedReason !== null) {
    return {
      status: SA_GRANT_STATUS.INVALIDATED,
      reason:
        grant.invalidatedReason === "SA_KEY_CHANGED"
          ? SA_GRANT_REASON.SA_KEY_CHANGED
          : SA_GRANT_REASON.ITEM_KEY_CHANGED,
    };
  }
  if (!itemKeyIdsMatch(grant.itemKeyId, entry.itemKeyId)) {
    return { status: SA_GRANT_STATUS.INVALIDATED, reason: SA_GRANT_REASON.ITEM_KEY_MISMATCH };
  }
  if (sa.ecdhPublicKeyFingerprint === null) {
    return { status: SA_GRANT_STATUS.INVALIDATED, reason: SA_GRANT_REASON.SA_KEY_MISSING };
  }
  if (grant.recipientKeyFingerprint.toLowerCase() !== sa.ecdhPublicKeyFingerprint.toLowerCase()) {
    return { status: SA_GRANT_STATUS.INVALIDATED, reason: SA_GRANT_REASON.SA_KEY_MISMATCH };
  }
  if (!sa.isActive) {
    return { status: SA_GRANT_STATUS.PAUSED, reason: SA_GRANT_REASON.SA_INACTIVE };
  }
  if (entry.deletedAt !== null) {
    return { status: SA_GRANT_STATUS.PAUSED, reason: SA_GRANT_REASON.ENTRY_TRASHED };
  }
  return { status: SA_GRANT_STATUS.LIVE, reason: null };
}

/** A grant as the team sa-grants lists report it (the client's `SaGrantRow`). */
export function teamGrantView(
  grant: SaGrantFacts & {
    id: string;
    serviceAccountId: string;
    createdAt: Date;
    refreshedAt: Date | null;
    serviceAccount: SaGrantAccountFacts & { name: string };
  },
  entry: SaGrantEntryFacts,
) {
  const { status, reason } = classifySaGrant(grant, entry, grant.serviceAccount);
  return {
    id: grant.id,
    serviceAccountId: grant.serviceAccountId,
    serviceAccountName: grant.serviceAccount.name,
    status,
    reason,
    recipientKeyFingerprint: grant.recipientKeyFingerprint,
    createdAt: grant.createdAt,
    refreshedAt: grant.refreshedAt,
  };
}
