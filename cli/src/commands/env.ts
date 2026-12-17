/**
 * `passwd-sso env` — Output vault secrets as environment variables.
 *
 * Reads .passwd-sso-env.json, fetches & decrypts entries, then outputs
 * env vars in the requested format (shell, dotenv, json).
 *
 * Requires the vault to be unlocked (encryption key in memory) OR
 * an apiKey + PSSO_PASSPHRASE env var for non-interactive mode.
 * With `serviceAccount` in the config it fetches granted entries as the service
 * account instead, never unlocking the vault or reading PSSO_PASSPHRASE.
 */

import { loadSecretsConfig, getPasswordPath, getSecretsServerUrl } from "../lib/secrets-config.js";
import { getEncryptionKey, getUserId } from "../lib/vault-state.js";
import { autoUnlockIfNeeded } from "./unlock.js";
import { getToken, getTokenServerUrl } from "../lib/api-client.js";
import { decryptData, parseDecryptedJson } from "../lib/crypto.js";
import { buildPersonalEntryAAD, VAULT_TYPE } from "../lib/crypto-aad.js";
import { describeEntryFetchFailure } from "../lib/v1-entry-failure.js";
import { BLOCKED_KEYS } from "../lib/blocked-keys.js";
import { shellQuote } from "../lib/shell-quote.js";
import * as output from "../lib/output.js";
import { onRedirectRefused } from "../lib/redirect-refusal.js";
import { createSaBlobFetcher } from "../lib/sa-secrets.js";

interface EnvOptions {
  config?: string;
  format: string;
}

export async function envCommand(opts: EnvOptions): Promise<void> {
  let config;
  try {
    config = loadSecretsConfig(opts.config);
  } catch (err) {
    output.error(err instanceof Error ? err.message : "Failed to load config.");
    process.exit(1);
  }
  const useV1 = !!config.apiKey;
  let baseUrl: string;
  try {
    baseUrl = getSecretsServerUrl();
  } catch (err) {
    output.error(err instanceof Error ? err.message : "Failed to resolve server URL.");
    process.exit(1);
  }

  let fetchGrantedBlob: Awaited<ReturnType<typeof createSaBlobFetcher>> | undefined;
  let authHeader = "";
  let encryptionKey: CryptoKey | undefined;
  let userId: string | null | undefined;

  if (config.serviceAccount) {
    try {
      fetchGrantedBlob = await createSaBlobFetcher(config.serviceAccount, baseUrl);
    } catch (err) {
      output.error(err instanceof Error ? err.message : "Failed to prepare service-account access.");
      process.exit(1);
    }
  } else {
    // Determine auth header
    if (config.apiKey) {
      authHeader = `Bearer ${config.apiKey}`;
    } else {
      const token = await getToken();
      if (!token) {
        output.error("Not logged in. Run `passwd-sso login` first, or set apiKey in config.");
        process.exit(1);
      }
      authHeader = `Bearer ${token}`;
      // A login token goes only to the server that issued it.
      baseUrl = getTokenServerUrl();
    }

    // Auto-unlock with PSSO_PASSPHRASE if needed
    if (!await autoUnlockIfNeeded()) {
      output.error("Vault is not unlocked. Run `passwd-sso unlock` first, or set PSSO_PASSPHRASE.");
      process.exit(1);
    }

    encryptionKey = getEncryptionKey()!;
    userId = getUserId();
  }

  const result: Record<string, string> = {};
  const entries = Object.entries(config.secrets);

  for (const [envName, mapping] of entries) {
    if (BLOCKED_KEYS.has(envName.toUpperCase())) {
      output.error(`Blocked: cannot output '${envName}' (security restriction)`);
      process.exit(1);
    }
    let blob: Record<string, unknown>;
    if (fetchGrantedBlob) {
      try {
        blob = await fetchGrantedBlob(mapping);
      } catch (err) {
        output.error(err instanceof Error ? err.message : `Failed to fetch entry ${mapping.entry}`);
        process.exit(1);
      }
    } else {
      const path = getPasswordPath(mapping.entry, useV1);
      const url = `${baseUrl}${path}`;

      const res = await fetch(url, {
        headers: { Authorization: authHeader },
        // Never let a redirect carry the bearer token to another host.
        redirect: "error",
      }).catch(onRedirectRefused(url));
      if (!res.ok) {
        output.error(await describeEntryFetchFailure(res, mapping.entry));
        process.exit(1);
      }

      const data = (await res.json()) as {
        encryptedBlob: { ciphertext: string; iv: string; authTag: string };
        aadVersion?: number;
        id: string;
      };

      let additionalData: Uint8Array | undefined;
      if (data.aadVersion && data.aadVersion >= 1 && userId) {
        additionalData = buildPersonalEntryAAD(userId, data.id, VAULT_TYPE.BLOB);
      }

      const decrypted = await decryptData(
        data.encryptedBlob,
        encryptionKey!,
        additionalData,
      );

      blob = parseDecryptedJson<Record<string, unknown>>(decrypted, `Entry ${mapping.entry}`);
    }

    const value = blob[mapping.field];

    if (value === undefined || value === null) {
      output.warn(`Field '${mapping.field}' not found in entry ${mapping.entry}`);
      continue;
    }

    result[envName] = String(value);
  }

  // Output
  switch (opts.format) {
    case "json":
      console.log(JSON.stringify(result, null, 2));
      break;
    case "dotenv":
      for (const [k, v] of Object.entries(result)) {
        console.log(`${k}=${shellQuote(v)}`);
      }
      break;
    case "shell":
    default:
      for (const [k, v] of Object.entries(result)) {
        console.log(`export ${k}=${shellQuote(v)}`);
      }
      break;
  }
}
