#!/usr/bin/env node
/**
 * Generator of cli/src/__tests__/fixtures/sa-grant-vectors.json, the vectors the
 * CLI twin (cli/src/lib/crypto-sa-grant.ts) and the web implementation
 * (src/lib/crypto/crypto-sa-grant.ts) are both held to.
 *
 *   npx tsx scripts/generate-sa-grant-vectors.mjs          # write the file if absent; else sync its `reasons`
 *   npx tsx scripts/generate-sa-grant-vectors.mjs --fresh  # regenerate it with new random material
 *   npx tsx scripts/generate-sa-grant-vectors.mjs --check  # exit 1 when the file does not verify
 *
 * Uses the WEB implementation. The wrap is randomized (ephemeral key, salt,
 * IV), so an existing file is kept as the frozen vector and only verified;
 * the test suites re-derive everything from it. `reasons` is not random: it is
 * the adjudicator's reason vocabulary, which the CLI pins its own copy to
 * (the CLI job never runs the root parity test), and a plain run rewrites it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  canonicalEcPublicJwk,
  saPublicKeyFingerprint,
  wrapItemKeyForServiceAccount,
  unwrapItemKeyAsServiceAccount,
  CURRENT_SA_GRANT_WRAP_VERSION,
} from "../src/lib/crypto/crypto-sa-grant.ts";
import { buildSaGrantWrapAAD, buildTeamEntryAAD } from "../src/lib/crypto/crypto-aad.ts";
import {
  generateItemKey,
  deriveItemEncryptionKey,
  sealTeamEntryField,
  openTeamEntryField,
} from "../src/lib/crypto/crypto-team.ts";
import { hexEncode } from "../src/lib/crypto/crypto-client.ts";
import { SA_GRANT_REASON } from "../src/lib/team/sa-grant-status.ts";

const OUTPUT = fileURLToPath(
  new URL("../cli/src/__tests__/fixtures/sa-grant-vectors.json", import.meta.url),
);

const PLAINTEXT = JSON.stringify({ title: "vector", username: "svc", password: "p@ss-w0rd" });

const toHex = (bytes) => hexEncode(bytes);

const REASONS = Object.values(SA_GRANT_REASON).sort();

async function derive() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const recipientPublicKey = await canonicalEcPublicJwk(
    JSON.stringify({ kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y }),
  );

  const ctx = {
    teamId: "11111111-1111-4111-8111-111111111111",
    entryId: "22222222-2222-4222-8222-222222222222",
    serviceAccountId: "33333333-3333-4333-8333-333333333333",
    itemKeyId: "44444444-4444-4444-8444-444444444444",
    wrapVersion: CURRENT_SA_GRANT_WRAP_VERSION,
  };
  const itemKey = generateItemKey();
  const wrap = await wrapItemKeyForServiceAccount(itemKey, recipientPublicKey, ctx);

  const itemKeyVersion = 2;
  const entryKey = await deriveItemEncryptionKey(itemKey);
  const sealed = await sealTeamEntryField(PLAINTEXT, entryKey, {
    teamId: ctx.teamId,
    entryId: ctx.entryId,
    vaultType: "blob",
    itemKeyVersion,
  });

  return {
    generator: "generate-sa-grant-vectors.mjs",
    recipientPrivateJwk: {
      kty: privateJwk.kty,
      crv: privateJwk.crv,
      x: privateJwk.x,
      y: privateJwk.y,
      d: privateJwk.d,
    },
    recipientPublicKey,
    recipientFingerprint: await saPublicKeyFingerprint(recipientPublicKey),
    ctx,
    itemKey: toHex(itemKey),
    wrap,
    entry: {
      id: ctx.entryId,
      teamId: ctx.teamId,
      encryptedBlob: sealed.ciphertext,
      blobIv: sealed.iv,
      blobAuthTag: sealed.authTag,
      aadVersion: 1,
      itemKeyVersion,
      itemKeyId: ctx.itemKeyId,
    },
    plaintext: PLAINTEXT,
    reasons: REASONS,
    aad: {
      sg: toHex(buildSaGrantWrapAAD(ctx)),
      ov: toHex(buildTeamEntryAAD(ctx.teamId, ctx.entryId, "blob", itemKeyVersion)),
    },
  };
}

/** Throws unless the vectors in `v` are what the web implementation derives from them. */
async function verify(v) {
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    v.recipientPrivateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const itemKey = await unwrapItemKeyAsServiceAccount(v.wrap, privateKey, v.ctx);
  if (toHex(itemKey) !== v.itemKey) throw new Error("unwrapped ItemKey differs");
  const text = await openTeamEntryField(
    { ciphertext: v.entry.encryptedBlob, iv: v.entry.blobIv, authTag: v.entry.blobAuthTag },
    await deriveItemEncryptionKey(itemKey),
    { teamId: v.entry.teamId, entryId: v.entry.id, vaultType: "blob", itemKeyVersion: v.entry.itemKeyVersion },
  );
  if (text !== v.plaintext) throw new Error("blob plaintext differs");
  if (toHex(buildSaGrantWrapAAD(v.ctx)) !== v.aad.sg) throw new Error("SG AAD differs");
  if (
    toHex(buildTeamEntryAAD(v.entry.teamId, v.entry.id, "blob", v.entry.itemKeyVersion)) !== v.aad.ov
  ) {
    throw new Error("OV AAD differs");
  }
  if ((await saPublicKeyFingerprint(v.recipientPublicKey)) !== v.recipientFingerprint) {
    throw new Error("fingerprint differs");
  }
  if (JSON.stringify(v.reasons) !== JSON.stringify(REASONS)) throw new Error("reasons differ");
}

const args = new Set(process.argv.slice(2));
if (args.has("--check")) {
  try {
    await verify(JSON.parse(readFileSync(OUTPUT, "utf8")));
  } catch (err) {
    console.error(`sa-grant-vectors.json does not verify: ${err.message}`);
    process.exit(1);
  }
} else if (args.has("--fresh") || !existsSync(OUTPUT)) {
  const vectors = await derive();
  await verify(vectors);
  writeFileSync(OUTPUT, `${JSON.stringify(vectors, null, 2)}\n`);
} else {
  const vectors = JSON.parse(readFileSync(OUTPUT, "utf8"));
  vectors.reasons = REASONS;
  await verify(vectors);
  writeFileSync(OUTPUT, `${JSON.stringify(vectors, null, 2)}\n`);
}
