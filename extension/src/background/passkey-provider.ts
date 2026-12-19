import type { EncryptedData } from "../lib/crypto";
import {
  encryptData,
  decryptData,
  buildPersonalEntryAAD,
  VAULT_TYPE,
} from "../lib/crypto";
import { EXT_API_PATH, extApiPath } from "../lib/api-paths";
import { readApiErrorBody } from "../lib/api-error-body";
import { normalizeErrorCode } from "../lib/error-utils";
import { EXT_ENTRY_TYPE, WEBAUTHN_TYPE_GET, WEBAUTHN_TYPE_CREATE } from "../lib/constants";
import type {
  DecryptedEntry,
  PasskeyMatchEntry,
  SerializedAssertionResponse,
  SerializedAttestationResponse,
} from "../types/messages";
import {
  generatePasskeyKeypair,
  generateCredentialId,
  buildAssertionAuthData,
  buildAttestationAuthData,
  buildAttestationObject,
  signAssertion,
  base64urlEncode,
} from "../lib/webauthn-crypto";
import { isRpIdAllowedForHostname } from "../lib/webauthn-rp-id";
import { assertVaultEpoch, currentVaultEpoch, isVaultEpochCurrent, VaultLockedError } from "./vault-epoch";

export interface PasskeyProviderDeps {
  getEncryptionKey: () => CryptoKey | null;
  getCurrentUserId: () => string | null;
  getKeyVersion: () => number;
  getCachedEntries: () => Promise<DecryptedEntry[]>;
  /** `opts.epoch`: asserted by swFetch immediately before each send. */
  swFetch: (path: string, init?: RequestInit, opts?: { epoch?: number }) => Promise<Response>;
  invalidateCache: () => void;
}

let deps: PasskeyProviderDeps | null = null;

export function initPasskeyProvider(d: PasskeyProviderDeps): void {
  deps = d;
}


function validateClientDataJSON(
  raw: string,
  expectedType: string,
  expectedOrigin?: string,
): boolean {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.type !== expectedType) return false;
    if (typeof parsed.challenge !== "string" || parsed.challenge.length === 0) return false;
    if (expectedOrigin !== undefined && parsed.origin !== expectedOrigin) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify that rpId is a registrable domain suffix of the sender frame's hostname.
 * Mirrors the MAIN world isValidRpId() check — defense-in-depth at the SW boundary.
 */
export function isSenderAuthorizedForRpId(rpId: string, senderUrl: string | undefined): boolean {
  if (!senderUrl) return false;
  try {
    const hostname = new URL(senderUrl).hostname;
    return isRpIdAllowedForHostname(rpId, hostname);
  } catch {
    return false;
  }
}

// Per-credential signing mutex to prevent counter collision from concurrent assertions.
const signingLocks = new Map<string, Promise<unknown>>();

async function withSigningLock<T>(entryId: string, fn: () => Promise<T>): Promise<T> {
  const prev = signingLocks.get(entryId) ?? Promise.resolve();
  const next = prev.then(() => fn(), () => fn());
  signingLocks.set(entryId, next);
  try {
    return await next;
  } finally {
    if (signingLocks.get(entryId) === next) signingLocks.delete(entryId);
  }
}

// ── PASSKEY_GET_MATCHES ──

export async function handlePasskeyGetMatches(
  rpId: string,
  senderUrl?: string,
): Promise<{
  entries: PasskeyMatchEntry[];
  vaultLocked: boolean;
}> {
  if (!isSenderAuthorizedForRpId(rpId, senderUrl)) {
    return { entries: [], vaultLocked: false };
  }

  if (!deps) return { entries: [], vaultLocked: true };

  const encKey = deps.getEncryptionKey();
  if (!encKey || !deps.getCurrentUserId()) {
    return { entries: [], vaultLocked: true };
  }
  const epoch = currentVaultEpoch();

  try {
    const allEntries = await deps.getCachedEntries();
    if (!isVaultEpochCurrent(epoch)) return { entries: [], vaultLocked: true };
    const matches = allEntries
      .filter(
        (e) =>
          e.entryType === EXT_ENTRY_TYPE.PASSKEY &&
          e.relyingPartyId === rpId &&
          e.credentialId,
      )
      .map((e) => ({
        id: e.id,
        title: e.title,
        username: e.username,
        relyingPartyId: e.relyingPartyId!,
        credentialId: e.credentialId!,
        ...(e.creationDate && { creationDate: e.creationDate }),
        ...(e.teamId && { teamId: e.teamId }),
      }));
    return { entries: matches, vaultLocked: false };
  } catch (err) {
    // Locked mid-lookup is "locked", not "no passkeys".
    return { entries: [], vaultLocked: err instanceof VaultLockedError };
  }
}

// ── PASSKEY_CHECK_DUPLICATE ──

export async function handlePasskeyCheckDuplicate(
  rpId: string,
  userName: string,
  senderUrl?: string,
): Promise<{ entries: PasskeyMatchEntry[]; vaultLocked?: boolean }> {
  if (!isSenderAuthorizedForRpId(rpId, senderUrl)) {
    return { entries: [], vaultLocked: false };
  }

  if (!deps) return { entries: [], vaultLocked: true };
  const encKey = deps.getEncryptionKey();
  if (!encKey) return { entries: [], vaultLocked: true };
  const epoch = currentVaultEpoch();

  try {
    const allEntries = await deps.getCachedEntries();
    if (!isVaultEpochCurrent(epoch)) return { entries: [], vaultLocked: true };
    const entries = allEntries
      .filter(
        (e) =>
          e.entryType === EXT_ENTRY_TYPE.PASSKEY &&
          e.relyingPartyId === rpId &&
          e.username === userName &&
          e.credentialId,
      )
      .map((e) => ({
        id: e.id,
        title: e.title,
        username: e.username,
        relyingPartyId: e.relyingPartyId!,
        credentialId: e.credentialId!,
        ...(e.creationDate && { creationDate: e.creationDate }),
      }));
    return { entries };
  } catch (err) {
    // Locked mid-lookup must not read as "no duplicate".
    if (err instanceof VaultLockedError) return { entries: [], vaultLocked: true };
    return { entries: [] };
  }
}

// ── PASSKEY_SIGN_ASSERTION ──

export function handlePasskeySignAssertion(
  entryId: string,
  clientDataJSON: string,
  teamId?: string,
  senderUrl?: string,
): Promise<{
  ok: boolean;
  response?: SerializedAssertionResponse;
  error?: string;
}> {
  return withSigningLock(entryId, () => doSignAssertion(entryId, clientDataJSON, teamId, senderUrl));
}

async function doSignAssertion(
  entryId: string,
  clientDataJSON: string,
  teamId?: string,
  senderUrl?: string,
): Promise<{
  ok: boolean;
  response?: SerializedAssertionResponse;
  error?: string;
}> {
  if (!deps) return { ok: false, error: "NOT_INITIALIZED" };

  const encKey = deps.getEncryptionKey();
  const userId = deps.getCurrentUserId();
  if (!encKey || !userId) {
    return { ok: false, error: "VAULT_LOCKED" };
  }
  const epoch = currentVaultEpoch();
  const keyVersion = deps.getKeyVersion();

  if (teamId) {
    return { ok: false, error: "TEAM_PASSKEY_NOT_SUPPORTED" };
  }

  // Early senderUrl check before fetching — avoids unnecessary server access
  // for requests with no tab context (e.g., from popup or options page).
  // The stored rpId is validated again after decrypt for defense-in-depth.
  if (!senderUrl) {
    return { ok: false, error: "SENDER_ORIGIN_MISMATCH" };
  }

  // Validate clientDataJSON structure and origin binding (origin from the trusted sender frame URL)
  const senderOrigin = new URL(senderUrl).origin;
  if (!validateClientDataJSON(clientDataJSON, WEBAUTHN_TYPE_GET, senderOrigin)) {
    return { ok: false, error: "INVALID_CLIENT_DATA" };
  }

  try {
    const path = extApiPath.passwordById(entryId);
    const res = await deps.swFetch(path);
    if (!res.ok) return { ok: false, error: "FETCH_FAILED" };

    const data = (await res.json()) as {
      encryptedBlob: EncryptedData;
      encryptedOverview: EncryptedData;
      aadVersion?: number;
      id: string;
    };

    // PASSKEY entries are always created with aadVersion: 1; reject server downgrades
    if ((data.aadVersion ?? 0) < 1) {
      return { ok: false, error: "INVALID_ENTRY" };
    }
    // Blob-only path: decrypt and re-encrypt the blob; the overview is never
    // touched here (omitted from the PUT below), so only the BLOB AAD is used.
    const aad = buildPersonalEntryAAD(userId, data.id, VAULT_TYPE.BLOB);

    const blobPlain = await decryptData(data.encryptedBlob, encKey, aad);
    // Narrow: a JSON.parse SyntaxError embeds a window of its input, and this
    // function's catch hands the message to the content-script bridge, which
    // postMessages it into the page's world.
    let blob: Record<string, unknown>;
    try {
      blob = JSON.parse(blobPlain) as Record<string, unknown>;
    } catch {
      return { ok: false, error: "INVALID_ENTRY" };
    }

    const privateKeyJwkStr = blob.passkeyPrivateKeyJwk as string | null;
    const credentialIdStr = blob.credentialId as string | null;
    const rpId = blob.relyingPartyId as string | null;
    const userHandle = blob.passkeyUserHandle as string | null;
    let signCount = (blob.passkeySignCount as number | null) ?? 0;

    if (!privateKeyJwkStr || !credentialIdStr || !rpId) {
      return { ok: false, error: "MISSING_KEY_MATERIAL" };
    }

    // Verify sender frame's hostname is authorized for this entry's rpId (defense-in-depth)
    if (!isSenderAuthorizedForRpId(rpId, senderUrl)) {
      return { ok: false, error: "SENDER_ORIGIN_MISMATCH" };
    }

    // Same narrowing, over the decrypted passkey private key.
    let privateKeyJwk: JsonWebKey;
    try {
      privateKeyJwk = JSON.parse(privateKeyJwkStr) as JsonWebKey;
    } catch {
      return { ok: false, error: "MISSING_KEY_MATERIAL" };
    }
    signCount += 1;

    const authenticatorData = await buildAssertionAuthData(rpId, signCount);
    // A signature is a credential: never produce one for a vault that has locked.
    assertVaultEpoch(epoch);
    const signature = await signAssertion(
      privateKeyJwk,
      authenticatorData,
      clientDataJSON,
    );

    // Update counter in blob and persist (overview unchanged, omit from PUT)
    blob.passkeySignCount = signCount;
    const encryptedBlob = await encryptData(
      JSON.stringify(blob),
      encKey,
      aad,
    );

    const putRes = await deps.swFetch(
      path,
      {
        method: "PUT",
        body: JSON.stringify({
          encryptedBlob,
          aadVersion: data.aadVersion ?? 1,
          keyVersion,
        }),
      },
      { epoch },
    );

    if (putRes.ok) {
      deps.invalidateCache();
    }
    // Soft-fail on counter-persist failure: a network error already returned
    // {ok:false} via the catch below, so this point is only reached on an HTTP
    // error response. This assertion still ships signCount=N+1, so the *current*
    // sign-in succeeds (we do not block the user on a transient server fault).
    // Trade-off: because the blob was NOT persisted, the next sign-in re-hydrates
    // the stale N and re-signs N+1 — presenting the same counter twice. An RP that
    // strictly enforces counter monotonicity (> not >=) may reject that next
    // assertion as a possible clone. This self-heals as soon as one PUT succeeds.
    // passwd-sso's own RP tolerates this; external RPs vary.

    assertVaultEpoch(epoch);
    return {
      ok: true,
      response: {
        credentialId: credentialIdStr,
        authenticatorData: base64urlEncode(authenticatorData),
        signature: base64urlEncode(signature),
        userHandle,
        clientDataJSON: base64urlEncode(
          new TextEncoder().encode(clientDataJSON),
        ),
      },
    };
  } catch (err) {
    return { ok: false, error: normalizeErrorCode(err, "SIGN_FAILED") };
  }
}

// ── PASSKEY_CREATE_CREDENTIAL ──

export interface CreateCredentialParams {
  rpId: string;
  rpName: string;
  userId: string;
  userName: string;
  userDisplayName: string;
  excludeCredentialIds: string[];
  clientDataJSON: string;
  replaceEntryId?: string;
  senderUrl?: string;
}

export async function handlePasskeyCreateCredential(
  params: CreateCredentialParams,
): Promise<{
  ok: boolean;
  response?: SerializedAttestationResponse;
  error?: string;
}> {
  if (!deps) return { ok: false, error: "NOT_INITIALIZED" };

  const encKey = deps.getEncryptionKey();
  const currentUserId = deps.getCurrentUserId();
  if (!encKey || !currentUserId) {
    return { ok: false, error: "VAULT_LOCKED" };
  }
  const epoch = currentVaultEpoch();
  const keyVersion = deps.getKeyVersion();

  const {
    rpId, rpName, userId, userName, userDisplayName,
    clientDataJSON,
  } = params;

  // Verify the sender frame's hostname is authorized for this rpId (defense-in-depth)
  if (!isSenderAuthorizedForRpId(rpId, params.senderUrl)) {
    return { ok: false, error: "SENDER_ORIGIN_MISMATCH" };
  }

  // Validate clientDataJSON structure and origin binding (origin from the trusted sender frame URL)
  const senderOrigin = new URL(params.senderUrl!).origin;
  if (!validateClientDataJSON(clientDataJSON, WEBAUTHN_TYPE_CREATE, senderOrigin)) {
    return { ok: false, error: "INVALID_CLIENT_DATA" };
  }

  try {
    const { privateKeyJwk, publicKeyCose, publicKeyDer } = await generatePasskeyKeypair();
    const credentialIdBytes = generateCredentialId();
    const credentialIdB64 = base64urlEncode(credentialIdBytes);

    const authData = await buildAttestationAuthData(
      rpId,
      0,
      credentialIdBytes,
      publicKeyCose,
    );
    const attestationObject = buildAttestationObject(authData);

    const entryId = crypto.randomUUID();
    const blobAad = buildPersonalEntryAAD(currentUserId, entryId, VAULT_TYPE.BLOB);
    const overviewAad = buildPersonalEntryAAD(currentUserId, entryId, VAULT_TYPE.OVERVIEW);
    const title = `${rpName} (${userName})`;

    const fullBlob = JSON.stringify({
      entryType: EXT_ENTRY_TYPE.PASSKEY,
      title,
      username: userName,
      relyingPartyId: rpId,
      relyingPartyName: rpName,
      credentialId: credentialIdB64,
      creationDate: new Date().toISOString(),
      passkeyPrivateKeyJwk: JSON.stringify(privateKeyJwk),
      passkeyPublicKeyCose: base64urlEncode(publicKeyCose),
      passkeyUserHandle: userId,
      passkeyUserDisplayName: userDisplayName,
      passkeySignCount: 0,
      passkeyAlgorithm: -7,
      passkeyTransports: ["internal", "hybrid"],
      tags: [],
    });

    const overviewBlob = JSON.stringify({
      title,
      relyingPartyId: rpId,
      credentialId: credentialIdB64,
      username: userName,
      creationDate: new Date().toISOString(),
      tags: [],
    });

    const encryptedBlob = await encryptData(fullBlob, encKey, blobAad);
    const encryptedOverview = await encryptData(overviewBlob, encKey, overviewAad);

    const res = await deps.swFetch(
      EXT_API_PATH.PASSWORDS,
      {
        method: "POST",
        body: JSON.stringify({
          id: entryId,
          encryptedBlob,
          encryptedOverview,
          aadVersion: 1,
          keyVersion,
          entryType: EXT_ENTRY_TYPE.PASSKEY,
        }),
      },
      { epoch },
    );

    if (!res.ok) {
      const body = await readApiErrorBody(res);
      return {
        ok: false,
        error: body?.error ?? "SAVE_FAILED",
      };
    }

    // Delete old entry after successful creation (best-effort, non-fatal).
    // Validate the target is a PASSKEY entry belonging to the same rpId and userName before deleting.
    if (params.replaceEntryId) {
      const targetRes = await deps.swFetch(extApiPath.passwordById(params.replaceEntryId)).catch(() => null);
      if (targetRes?.ok) {
        const targetData = await targetRes.json().catch(() => null) as { encryptedBlob?: EncryptedData; aadVersion?: number; id?: string } | null;
        if (targetData?.encryptedBlob && targetData.id) {
          const targetAad = (targetData.aadVersion ?? 0) >= 1
            ? buildPersonalEntryAAD(currentUserId, targetData.id, VAULT_TYPE.BLOB)
            : undefined;
          const targetBlob = await decryptData(targetData.encryptedBlob, encKey, targetAad)
            .then((s) => JSON.parse(s) as Record<string, unknown>)
            .catch(() => null);
          if (
            targetBlob?.entryType === EXT_ENTRY_TYPE.PASSKEY &&
            targetBlob?.relyingPartyId === rpId &&
            targetBlob?.username === userName
          ) {
            // A lock since the create skips the delete (swFetch refuses it);
            // the committed credential below is still returned.
            await deps.swFetch(
              extApiPath.passwordById(params.replaceEntryId),
              { method: "DELETE" },
              { epoch },
            ).catch(() => {});
          }
        }
      }
    }

    deps.invalidateCache();

    return {
      ok: true,
      response: {
        credentialId: credentialIdB64,
        attestationObject: base64urlEncode(attestationObject),
        clientDataJSON: base64urlEncode(
          new TextEncoder().encode(clientDataJSON),
        ),
        authData: base64urlEncode(authData),
        publicKeyDer: base64urlEncode(publicKeyDer),
        transports: ["internal", "hybrid"],
      },
    };
  } catch (err) {
    return { ok: false, error: normalizeErrorCode(err, "CREATE_FAILED") };
  }
}
