/**
 * Service-account mode for `run` / `env`: fetch a granted team entry as the
 * service account and open it locally. The vault is never unlocked and
 * PSSO_PASSPHRASE is never read.
 */

import { parseDecryptedJson } from "./crypto.js";
import { importSaPrivateKey, openGrantedEntryBlob, type SaGrantEntry, type SaGrantResponse } from "./crypto-sa-grant.js";
import { onRedirectRefused } from "./redirect-refusal.js";
import { createSecretStore, type SecretStore } from "./secret-store.js";
import type { SecretMapping, ServiceAccountConfig } from "./secrets-config.js";
import { describeSaGrantFetchFailure } from "./v1-entry-failure.js";

/** Env var stripped from a child's environment like PSSO_PASSPHRASE / PSSO_API_KEY. */
export const SA_TOKEN_ENV = "PSSO_SA_TOKEN";

const SA_TOKEN_RE = /^sa_\S+$/;

export interface PrivateKeyJwk {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
}

/** Parse and check a stored private key; errors never carry its text. */
export async function parsePrivateKey(stored: string): Promise<PrivateKeyJwk> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    throw new Error("The stored service-account key is not valid JSON.");
  }
  const jwk = parsed as Partial<PrivateKeyJwk> | null;
  if (
    !jwk || typeof jwk !== "object" ||
    jwk.kty !== "EC" || jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" || typeof jwk.y !== "string" || typeof jwk.d !== "string"
  ) {
    throw new Error("The stored service-account key is not a P-256 private JWK.");
  }
  try {
    await importSaPrivateKey(jwk as JsonWebKey);
  } catch {
    throw new Error("The stored service-account key could not be imported.");
  }
  return jwk as PrivateKeyJwk;
}

function grantPath(entryId: string): string {
  // "." and ".." survive encodeURIComponent and are dot segments to the URL parser.
  if (/[\/\\]/.test(entryId) || entryId === "." || entryId === "..") {
    throw new Error(`Invalid entry ID: "${entryId}"`);
  }
  return `/api/v1/sa/grants/${encodeURIComponent(entryId)}`;
}

function isGrantBody(value: unknown): value is { entry: SaGrantEntry; grant: SaGrantResponse } {
  const body = value as { entry?: unknown; grant?: unknown } | null;
  return !!body && typeof body.entry === "object" && body.entry !== null &&
    typeof body.grant === "object" && body.grant !== null;
}

/**
 * Load the SA token and key, and return a function that fetches and decrypts
 * one granted entry's blob. Throws (never exits) so callers pick the exit.
 */
export async function createSaBlobFetcher(
  sa: ServiceAccountConfig,
  baseUrl: string,
  store: SecretStore = createSecretStore(),
): Promise<(mapping: SecretMapping) => Promise<Record<string, unknown>>> {
  const storedToken = await store.read(sa.tokenRef);
  if (storedToken === null) {
    throw new Error(`No service-account token at ${sa.tokenRef}. Run \`passwd-sso sa token set --token-ref ${sa.tokenRef}\`.`);
  }
  const token = storedToken.trim();
  if (!SA_TOKEN_RE.test(token)) {
    throw new Error(`The value at ${sa.tokenRef} is not a service-account token (sa_...).`);
  }
  const storedKey = await store.read(sa.keyRef);
  if (storedKey === null) {
    throw new Error(`No service-account key at ${sa.keyRef}. Run \`passwd-sso sa keygen --key ${sa.keyRef}\`.`);
  }
  const privateKey = await importSaPrivateKey(await parsePrivateKey(storedKey) as JsonWebKey);

  return async (mapping) => {
    const url = `${baseUrl}${grantPath(mapping.entry)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      // Never let a redirect carry the bearer token to another host.
      redirect: "error",
    }).catch(onRedirectRefused(url));
    if (!res.ok) {
      throw new Error(await describeSaGrantFetchFailure(res, mapping.entry));
    }

    const body: unknown = await res.json().catch(() => null);
    if (!isGrantBody(body)) {
      throw new Error(`The server returned a malformed grant for entry ${mapping.entry}.`);
    }
    // The blob's AAD is built from the response's own entry id, so only this
    // check stops a forged response from serving another granted entry under
    // this mapping's variable.
    if (typeof body.entry.id !== "string" || body.entry.id.toLowerCase() !== mapping.entry.toLowerCase()) {
      throw new Error(`The server answered a different entry than ${mapping.entry}.`);
    }
    if (
      mapping.team !== undefined &&
      (typeof body.entry.teamId !== "string" || body.entry.teamId.toLowerCase() !== mapping.team.toLowerCase())
    ) {
      throw new Error(`Entry ${mapping.entry} belongs to a different team than the configured 'team'.`);
    }

    let plaintext: string;
    try {
      plaintext = await openGrantedEntryBlob(body.entry, body.grant, sa.id, privateKey);
    } catch (err) {
      // Named refusals (SaGrantRefusedError) carry their code; a raw WebCrypto
      // failure says nothing useful and must not leak.
      if (err instanceof Error && err.name === "SaGrantRefusedError") throw err;
      throw new Error(`Could not open the granted entry ${mapping.entry}: the grant does not match this service-account key.`);
    }
    return parseDecryptedJson<Record<string, unknown>>(plaintext, `The granted entry ${mapping.entry}`);
  };
}
