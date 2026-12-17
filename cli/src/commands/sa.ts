/**
 * `passwd-sso sa ...` — service-account key and token management for the
 * machine that runs `passwd-sso run`/`env` in service-account mode.
 *
 * Every failure is thrown (index.ts turns it into a non-zero exit); the public
 * key and fingerprint are printed only after the store has verified the write.
 */

import { canonicalEcPublicJwk, saPublicKeyFingerprint } from "../lib/crypto-sa-grant.js";
import { parsePrivateKey, type PrivateKeyJwk } from "../lib/sa-secrets.js";
import { createSecretStore, SecretStoreError, type SecretStore } from "../lib/secret-store.js";

const SA_TOKEN_RE = /^sa_\S+$/;

interface SaDeps {
  store?: SecretStore;
  readStdin?: () => Promise<string>;
}

async function readProcessStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("Pipe the token on stdin, e.g. `pbpaste | passwd-sso sa token set --token-ref <ref>`.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function describePublicKey(privateJwk: PrivateKeyJwk): Promise<{ publicJwk: string; fingerprint: string }> {
  const publicJwk = await canonicalEcPublicJwk(
    JSON.stringify({ kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y }),
  );
  return { publicJwk, fingerprint: await saPublicKeyFingerprint(publicJwk) };
}

function printPublicKey(publicJwk: string, fingerprint: string): void {
  console.log(`Public key: ${publicJwk}`);
  console.log(`Fingerprint: ${fingerprint}`);
}

export async function saKeygenCommand(
  opts: { key: string; replace?: boolean },
  deps: SaDeps = {},
): Promise<void> {
  const store = deps.store ?? createSecretStore();

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const exported = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const privateJwk: PrivateKeyJwk = {
    kty: "EC",
    crv: "P-256",
    x: exported.x as string,
    y: exported.y as string,
    d: exported.d as string,
  };
  const { publicJwk, fingerprint } = await describePublicKey(privateJwk);

  const secret = JSON.stringify(privateJwk);
  if (opts.replace) {
    await store.replace(opts.key, secret);
  } else {
    try {
      await store.create(opts.key, secret);
    } catch (err) {
      if (err instanceof SecretStoreError && err.code === "ALREADY_EXISTS") {
        throw new Error(
          `${opts.key} already holds a key; every grant for this service account is wrapped to it. ` +
            "Pass --replace to rotate it deliberately (the grants must then be refreshed after the new key is registered).",
          { cause: err },
        );
      }
      throw err;
    }
  }

  printPublicKey(publicJwk, fingerprint);
  if (opts.replace) {
    console.log(
      "Register this public key for the service account, then refresh its grants: they stay wrapped to the previous key until then.",
    );
  }
}

export async function saPubkeyCommand(opts: { key: string }, deps: SaDeps = {}): Promise<void> {
  const store = deps.store ?? createSecretStore();
  const stored = await store.read(opts.key);
  if (stored === null) {
    throw new Error(`No key at ${opts.key}. Run \`passwd-sso sa keygen --key ${opts.key}\` first.`);
  }
  const privateJwk = await parsePrivateKey(stored);
  const { publicJwk, fingerprint } = await describePublicKey(privateJwk);
  printPublicKey(publicJwk, fingerprint);
}

export async function saTokenSetCommand(opts: { tokenRef: string }, deps: SaDeps = {}): Promise<void> {
  const store = deps.store ?? createSecretStore();
  const token = (await (deps.readStdin ?? readProcessStdin)()).trim();
  if (!SA_TOKEN_RE.test(token)) {
    // Never echo the input: it may be a different secret pasted by mistake.
    throw new Error("Expected a service-account token (sa_...) on stdin.");
  }
  await store.replace(opts.tokenRef, token);
  console.log(`Token stored at ${opts.tokenRef}.`);
}
