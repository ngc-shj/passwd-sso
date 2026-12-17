/**
 * `passwd-sso list` — List vault entries (decrypted overview).
 */

import { apiRequest } from "../lib/api-client.js";
import { getEncryptionKey, getUserId } from "../lib/vault-state.js";
import { decryptData, parseDecryptedJson } from "../lib/crypto.js";
import { buildPersonalEntryAAD, VAULT_TYPE } from "../lib/crypto-aad.js";
import * as output from "../lib/output.js";
import { CLI_API_PATH } from "../lib/api-paths.js";

interface PasswordEntry {
  id: string;
  encryptedOverview: {
    ciphertext: string;
    iv: string;
    authTag: string;
  };
  aadVersion: number;
  entryType: string;
  createdAt: string;
  updatedAt: string;
}

interface Overview {
  title?: string;
  username?: string;
  urlHost?: string;
}

export async function listCommand(options: { json?: boolean }): Promise<void> {
  const key = getEncryptionKey();
  if (!key) {
    output.error("Vault is locked. Run `unlock` first.");
    return;
  }

  const userId = getUserId();

  const res = await apiRequest<PasswordEntry[]>(CLI_API_PATH.PASSWORDS);
  if (!res.ok) {
    output.error(`Failed to fetch entries: ${res.status}`);
    return;
  }

  const entries = res.data;
  if (!Array.isArray(entries) || entries.length === 0) {
    output.info("No entries found.");
    return;
  }

  const decrypted: Array<{ id: string; title: string; username: string; url: string; type: string }> = [];

  for (const entry of entries) {
    try {
      const aad = entry.aadVersion >= 1 && userId
        ? buildPersonalEntryAAD(userId, entry.id, VAULT_TYPE.OVERVIEW)
        : undefined;
      const plaintext = await decryptData(
        entry.encryptedOverview,
        key,
        aad,
      );
      const overview = parseDecryptedJson<Overview>(plaintext, "The entry overview");
      decrypted.push({
        id: entry.id,
        title: overview.title ?? "(untitled)",
        username: overview.username ?? "",
        url: overview.urlHost ?? "",
        type: entry.entryType ?? "LOGIN",
      });
    } catch {
      decrypted.push({
        id: entry.id,
        title: "(decryption failed)",
        username: "",
        url: "",
        type: entry.entryType ?? "?",
      });
    }
  }

  if (options.json) {
    output.json(decrypted);
  } else {
    output.table(
      ["ID", "Type", "Title", "Username", "URL"],
      decrypted.map((d) => [
        d.id,
        d.type,
        d.title,
        d.username,
        d.url,
      ]),
    );
    output.info(`${decrypted.length} entries`);
  }
}
