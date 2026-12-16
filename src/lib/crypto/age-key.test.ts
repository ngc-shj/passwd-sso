import { describe, it, expect, vi, afterEach } from "vitest";
import { bech32 } from "@scure/base";
import { parseAgeSecretKey, isAgeSecretKeyText, containsAgeSecretKeyText } from "./age-key";
import { AGE_PQ_RECIPIENT } from "@/__tests__/fixtures/age-pq-recipient";

// Throwaway test keys, never used for real data.
// Classic: age-keygen -pq=false ; public key via: age-keygen -y <identity-file>
const SECRET = "AGE-SECRET-KEY-1H2WWZVVYC944R7AZ4KPFM7578KJL4J7CHMFHWP6PQ9F3RY3XMNLQ9TPHYF";
const PUBLIC = "age1nvmpye8eh393mae5ccfc4ks2yt0ghvress0sf9eg36h4g3urq57q8a6psq";
// Post-quantum: age-keygen (v1.4.0 default); its recipient is AGE_PQ_RECIPIENT
const PQ_SECRET = "AGE-SECRET-KEY-PQ-1JPALGTKJXKNP0FWKYMAV4CVJLD9GWJYTNYKLJG6ZYWL6E6LWDXPSFARVWA";

function encode(hrp: string, bytes: Uint8Array): string {
  return bech32.encode(hrp, bech32.toWords(bytes)).toUpperCase();
}

function withBrokenChecksum(key: string): string {
  return key.slice(0, -1) + (key.endsWith("Q") ? "P" : "Q");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseAgeSecretKey", () => {
  it("derives the same public key as age-keygen -y", async () => {
    expect(await parseAgeSecretKey(SECRET)).toEqual({ publicKey: PUBLIC });
  });

  it("accepts surrounding whitespace and a trailing CRLF", async () => {
    expect(await parseAgeSecretKey(`  ${SECRET}\r\n`)).toEqual({ publicKey: PUBLIC });
  });

  it("accepts the identity file age-keygen writes, comment lines and all", async () => {
    const file = `# created: 2026-01-01T00:00:00Z\r\n# public key: ${PUBLIC}\r\n\r\n${SECRET}\r\n`;
    expect(await parseAgeSecretKey(file)).toEqual({ publicKey: PUBLIC });
  });

  it("treats an indented # line as a comment", async () => {
    expect(await parseAgeSecretKey(`\t# public key: ${PUBLIC}\n${SECRET}`)).toEqual({ publicKey: PUBLIC });
  });

  it("returns null for two identity lines", async () => {
    expect(await parseAgeSecretKey(`${SECRET}\n${SECRET}`)).toBeNull();
  });

  it("derives the same post-quantum recipient as age-keygen -y", async () => {
    expect(await parseAgeSecretKey(PQ_SECRET)).toEqual({ publicKey: AGE_PQ_RECIPIENT });
  });

  it("derives the post-quantum recipient from a whole identity file, not its comment", async () => {
    const file = `# created: 2026-01-01T00:00:00Z\n# public key: ${PUBLIC}\n${PQ_SECRET}\n`;
    expect(await parseAgeSecretKey(file)).toEqual({ publicKey: AGE_PQ_RECIPIENT });
  });

  it("returns null when the checksum is wrong", async () => {
    const broken = withBrokenChecksum(SECRET);
    expect(broken).toHaveLength(SECRET.length);
    expect(await parseAgeSecretKey(broken)).toBeNull();
  });

  it("returns null when a post-quantum key's checksum is wrong", async () => {
    expect(await parseAgeSecretKey(withBrokenChecksum(PQ_SECRET))).toBeNull();
  });

  it("returns null for a lowercase prefix", async () => {
    expect(await parseAgeSecretKey(SECRET.toLowerCase())).toBeNull();
  });

  it("returns null for mixed case", async () => {
    const mixed = SECRET.slice(0, 20) + SECRET.slice(20).toLowerCase();
    expect(await parseAgeSecretKey(mixed)).toBeNull();
  });

  it("returns null for a truncated key", async () => {
    expect(await parseAgeSecretKey(SECRET.slice(0, -1))).toBeNull();
    expect(await parseAgeSecretKey(PQ_SECRET.slice(0, -1))).toBeNull();
  });

  it("returns null for a checksum-valid key that encodes 33 bytes", async () => {
    const forged = encode("age-secret-key-", new Uint8Array(33));
    expect(forged).toHaveLength(75);
    expect(await parseAgeSecretKey(forged)).toBeNull();
  });

  it("returns null for a checksum-valid key that encodes 31 bytes", async () => {
    const forged = encode("age-secret-key-", new Uint8Array(31));
    expect(await parseAgeSecretKey(forged)).toBeNull();
  });

  it("returns null for a checksum-valid string whose bech32 HRP is not age-secret-key-", async () => {
    // The separator is the last "1", so this HRP is "age-secret-key-1q" while the
    // text still starts with AGE-SECRET-KEY-1 and is 74 characters long.
    const forged = encode("age-secret-key-1q", new Uint8Array(31));
    expect(forged.startsWith("AGE-SECRET-KEY-1")).toBe(true);
    expect(forged).toHaveLength(74);
    expect(await parseAgeSecretKey(forged)).toBeNull();
  });

  it("returns null when the input has an internal space", async () => {
    expect(await parseAgeSecretKey(`${SECRET.slice(0, 30)} ${SECRET.slice(31)}`)).toBeNull();
  });

  it("returns null for non-zero padding bits", async () => {
    // 32 bytes = 256 bits = 51 words + 1 bit; the 52nd word carries 4 pad bits
    const words = bech32.toWords(new Uint8Array(32));
    words[words.length - 1] |= 1;
    const forged = bech32.encode("age-secret-key-", words).toUpperCase();
    expect(forged).toHaveLength(74);
    expect(await parseAgeSecretKey(forged)).toBeNull();
  });

  it("does not call console.* on malformed parses, including library failures", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const words = bech32.toWords(new Uint8Array(32));
    words[words.length - 1] |= 1;
    const badPadding = bech32.encode("age-secret-key-", words).toUpperCase();
    for (const input of [SECRET.slice(0, -1), withBrokenChecksum(SECRET), badPadding]) {
      expect(await parseAgeSecretKey(input)).toBeNull();
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("does not include the input secret in the return value", async () => {
    for (const input of [SECRET, PQ_SECRET, withBrokenChecksum(SECRET)]) {
      const serialized = JSON.stringify(await parseAgeSecretKey(input));
      expect(serialized).not.toContain(input.slice(16, 40));
      expect(serialized.toUpperCase()).not.toContain(input.slice(20, 40));
    }
  });
});

describe("isAgeSecretKeyText", () => {
  it("is true for a single-line key with surrounding whitespace", () => {
    expect(isAgeSecretKeyText(`\n  ${SECRET}\r\n`)).toBe(true);
  });

  it("is true for a post-quantum key", () => {
    expect(isAgeSecretKeyText(PQ_SECRET)).toBe(true);
  });

  it("is false for a lowercase prefix", () => {
    expect(isAgeSecretKeyText(SECRET.toLowerCase())).toBe(false);
  });

  it("is true for an age-keygen file with comment and blank lines", () => {
    expect(isAgeSecretKeyText(`# created: now\n# public key: ${PUBLIC}\n\n${PQ_SECRET}\n`)).toBe(true);
  });

  it("is true when the comment lines are indented", () => {
    expect(isAgeSecretKeyText(`  # created: now\n  ${SECRET}\n`)).toBe(true);
  });

  it("is false when a non-comment line follows the key", () => {
    expect(isAgeSecretKeyText(`${SECRET}\nextra`)).toBe(false);
  });

  it("is false for a comment line alone", () => {
    expect(isAgeSecretKeyText(`# ${SECRET}`)).toBe(false);
  });

  it("is false for an OpenSSH key", () => {
    expect(isAgeSecretKeyText("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(false);
  });
});

describe("containsAgeSecretKeyText", () => {
  it.each([
    ["a classic key", SECRET],
    ["a post-quantum key", PQ_SECRET],
    ["a key in lowercase", SECRET.toLowerCase()],
    ["a key inside surrounding text", `# public key: ${PUBLIC}\n${PQ_SECRET}`],
  ])("finds %s", (_case, text) => {
    expect(containsAgeSecretKeyText(text)).toBe(true);
  });

  it("does not flag an age recipient", () => {
    expect(containsAgeSecretKeyText(PUBLIC)).toBe(false);
  });
});
