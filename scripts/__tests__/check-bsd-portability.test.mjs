/**
 * Self-test for scripts/checks/check-bsd-portability.mjs — the CI guard that
 * forbids `grep -P` and operand-less `paste -s` in shell scripts, the two
 * GNU-only spellings that broke scripts/pre-pr.sh on macOS while Linux CI
 * stayed green.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const GUARD = resolve(__dirname, "..", "checks", "check-bsd-portability.mjs");

let root;

function runGuard(extraEnv = {}) {
  const r = spawnSync("node", [GUARD], {
    encoding: "utf8",
    env: { ...process.env, BSD_PORTABILITY_ROOT: root, BSD_PORTABILITY_FIXTURE_MODE: "1", ...extraEnv },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

function writeScript(rel, body) {
  const p = join(root, "scripts", rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bsd-portability-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("check-bsd-portability — deny", () => {
  const cases = [
    ["grep -P", `x=$(grep -P '\\d+' f)`, "GREP_P"],
    ["grep with P in a cluster", `grep -oP '\\x{3040}' f`, "GREP_P"],
    ["grep --perl-regexp", `grep --perl-regexp 'a' f`, "GREP_P"],
    ["-P through a grep wrapper", `out=$(printf '%s' "$v" | grep_or_die "label with words" -P "$cls")`, "GREP_P"],
    ["paste -sd, reading stdin", `t=$(sed -E 's/x//' m | paste -sd,)`, "PASTE_NO_OPERAND"],
    ["paste -sd with a quoted delimiter", `m=$(sort -u <<<"$o" | paste -sd" ") || true`, "PASTE_NO_OPERAND"],
    ["paste -s -d , (separate value)", `cut -f1 x | paste -s -d ,`, "PASTE_NO_OPERAND"],
    ["paste --serial", `cut -f1 x | paste --serial --delimiters=,`, "PASTE_NO_OPERAND"],
    ["paste -s with only a redirection after it", `cut -f1 x | paste -sd, > out.txt`, "PASTE_NO_OPERAND"],
  ];
  for (const [name, body, code] of cases) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(`${code}: scripts/a.sh:2:`);
    });
  }

  it("scans nested directories", () => {
    writeScript("checks/lib/deep.sh", "grep -P x y");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("GREP_P: scripts/checks/lib/deep.sh:2:");
  });
});

describe("check-bsd-portability — allow", () => {
  const cases = [
    ["paste -sd, - (explicit stdin)", `t=$(sed -E 's/x//' m | paste -sd, -)`],
    ['paste -sd" " -', `m=$(sort -u <<<"$o" | paste -sd" " -) || true`],
    ["paste -s with a file operand", `paste -s -d , list.txt`],
    ["paste without -s", `paste a.txt b.txt`],
    ["grep -E / -F", `grep -qE '^a|b$' f && grep -F x f`],
    ["-P belonging to another command on the line", `d=$(cd .. && pwd -P); grep -q x f`],
    ["perl -CSD filter", `perl -CSD -ne 'print if /[\\x{3040}-\\x{309F}]/'`],
    ["a full-line comment mentioning grep -P", `# grep -P does not exist on BSD grep`],
    ["a quoted string mentioning paste -sd,", `echo "never use paste -sd, here"`],
  ];
  for (const [name, body] of cases) {
    it(`passes ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.out).toContain("check-bsd-portability: OK");
      expect(r.code).toBe(0);
    });
  }
});

describe("check-bsd-portability — refuses to report success when it examined nothing", () => {
  it("fails without a scripts/ directory", () => {
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("this check did not run");
  });

  it("fails when scripts/ holds no shell script", () => {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "x.mjs"), "grep -P\n");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("no *.sh found");
  });

  it("refuses a root override under CI without the fixture acknowledgement", () => {
    writeScript("a.sh", "true");
    const r = runGuard({ CI: "true", BSD_PORTABILITY_FIXTURE_MODE: "" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("ENV_POLLUTION_GUARD");
  });
});
