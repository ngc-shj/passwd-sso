import * as crypto from "node:crypto";
import { deriveSessionKeyedSubkey } from "@/lib/auth/session/session-cache";
import { PASSKEY_DUMMY_CREDENTIALS_MAX } from "@/lib/validations/common.server";

/**
 * Stand-in credential IDs for an email with no passkey sign-in to offer
 * (unknown address, SSO tenant, or no credentials), so the email-based
 * options response cannot tell an attacker whether the account exists.
 *
 * They are keyed on the email: repeated requests for one address return the
 * same IDs, as a real account's do. Random per-request IDs made "the IDs
 * changed" an existence oracle. The count and each ID's length vary across
 * addresses the way real credentials do (authenticators issue IDs of different
 * lengths), so neither is a constant that marks the stand-ins.
 *
 * Not a secret in itself: the key only stops an attacker from computing the
 * stand-ins offline and comparing.
 *
 * Accepted residuals. Two only ever show that an account exists, never that
 * one does not:
 * - an account with more credentials than PASSKEY_DUMMY_CREDENTIALS_MAX;
 * - a real credential ID whose length is outside DUMMY_ID_BYTE_LENGTHS (some
 *   security keys issue other lengths; the ID must be the authenticator's own).
 * The third classifies every probed address: rotating SESSION_TOKEN_HMAC_KEY
 * re-rolls every stand-in while real IDs stay, so addresses queried before a
 * rotation can be compared after it (docs/operations/key-provider-setup.md).
 */
const DUMMY_KEY_INFO = "passkey-email-dummy-credential-v1";

// Byte lengths of credential IDs common authenticators issue (base64url
// 22, 27, 43, 64 and 86 characters).
const DUMMY_ID_BYTE_LENGTHS = [16, 20, 32, 48, 64] as const;

let dummyKey: Buffer | null = null;

function getDummyKey(): Buffer {
  dummyKey ??= deriveSessionKeyedSubkey(DUMMY_KEY_INFO);
  return dummyKey;
}

export function dummyCredentialIdsForEmail(email: string): string[] {
  const seed = crypto.createHmac("sha256", getDummyKey()).update(email, "utf8").digest();
  const count = 1 + (seed[0] % PASSKEY_DUMMY_CREDENTIALS_MAX);
  return Array.from({ length: count }, (_, i) => {
    const length = DUMMY_ID_BYTE_LENGTHS[seed[1 + i] % DUMMY_ID_BYTE_LENGTHS.length];
    return Buffer.from(crypto.hkdfSync("sha256", seed, "", `dummy-credential-${i}`, length)).toString("base64url");
  });
}

export function _resetDummyKeyForTests(): void {
  dummyKey = null;
}
