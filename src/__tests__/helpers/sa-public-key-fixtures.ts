import { canonicalEcPublicJwk, saPublicKeyFingerprint } from "@/lib/crypto/crypto-sa-grant";

/** A fresh P-256 public key as the canonical JWK string, with its fingerprint. */
export async function makeSaPublicKey(): Promise<{ jwk: string; fingerprint: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const jwk = await canonicalEcPublicJwk(
    JSON.stringify({ crv: exported.crv, kty: exported.kty, x: exported.x, y: exported.y }),
  );
  return { jwk, fingerprint: await saPublicKeyFingerprint(jwk) };
}
