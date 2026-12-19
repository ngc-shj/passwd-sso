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
    ["paste --serial --delimiters with a separate value", `cut -f1 x | paste --serial --delimiters ,`, "PASTE_NO_OPERAND"],
    ["paste -d without -s (BSD needs an operand either way)", `cut -f1 x | paste -d,`, "PASTE_NO_OPERAND"],
    ["a path-qualified paste", `cut -f1 x | /usr/bin/paste -sd,`, "PASTE_NO_OPERAND"],
    ["paste followed by a pipe", `cut -f1 x | paste -sd, | tr -d ' '`, "PASTE_NO_OPERAND"],
    ["paste followed by ;", `cut -f1 x | paste -sd,; echo done`, "PASTE_NO_OPERAND"],
    ["paste followed by &&", `cut -f1 x | paste -sd, && echo done`, "PASTE_NO_OPERAND"],
    ["paste inside a double-quoted $( )", `list="$(printf '%s\\n' a b | paste -sd,)"`, "PASTE_NO_OPERAND"],
    ["grep -P in backticks", "x=`grep -P a f`", "GREP_P"],
    ["grep -P inside a double-quoted $( )", `out="$(grep -oP '\\d+' file)"`, "GREP_P"],
    ["grep -P in backticks inside double quotes", 'out2="`grep -P x f`"', "GREP_P"],
    ["a path-qualified grep -P", `/usr/bin/grep -P x f`, "GREP_P"],
    ["grep -P after a word with # inside it", `echo a#b; grep -P x f`, "GREP_P"],
    ["grep -P with -e taking the next word", `grep -e x -P f`, "GREP_P"],
    ["grep -P with -e's value in its cluster", `grep -ex -P f`, "GREP_P"],
    ["grep and -P separated by tabs", "grep\t-P x f", "GREP_P"],
    ["a backslash-escaped grep", `\\grep -P x f`, "GREP_P"],
    ["-P after a double-quoted $( ) argument", `grep -o "$(cat pat)" -P f`, "GREP_P"],
    ["-P after an unquoted $( ) argument", `grep $(cat pat) -P f`, "GREP_P"],
    ["paste with only an fd redirection after it", `cut -f1 x | paste -sd, 2>/dev/null`, "PASTE_NO_OPERAND"],
  ];
  for (const [name, body, code] of cases) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(`${code}: scripts/a.sh:2:`);
    });
  }

  it("joins a backslash-continued grep -P and reports its first line", () => {
    writeScript("a.sh", "grep -o \\\n  -P 'x' file");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("GREP_P: scripts/a.sh:2:");
  });

  it("joins a backslash-continued paste whose next line is a pipe", () => {
    writeScript("a.sh", "t=$(cut -f1 x | paste -sd, \\\n  | tr -d ' ')");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("PASTE_NO_OPERAND: scripts/a.sh:2:");
  });

  it("reports the line a command starts on after a multi-line quoted string", () => {
    writeScript("a.sh", "msg='one\ntwo'\ngrep -P x f");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("GREP_P: scripts/a.sh:4:");
  });

  it("resumes after a heredoc body and reports the right line", () => {
    writeScript("a.sh", "cat <<'EOF'\nbody\nEOF\ngrep -P x f");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("GREP_P: scripts/a.sh:5:");
  });

  it("does not end a << body at a tab-indented delimiter", () => {
    writeScript("a.sh", "cat <<EOF\n\tEOF\nEOF\ngrep -P x f");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("GREP_P: scripts/a.sh:5:");
  });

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
    ["an escaped quote inside a double-quoted string", `echo "a \\" grep -P x"`],
    ["double-quoted text after a $( ) inside the quotes", `x="$(date) and paste -sd, | here"`],
    ["double-quoted text after backticks inside the quotes", 'x="`date` and paste -sd, | here"'],
    ["a -P on the next command after ;", `grep -q x f; pwd -P`],
    ["paste reading a process substitution", `paste -sd, <(printf 'a\\nb\\n')`],
    ["-P as grep's pattern after --", `grep -- -P file`],
    ["-P as the value of grep -e", `grep -e -P file`],
    ["paste --serial --delimiters , with a file", `paste --serial --delimiters , list.txt`],
    ["paste -d with a quoted value and a file", `paste -d' ' a.txt`],
    ["paste -sd with an empty separate value and -", `paste -sd '' -`],
    ["-P as the value of grep --regexp", `grep --regexp -P f`],
    ["another long option before a file", `paste --zero-terminated a.txt`],
    ["paste - reading a here-string", `paste -sd, - <<<"$x"`],
    ["grep -P inside a heredoc body", "cat <<'EOF'\ngrep -P x f\nEOF"],
    ["grep -P inside a <<- body with a tab-indented delimiter", "cat <<-EOF\n\tgrep -P x f\n\tEOF"],
    ["paste -sd, inside a multi-line quoted string", `echo "first\nx | paste -sd, ; y"`],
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

describe("check-bsd-portability — round 4: the scan keeps its place", () => {
  // [name, body, expected marker] — each offender sits after the construct,
  // so a scan that loses its place there reports OK instead.
  const deny = [
    ["grep -P after an arithmetic shift", "x=$(( 1 << 2 ))\ngrep -P x f", "GREP_P: scripts/a.sh:3:"],
    ["grep -P after an unspaced arithmetic shift", "x=$((1<<2))\ngrep -P x f", "GREP_P: scripts/a.sh:3:"],
    ["grep -P after an arithmetic command with <<=", "(( n <<= 1 ))\ngrep -P x f", "GREP_P: scripts/a.sh:3:"],
    ["grep -P after a quoted arithmetic shift", 'y="$((1<<2))"\ngrep -P x f', "GREP_P: scripts/a.sh:3:"],
    ["grep -P after ANSI-C quoting with an escaped quote", "echo $'it\\'s'\ngrep -P x f", "GREP_P: scripts/a.sh:3:"],
    ["grep -P run by a $( ) in an unquoted heredoc body", "cat <<EOF\n$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:3:"],
    ["paste run by backticks in an unquoted heredoc body", "cat <<EOF\n`cut -f1 x | paste -sd,`\nEOF", "PASTE_NO_OPERAND: scripts/a.sh:3:"],
    ["grep -P after a <<- body that ends at its tab-indented delimiter", "cat <<-EOF\n\tbody\n\tEOF\ngrep -P x f", "GREP_P: scripts/a.sh:5:"],
    ["grep -P after a <<\\EOF body", "cat <<\\EOF\nbody\nEOF\ngrep -P x f", "GREP_P: scripts/a.sh:5:"],
    ["-P after a backtick value glued to -e", "grep -e`cat p` -P f", "GREP_P: scripts/a.sh:2:"],
    ["-P after a backtick argument of -e", "grep -e `cat p` -P f", "GREP_P: scripts/a.sh:2:"],
    ["grep -P after a multi-line double-quoted string", 'msg="one\ntwo"\ngrep -P x f', "GREP_P: scripts/a.sh:4:"],
    ["grep -P after a backslash-newline inside double quotes", 'msg="one\\\ntwo"\ngrep -P x f', "GREP_P: scripts/a.sh:4:"],
    ["grep -P after an unquoted backslash-newline", "echo a \\\n b\ngrep -P x f", "GREP_P: scripts/a.sh:4:"],
    ["a grep whose substitution argument spans lines, at its first line", 'grep -o "$(\ncat p)" -P f', "GREP_P: scripts/a.sh:2:"],
    ["a quote that never closes", 'echo "open\ngrep -P x f', "SCAN_LOST: scripts/a.sh:2:"],
    ["a heredoc that never ends", "cat <<EOF\nbody", "SCAN_LOST: scripts/a.sh:2:"],
    ["a substitution that never closes", "x=$(echo a\ny=1", "SCAN_LOST: scripts/a.sh:2:"],
  ];
  for (const [name, body, marker] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
    });
  }

  const allow = [
    ["grep -P in a << body that a tab-indented EOF does not end", "cat <<EOF\n\tEOF\ngrep -P x f\nEOF"],
    ["grep -P in a body whose delimiter follows a space", "cat << EOF\ngrep -P x f\nEOF"],
    ["grep -P in the second of two heredocs on one line", "cat <<A <<B\na\nA\ngrep -P x f\nB"],
    ["a substitution glued to paste -sd's value", "paste -sd$(printf ,) f"],
    ["a $( ) in a quoted heredoc body (not run)", "cat <<'EOF'\n$(grep -P a f)\nEOF"],
    ["a $( ) in a backslash-quoted heredoc body (not run)", "cat <<\\EOF\n$(grep -P a f)\nEOF"],
    ["an escaped $( ) in an unquoted heredoc body (not run)", "cat <<EOF\n\\$(grep -P a f)\nEOF"],
    ["a double quote in an unquoted heredoc body", 'cat <<EOF\nsay "hi" and \\"x\nEOF\necho ok'],
  ];
  for (const [name, body] of allow) {
    it(`passes ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.out).toContain("check-bsd-portability: OK");
      expect(r.code).toBe(0);
    });
  }
});

describe("check-bsd-portability — scope", () => {
  it("scans only scripts/", () => {
    writeScript("ok.sh", "true");
    writeFileSync(join(root, "x.sh"), "grep -P x f\n");
    const r = runGuard();
    expect(r.out).toContain("check-bsd-portability: OK (1 shell scripts)");
    expect(r.code).toBe(0);
  });

  it("skips node_modules under scripts/", () => {
    writeScript("ok.sh", "true");
    writeScript("node_modules/dep/bad.sh", "grep -P x f");
    const r = runGuard();
    expect(r.out).toContain("check-bsd-portability: OK (1 shell scripts)");
    expect(r.code).toBe(0);
  });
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
