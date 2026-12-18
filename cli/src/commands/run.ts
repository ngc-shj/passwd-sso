/**
 * `passwd-sso run` — Inject vault secrets into a command's environment.
 *
 * Uses child_process.spawn (NOT shell) for security.
 * Blocks certain dangerous env var names from being overwritten.
 */

import { spawn } from "node:child_process";
import { loadSecretsConfig, getPasswordPath, getSecretsServerUrl } from "../lib/secrets-config.js";
import { getEncryptionKey, getUserId } from "../lib/vault-state.js";
import { autoUnlockIfNeeded } from "./unlock.js";
import { getToken, getTokenServerUrl } from "../lib/api-client.js";
import { decryptData, parseDecryptedJson } from "../lib/crypto.js";
import { buildPersonalEntryAAD, VAULT_TYPE } from "../lib/crypto-aad.js";
import { describeEntryFetchFailure } from "../lib/v1-entry-failure.js";
import * as output from "../lib/output.js";

import { BLOCKED_KEYS } from "../lib/blocked-keys.js";
import { onRedirectRefused } from "../lib/redirect-refusal.js";
import { createSaBlobFetcher, SA_TOKEN_ENV } from "../lib/sa-secrets.js";

interface RunOptions {
  config?: string;
  command: string[];
}

export async function runCommand(opts: RunOptions): Promise<void> {
  if (opts.command.length === 0) {
    output.error("No command specified. Usage: passwd-sso run -- <command>");
    process.exit(1);
  }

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

  // Service-account mode never touches the vault or PSSO_PASSPHRASE.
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

    if (!await autoUnlockIfNeeded()) {
      output.error("Vault is not unlocked. Run `passwd-sso unlock` first, or set PSSO_PASSPHRASE.");
      process.exit(1);
    }

    encryptionKey = getEncryptionKey()!;
    userId = getUserId();
  }

  // Resolve secrets
  const secretEnv: Record<string, string> = {};
  const entries = Object.entries(config.secrets);

  for (const [envName, mapping] of entries) {
    // Block dangerous keys
    if (BLOCKED_KEYS.has(envName.toUpperCase())) {
      output.error(`Blocked: cannot inject '${envName}' (security restriction)`);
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
      output.error(`Field '${mapping.field}' not found in entry ${mapping.entry}`);
      process.exit(1);
    }

    secretEnv[envName] = String(value);
  }

  // Execute command with injected env vars (shell-free)
  // Strip PSSO_ credentials from parent env to prevent leakage to child (CWE-214)
  const { PSSO_PASSPHRASE: _pass, PSSO_API_KEY: _key, [SA_TOKEN_ENV]: _saToken, ...safeParentEnv } = process.env;
  const [cmd, ...args] = opts.command;
  const child = spawn(cmd, args, {
    env: { ...safeParentEnv, ...secretEnv },
    stdio: "inherit",
  });

  child.on("exit", (code: number | null) => {
    process.exit(code ?? 1);
  });

  child.on("error", (err: Error) => {
    output.error(`Failed to execute: ${err.message}`);
    process.exit(1);
  });
}
