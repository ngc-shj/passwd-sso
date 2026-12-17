/**
 * createPinnedDispatcher over real TLS, for URLs whose host is an IP literal.
 *
 * external-http.test.ts mocks undici, so it cannot see what the TLS layer does
 * with the SNI and the pinned address. Here a local HTTPS server presents a
 * certificate whose subjectAltName is the IP itself, generated per run with the
 * openssl CLI (no fixture key in the repository) and trusted for this file
 * through the process's default CA list.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import { createPinnedDispatcher } from "./external-http";

interface TlsPair {
  key: Buffer;
  cert: Buffer;
}

let dir: string;

function certFor(name: string, san: string): TlsPair {
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.crt`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", `/CN=${name}`,
    "-addext", `subjectAltName=${san}`,
  ], { stdio: "ignore" });
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

/** GET `https://<urlHost>:<port>/` through a dispatcher pinned to the address resolveAndValidateIps would return. */
async function fetchPinned(bind: string, urlHost: string, pinned: string, pair: TlsPair): Promise<string> {
  const server = https.createServer(pair, (_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, bind, resolve));
  const url = `https://${urlHost}:${(server.address() as AddressInfo).port}/`;
  const dispatcher = createPinnedDispatcher(new URL(url).hostname, [pinned]);
  try {
    const res = await fetch(url, {
      // @ts-expect-error -- Node.js fetch supports undici dispatcher
      dispatcher,
    });
    return `${res.status} ${await res.text()}`;
  } catch (err) {
    const cause = (err as { cause?: { code?: string } }).cause;
    return `error ${cause?.code ?? String(err)}`;
  } finally {
    await dispatcher.destroy();
    server.close();
  }
}

describe("createPinnedDispatcher over TLS with an IP-literal host", () => {
  let v4: TlsPair;
  let v6: TlsPair;
  let v4Only: TlsPair;
  let defaultCa: string[];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "psso-pinned-tls-"));
    v4 = certFor("v4", "IP:127.0.0.1");
    v6 = certFor("v6", "IP:::1");
    v4Only = certFor("v4only", "IP:127.0.0.1");
    defaultCa = tls.getCACertificates("default");
    tls.setDefaultCACertificates([...defaultCa, v4.cert.toString(), v6.cert.toString(), v4Only.cert.toString()]);
  });

  afterAll(() => {
    tls.setDefaultCACertificates(defaultCa);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reaches an IPv6-literal URL whose certificate names that IP", async () => {
    expect(await fetchPinned("::1", "[::1]", "::1", v6)).toBe("200 ok");
  });

  it("reaches an IPv4-literal URL whose certificate names that IP", async () => {
    expect(await fetchPinned("127.0.0.1", "127.0.0.1", "127.0.0.1", v4)).toBe("200 ok");
  });

  it("still refuses a certificate that does not name the IP", async () => {
    expect(await fetchPinned("::1", "[::1]", "::1", v4Only)).toBe("error ERR_TLS_CERT_ALTNAME_INVALID");
  });
});
