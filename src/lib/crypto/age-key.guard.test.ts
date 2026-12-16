import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../../..");

function findForbiddenMatches(source: string, pattern: RegExp): string[] {
  const stateless = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  return source
    .split("\n")
    .flatMap((line, index) => (stateless.test(line) ? [`${index + 1}: ${line.trim()}`] : []));
}

function listSources(dir: string, extensions: readonly string[]): string[] {
  const absolute = path.join(REPO_ROOT, dir);
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => extensions.some((ext) => file.endsWith(ext)))
    .filter((file) => !/\.test\./.test(path.basename(file)))
    .filter((file) => !file.includes(`${path.sep}node_modules${path.sep}`))
    .map((file) => path.relative(REPO_ROOT, file).split(path.sep).join("/"));
}

const ALL_SOURCES = [
  ...listSources("src", [".ts", ".tsx"]),
  ...listSources("cli/src", [".ts"]),
];

const AGE_KEY_FILE = "src/lib/crypto/age-key.ts";
const PERSONAL_FORM_FILE = "src/components/passwords/personal/personal-ssh-key-form.tsx";
const CLI_AGENT_FILE = "cli/src/commands/agent.ts";
const PASSWORD_EXPORT_FILE = "src/components/passwords/export/password-export.tsx";
const TEAM_EXPORT_FILE = "src/components/team/management/team-export.tsx";
const EXPORT_FORMAT_FILE = "src/lib/format/export-format-common.ts";

interface ForbiddenRule {
  name: string;
  pattern: RegExp;
  appliesTo: (file: string) => boolean;
  // Narrows the scanned text, for rules about one block of a file.
  extract?: (source: string) => string;
}

// The login branch legitimately reads e.password, so the SSH rule scans only the sshKey
// object. A missing block throws rather than scanning nothing, so a reformat cannot turn
// the rule into a silent pass.
function sshKeyBlock(source: string): string {
  const start = source.search(/sshKey:\s*\{/);
  if (start === -1) throw new Error("sshKey block not found in the export formatter");
  const end = source.indexOf("},", start);
  if (end === -1) throw new Error("sshKey block has no end in the export formatter");
  return source.slice(start, end);
}

// Comment lines may name a forbidden call (csp-builder.ts explains why 'unsafe-eval' is
// absent); code lines may not.
function codeLines(source: string): string {
  return source
    .split("\n")
    .map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? "" : line))
    .join("\n");
}

const HARDCODED_AGE_SECRET = /age-secret-key-(pq-)?1[a-z0-9]{10,}/i;

const RULES: ForbiddenRule[] = [
  {
    name: "no console on the age path",
    pattern: /console\./,
    appliesTo: (f) => f === AGE_KEY_FILE || f === PERSONAL_FORM_FILE,
  },
  {
    name: "no secret persistence outside the encrypted blob",
    pattern: /(localStorage|sessionStorage|indexedDB)/,
    appliesTo: (f) => f === AGE_KEY_FILE || f === PERSONAL_FORM_FILE,
  },
  {
    name: "the age secret prefix belongs to the parser and the CLI guard",
    pattern: /AGE-SECRET-KEY/,
    appliesTo: (f) => ![AGE_KEY_FILE, CLI_AGENT_FILE].includes(f),
  },
  {
    name: "no hardcoded age secret keys",
    pattern: HARDCODED_AGE_SECRET,
    appliesTo: () => true,
  },
  {
    name: "the age keyType check lives where it is enforced or detected",
    pattern: /keyType\s*(===|!==|==)\s*["']age["']/,
    appliesTo: (f) =>
      ![CLI_AGENT_FILE, AGE_KEY_FILE, PASSWORD_EXPORT_FILE, TEAM_EXPORT_FILE].includes(f),
  },
  {
    name: "the SSH private key export comes from privateKey",
    pattern: /\be\.password\b/,
    appliesTo: (f) => f === EXPORT_FORMAT_FILE,
    extract: sshKeyBlock,
  },
  {
    name: "no dynamic code evaluation",
    pattern: /eval\(|new Function\(/,
    appliesTo: () => true,
    extract: codeLines,
  },
];

describe("age key source-scan guard", () => {
  it("enumerates the expected source trees", () => {
    expect(ALL_SOURCES).toContain(AGE_KEY_FILE);
    expect(ALL_SOURCES).toContain(CLI_AGENT_FILE);
    expect(ALL_SOURCES).toContain(PERSONAL_FORM_FILE);
    expect(ALL_SOURCES.some((f) => f.endsWith(".test.ts"))).toBe(false);
  });

  for (const rule of RULES) {
    it(`finds no match: ${rule.name}`, () => {
      expect(ALL_SOURCES.filter(rule.appliesTo)).not.toEqual([]);
      const hits = ALL_SOURCES.filter(rule.appliesTo).flatMap((file) =>
        findForbiddenMatches(
          (rule.extract ?? ((source: string) => source))(
            readFileSync(path.join(REPO_ROOT, file), "utf8"),
          ),
          rule.pattern,
        ).map((hit) => `${file}:${hit}`),
      );
      expect(hits).toEqual([]);
    });
  }

  it("flags a planted forbidden line in memory", () => {
    const planted = ["const ok = 1;", "console.log(secret);"].join("\n");
    expect(findForbiddenMatches(planted, /console\./)).toEqual(["2: console.log(secret);"]);
    expect(findForbiddenMatches("const ok = 1;", /console\./)).toEqual([]);
  });

  it("flags a planted e.password read inside the sshKey block", () => {
    const planted = "sshKey: {\n  privateKey: e.password,\n},\npassword: e.password,";
    expect(findForbiddenMatches(sshKeyBlock(planted), /\be\.password\b/)).toHaveLength(1);
  });

  it("throws instead of scanning nothing when the sshKey block is missing", () => {
    expect(() => sshKeyBlock("const x = { sshKeys: [] };")).toThrow();
  });

  it("flags a planted eval call but not one named in a comment", () => {
    const planted = "// eval() is not allowed\nconst f = eval(code);";
    expect(findForbiddenMatches(codeLines(planted), /eval\(/)).toEqual(["2: const f = eval(code);"]);
  });

  it.each([
    ["classic", 'const k = "AGE-SECRET-KEY-1ABCDEFGHIJKLMN";'],
    ["post-quantum", 'const k = "AGE-SECRET-KEY-PQ-1ABCDEFGHIJKLMN";'],
    ["lowercase", 'const k = "age-secret-key-1abcdefghijklmn";'],
  ])("flags a planted hardcoded %s age secret key in memory", (_variant, planted) => {
    expect(findForbiddenMatches(planted, HARDCODED_AGE_SECRET)).toHaveLength(1);
  });

  it("keeps the CLI guard's marker a prefix of every age identity form the parser accepts", () => {
    // The CLI cannot import age-key.ts, so its literal is a copy; this ties the two.
    const agent = readFileSync(path.join(REPO_ROOT, CLI_AGENT_FILE), "utf8");
    const cliMarkers = [...agent.matchAll(/toUpperCase\(\)\.includes\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(cliMarkers).toHaveLength(1);
    const parser = readFileSync(path.join(REPO_ROOT, AGE_KEY_FILE), "utf8");
    const prefixes = [...parser.matchAll(/prefix: "([^"]+)"/g)].map((m) => m[1]);
    expect(prefixes.length).toBeGreaterThanOrEqual(2);
    for (const prefix of prefixes) expect(prefix.startsWith(cliMarkers[0])).toBe(true);
    // The form's mis-paste check uses the parser's marker; it must match the CLI's.
    expect(parser).toContain(`AGE_SECRET_KEY_MARKER = "${cliMarkers[0]}"`);
  });
});
