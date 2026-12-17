import { apiPath } from "@/lib/constants";
import { fetchApi } from "@/lib/url-helpers";
import { handleStepUpError } from "@/lib/http/handle-step-up-error";
import {
  canonicalEcPublicJwk,
  CURRENT_SA_GRANT_WRAP_VERSION,
  saPublicKeyFingerprint,
  wrapItemKeyForServiceAccount,
} from "@/lib/crypto/crypto-sa-grant";
import { unwrapItemKeyFromWrap } from "@/lib/team/team-attachment-crypto";
import type { ResolveTeamKey } from "@/lib/team/team-key-resolution";
import { fingerprintPasteMatches } from "@/lib/team/sa-grant-ui";

export const SA_GRANT_CLIENT_FAILURE = {
  /** The entry has no ItemKey (itemKeyVersion 0). */
  LEGACY_ENTRY: "legacy_entry",
  /** The entry has an ItemKey version but no identity: a re-key is pending. */
  REKEY_PENDING: "rekey_pending",
  ENTRY_FETCH_FAILED: "entry_fetch_failed",
  /** This member holds no team key that opens the entry's ItemKey. */
  KEY_UNAVAILABLE: "key_unavailable",
  /** The pasted fingerprint does not equal the one computed from the key. */
  FINGERPRINT_MISMATCH: "fingerprint_mismatch",
  INVALID_KEY: "invalid_key",
} as const;
export type SaGrantClientFailure =
  (typeof SA_GRANT_CLIENT_FAILURE)[keyof typeof SA_GRANT_CLIENT_FAILURE];

/** Raised before anything is sent: no wrap was computed or no POST made. */
export class SaGrantClientError extends Error {
  constructor(readonly failure: SaGrantClientFailure) {
    super(failure);
    this.name = "SaGrantClientError";
  }
}

export interface EntryItemKeyInfo {
  itemKeyVersion: number;
  itemKeyId: string | null;
  encryptedItemKey: string | null;
  itemKeyIv: string | null;
  itemKeyAuthTag: string | null;
  teamKeyVersion: number;
}

/** The entry's ItemKey wrap and identity, as the entry route serves them. */
export async function fetchEntryItemKeyInfo(
  teamId: string,
  entryId: string,
): Promise<EntryItemKeyInfo> {
  const res = await fetchApi(apiPath.teamPasswordById(teamId, entryId));
  if (!res.ok) throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.ENTRY_FETCH_FAILED);
  const raw = (await res.json()) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    itemKeyVersion: typeof raw.itemKeyVersion === "number" ? raw.itemKeyVersion : 0,
    itemKeyId: str(raw.itemKeyId),
    encryptedItemKey: str(raw.encryptedItemKey),
    itemKeyIv: str(raw.itemKeyIv),
    itemKeyAuthTag: str(raw.itemKeyAuthTag),
    teamKeyVersion: typeof raw.teamKeyVersion === "number" ? raw.teamKeyVersion : 1,
  };
}

export type SaGrantSubmitResult =
  | { kind: "done"; created: boolean }
  /** Step-up was required; the reauth flow is in flight and replays the call. */
  | { kind: "stepUp" }
  | { kind: "failed"; res: Response };

export interface SubmitSaGrantInput<R> {
  teamId: string;
  entryId: string;
  serviceAccount: { id: string; ecdhPublicKey: string | null };
  /**
   * What the admin pasted from the host, or null where no paste is required
   * (a refresh onto the key the grant already names). When set it must equal
   * the fingerprint computed from the key about to be wrapped to.
   */
  pastedFingerprint: string | null;
  resolveKey: ResolveTeamKey;
  onStepUp: (arg: R) => Promise<void>;
  stepUpArg: R;
}

/**
 * Wrap the entry's ItemKey to the service account's key and POST the grant.
 * No wrap is computed unless the pasted fingerprint (when one is required)
 * equals the fingerprint the browser computes from the key it wraps to.
 */
export async function submitSaGrant<R>(input: SubmitSaGrantInput<R>): Promise<SaGrantSubmitResult> {
  const { teamId, entryId, serviceAccount } = input;
  if (serviceAccount.ecdhPublicKey === null) {
    throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.INVALID_KEY);
  }
  let canonicalKey: string;
  let fingerprint: string;
  try {
    canonicalKey = await canonicalEcPublicJwk(serviceAccount.ecdhPublicKey);
    fingerprint = await saPublicKeyFingerprint(canonicalKey);
  } catch {
    throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.INVALID_KEY);
  }
  if (input.pastedFingerprint !== null && !fingerprintPasteMatches(input.pastedFingerprint, fingerprint)) {
    throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.FINGERPRINT_MISMATCH);
  }

  const info = await fetchEntryItemKeyInfo(teamId, entryId);
  if (info.itemKeyVersion < 1) throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.LEGACY_ENTRY);
  if (
    info.itemKeyId === null ||
    info.encryptedItemKey === null ||
    info.itemKeyIv === null ||
    info.itemKeyAuthTag === null
  ) {
    throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.REKEY_PENDING);
  }

  const itemKey = await unwrapItemKeyFromWrap(
    teamId,
    entryId,
    {
      encryptedItemKey: info.encryptedItemKey,
      itemKeyIv: info.itemKeyIv,
      itemKeyAuthTag: info.itemKeyAuthTag,
      teamKeyVersion: info.teamKeyVersion,
      itemKeyVersion: info.itemKeyVersion,
    },
    input.resolveKey,
  );
  if (!itemKey) throw new SaGrantClientError(SA_GRANT_CLIENT_FAILURE.KEY_UNAVAILABLE);

  let wrap: Awaited<ReturnType<typeof wrapItemKeyForServiceAccount>>;
  try {
    wrap = await wrapItemKeyForServiceAccount(itemKey, canonicalKey, {
      teamId,
      entryId,
      serviceAccountId: serviceAccount.id,
      itemKeyId: info.itemKeyId,
      wrapVersion: CURRENT_SA_GRANT_WRAP_VERSION,
    });
  } finally {
    itemKey.fill(0);
  }

  // @stepup id:team-entry-sa-grant-post
  const res = await fetchApi(apiPath.teamPasswordSaGrants(teamId, entryId), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      serviceAccountId: serviceAccount.id,
      itemKeyId: info.itemKeyId,
      recipientKeyFingerprint: fingerprint,
      ...wrap,
    }),
  });
  if (!res.ok) {
    if (await handleStepUpError(res, input.onStepUp, input.stepUpArg)) return { kind: "stepUp" };
    return { kind: "failed", res };
  }
  return { kind: "done", created: res.status === 201 };
}
