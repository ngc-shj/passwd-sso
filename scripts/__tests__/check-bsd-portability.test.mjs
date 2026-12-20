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

describe("check-bsd-portability — round 5: quoting the way the shell reads it", () => {
  // [name, body, expected marker, marker that must be absent]
  const deny = [
    ["grep -P after a body line ending in an escaped backslash and a quote", 'cat <<EOF\nC:\\\\"\nEOF\ngrep -P x f', "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["grep -P after a body ending in an escaped backslash", "cat <<EOF\nend\\\\\nEOF\ngrep -P x f", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["a body $( ) between escaped backslashes and apostrophes", "cat <<EOF\n\\\\\" ' $(grep -P x f) ' \\\\\"\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a body $( ) whose double quotes hold apostrophes", "cat <<EOF\n$(echo \"it's\"; grep -P x f; echo \"don't\")\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a body $( ) after an apostrophe in the body text", "cat <<EOF\nit's\n$(grep -P x f)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a body $( ) after an escaped backslash", "cat <<EOF\n\\\\$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a body $( ) joined across a backslash-newline", "cat <<EOF\n$(grep \\\n-P a f)\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a body $( ) on the body's second line", "cat <<EOF\nline\n$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a substitution followed by '\\'", "echo $(pwd)'\\'\ngrep -P x f\necho $(pwd)'\\'", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a quoted $ followed by '\\'", "echo \"a$\"'\\'\ngrep -P x f\necho \"a$\"'\\'", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after \\$ followed by '\\'", "echo \\$'\\' ; grep -P x f # '", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after $$ followed by '\\'", "echo $$'a\\'\ngrep -P x f\n# it's", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after $$$'…' (ANSI-C after $$)", "echo $$$'a\\'b'\ngrep -P x f", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after an ANSI-C string spanning lines", "echo $'a\nb'\ngrep -P x f", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after an ANSI-C backslash-newline", "echo $'a\\\nb'\ngrep -P x f", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after ${v//(/x}", "echo ${v//(/x}\ngrep -P x f", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after ${#v}", "echo ${#v} ; grep -P x f", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P in a $( ) inside ${ }", "echo ${v:-$(grep -P x f)}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["-P after a ${ } argument", "grep ${v} -P f", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a heredoc in a $( ) inside arithmetic", "x=$(( $(cat <<EOF\nit's\nEOF\ngrep -P x f\necho it\\'s\n) ))", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["a heredoc in a quoted $( ) inside arithmetic", "x=$(( \"$(cat <<EOF\nit's\nEOF\ngrep -P x f\necho it\\'s\n)\" ))", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["grep -P after a ${ } spanning lines", "echo ${v:-a\nb}\ngrep -P x f", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a heredoc in backticks inside arithmetic", "x=$(( `cat <<EOF\nit's\nEOF\n` ))\ngrep -P x f", "GREP_P: scripts/a.sh:6:", "SCAN_LOST"],
    ["grep -P after nested arithmetic parentheses", "x=$(( (1<<2) + 1 ))\ngrep -P x f", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after quoted nested arithmetic parentheses", 'x="$(( (1<<2) ))"\ngrep -P x f', "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    // Where the scan lost its place: the first loss, at the line it began.
    ["a quote opened before a substitution, at its own line", "echo \"a\n$(echo 'x')\nc", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["the innermost unclosed substitution", "x=$(echo a\ny=$(echo b\nz", "SCAN_LOST: scripts/a.sh:3:", "SCAN_LOST: scripts/a.sh:2:"],
    ["an unclosed substitution at its own line, not its command's", "echo a \\\n$(echo b\nz", "SCAN_LOST: scripts/a.sh:3:", "SCAN_LOST: scripts/a.sh:2:"],
    ["a body loss before a later body loss", "cat <<A\n$(echo\nA\ncat <<B\n$(echo\nB", "SCAN_LOST: scripts/a.sh:3:", "SCAN_LOST: scripts/a.sh:6:"],
    ["a body loss before a heredoc that never ends", "cat <<A\n$(echo\nA\ncat <<B\nbody", "SCAN_LOST: scripts/a.sh:3:", "SCAN_LOST: scripts/a.sh:5:"],
    ["a body loss before a quote that never closes", "cat <<A\n$(echo\nA\necho \"x", "SCAN_LOST: scripts/a.sh:3:", "SCAN_LOST: scripts/a.sh:5:"],
    ["an unclosed ${", "echo ${v\ngrep -P x f", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
  ];
  for (const [name, body, marker, absent] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain(absent);
    });
  }

  it("flags a heredoc opened on a last line with no newline", () => {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "a.sh"), "#!/usr/bin/env bash\ncat <<EOF");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("SCAN_LOST: scripts/a.sh:2: heredoc 'EOF' never ends");
  });

  const allow = [
    ["escaped backticks in an unquoted heredoc body (not run)", "cat <<EOF\n\\`grep -P a f\\`\nEOF"],
    ["a ${ } default that names a command", "x=${v:-paste}"],
    ["a ${ } whose name is a command", "x=${paste}"],
    ["an ANSI-C string holding an escaped quote", "echo $'a\\'b'"],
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

describe("check-bsd-portability — round 6: ${ } and quoting inside it", () => {
  // [name, body, expected marker, marker that must be absent]
  const deny = [
    ["grep -P after a ${ } holding a single-quoted }", "echo ${v:-'}'}\ngrep -P x f\n# '", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a ${ } holding a double-quoted }", 'echo ${v:-"}"}\ngrep -P x f\n# "', "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P in backticks inside ${ }", "echo ${v:-`grep -P x f`}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a ${ } holding an escaped quote", "echo ${v:-\\'}\ngrep -P x f\n# '", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after \\${ (not an expansion)", "echo \\${a; grep -P x f}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a substitution followed by { (not an expansion)", "echo $(true){a; grep -P x f}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a double-quoted ${ } nesting a quote", "echo \"${v:-\"'\"}\"\ngrep -P x f\necho \"'\" #\"", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P on the line of a double-quoted ${ } nesting a quote", "echo \"${x:-\"'\"}\" ; grep -P a ; echo \\'", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a heredoc in quoted backticks inside arithmetic", "x=$(( \"`cat <<EOF\nit's\nEOF\ngrep -P x f\necho it\\'s\n`\" ))", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["a body $( ) after a body backslash-newline, at its own line", "cat <<EOF\nx\\\n$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a ${ cmd; } substitution (not scanned)", "echo ${ echo a; }", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a quoted ${| cmd; } substitution (not scanned)", 'echo "${| REPLY=a; }"', "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
  ];
  for (const [name, body, marker, absent] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain(absent);
    });
  }

  const allow = [
    ["arithmetic in an unquoted heredoc body", "cat <<EOF\n$(( 1<<2 ))\nEOF"],
    ["a ${ } nested in a ${ } default", "x=${a:-${b}; grep -P x f}"],
    ["a ${ } glued to paste -sd's value", "cut -f1 x | paste -sd${d} f"],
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

describe("check-bsd-portability — round 7: backslash-newline and (( ))", () => {
  // [name, body, expected marker, marker that must be absent]
  const deny = [
    ["an ANSI-C quote split by a backslash-newline", "echo $\\\n'\\''; grep -P a b # '", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a quoted $( ) split by a backslash-newline", "echo \"$\\\n(grep -P a b)\"", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a body $( ) split by a backslash-newline", "cat <<EOF\n$\\\n(grep -P a b)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a body line joined onto the delimiter", "cat <<EOF\nx\\\nEOF\ncat <<X\nEOF\ngrep -P a b\nX", "GREP_P: scripts/a.sh:7:", "SCAN_LOST"],
    ["grep -P after a <<- body line joined onto a tabbed delimiter", "cat <<-EOF\n\\\n\tEOF\ngrep -P a b\nEOF", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["-P after a $( ) split by a backslash-newline", "grep $\\\n(echo x) -P f", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a $( ) split by a backslash-newline inside ${ }", "echo ${x:-$\\\n(grep -P a b)}", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a process substitution inside ${ }", "echo ${x:-<(grep -P a b)}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a ${ cmd; } split by a backslash-newline (not scanned)", "echo ${\\\n echo a; }", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a heredoc in a $( ) inside (( ))", "(( x = $(cat <<true\n) ))\ngrep -P a b\ntrue\ncase a in a) ;; b) ;; c) ;; esac", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
  ];
  for (const [name, body, marker, absent] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain(absent);
    });
  }

  const allow = [
    ["a heredoc in a $( ) inside $(( ))", "echo $(( $(cat <<EOF\n1\nEOF\n) + 1 ))"],
    ["a process substitution spelling inside a quoted ${ }", "echo \"${x:-<(grep -P a b)}\""],
    ["a body line joined past a would-be delimiter", "cat <<EOF\nx\\\nEOF\ngrep -P a b\nEOF"],
    ["a process substitution split by a backslash-newline as paste's operand", "paste -s <\\\n(echo a)"],
    ["a heredoc in a $( ) in (( )) inside $(( ))", "echo $(( (($(cat <<EOF\n1\nEOF\n))) + 1 ))"],
    ["a <<- body line joined onto a tab and text", "cat <<-EOF\n\tx\\\n\tEOF\ngrep -P a b\nEOF"],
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

describe("check-bsd-portability — round 8: words, delimiters and nesting bash reads its own way", () => {
  // [name, body, expected marker, marker that must be absent]
  const deny = [
    ["grep -P after text glued to a process substitution", "cat <(true)#x; grep -P a f", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after text glued to an output process substitution", "cat >(true)#x; grep -P a f", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a heredoc delimiter in $'' (not scanned)", "cat <<E$'x'\nEx\ngrep -P a f\nE$x", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a heredoc delimiter in $\"\" (not scanned)", "cat <<E$\"x\"\nEx\ngrep -P a f\nE$x", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a heredoc delimiter with $( ) (not scanned)", "cat <<E$(x)\nE$(x)\ngrep -P a f\nE$", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a heredoc delimiter with backticks (not scanned)", "cat <<E`x`\nE`x`\ngrep -P a f\nE", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P in nested backticks", "x=`echo \\`grep -P a f\\``", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P in quoted nested backticks", "x=\"`echo \\`grep -P a f\\``\"", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P in nested backticks in a heredoc body", "cat <<EOF\n`echo \\`grep -P a f\\``\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["a heredoc pending across a $( ) newline (not scanned)", "cat <<EOF $(echo\ngrep -P a f\nEOF\n)", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a heredoc pending across a quoted $( ) newline (not scanned)", "cat <<EOF \"$(echo\ngrep -P a f\nEOF\n)\"", "SCAN_LOST: scripts/a.sh:2:", "GREP_P"],
    ["a heredoc pending across a backtick newline (not scanned)", "cat <<EOF `echo\ngrep -P a f\nEOF\n`", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a ${ cmd; } in a heredoc body (not scanned)", "cat <<EOF\n${ grep -P a f; }\nEOF", "SCAN_LOST: scripts/a.sh:3:", "GREP_P"],
    ["a body $( ) after a delimiter split from <<", "cat <<\\\nEOF\n$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a body $( ) after a delimiter split before its blank", "cat <<\\\n EOF\n$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a body $( ) after a delimiter split inside its word", "cat <<E\\\nOF\n$(grep -P a f)\nEOF", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a ${<tab>cmd; } substitution (not scanned)", "echo ${\ttrue; }", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a ${<newline>cmd; } substitution (not scanned)", "echo ${\ntrue; }", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["the first of two ${ cmd; } substitutions", "echo ${ a; }\necho ${ b; }", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["grep -P in a quoted nested backtick inside backticks", "x=`echo \"\\`grep -P a f\\`\"`", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a body after a delimiter split before its blank", "cat <<\\\n EOF\nit's\nEOF\ngrep -P x f", "GREP_P: scripts/a.sh:6:", "SCAN_LOST"],
    ["a split delimiter that never ends, at its opening line", "cat <<E\\\nOF\nbody", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after a process substitution split from ${ }", "echo ${x:->(grep -P a f)}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a ${ split by a backslash-newline", "echo $\\\n{x:- #}; grep -P x f", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a quoted ${ split by a backslash-newline", "echo \"$\\\n{x:-\" #\"}\"; grep -P x f", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a $$ split by a backslash-newline", "echo $\\\n$'a\\'; grep -P x f # '", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a << split by a backslash-newline", "cat <\\\n<EOF\na'\nEOF\ngrep -P x f # '", "GREP_P: scripts/a.sh:6:", "SCAN_LOST"],
    ["grep -P after a quoted-delimiter body line ending in a backslash", "cat <<'EOF'\nx\\\nEOF\ngrep -P x f\ncat <<'EOF'\nEOF", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["grep -P after a <<- continuation line keeping its tab", "cat <<-EOF\nE\\\n\tOF\nit's\nEOF\ngrep -P x f # '", "GREP_P: scripts/a.sh:7:", "SCAN_LOST"],
    ["grep -P after a $(( split by a backslash-newline", "echo $(\\\n(1<<2))\ngrep -P x f\n2", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a quoted $(( split by a backslash-newline", "echo \"$(\\\n(1<<2))\"\ngrep -P x f\n2", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a (( split by a backslash-newline", "(\\\n(1<<2))\ngrep -P x f\n2", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P in a process substitution split inside ${ }", "echo ${x:-<\\\n(grep -P a f)}", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a body $(( split by a backslash-newline", "cat <<EOF\n$(\\\n(1<<2))\nEOF\ngrep -P x f\n2", "GREP_P: scripts/a.sh:6:", "SCAN_LOST"],
    ["grep -P after a << split by a backslash-newline, at its line", "cat <\\\n<EOF\nb\nEOF\ngrep -P x f", "GREP_P: scripts/a.sh:6:", "SCAN_LOST"],
    ["grep -P after a <<- split by a backslash-newline, at its line", "cat <<\\\n-EOF\nb\nEOF\ngrep -P x f", "GREP_P: scripts/a.sh:6:", "SCAN_LOST"],
    ["grep -P after a <<- split before its dash", "cat <<\\\n-EOF\n\tEOF\ngrep -P x f", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["grep -P after a quoted ${ split by a backslash-newline, at its line", "echo \"$\\\n{x}\"\ngrep -P x f", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a here-string split by backslash-newlines", "cat <\\\n<<x\ngrep -P x f", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
  ];
  for (const [name, body, marker, absent] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain(absent);
    });
  }

  it("flags grep -P after a single quote that starts a file", () => {
    // No shebang: the quote is the first character, where no $ precedes it.
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "a.sh"), "'a\\'; grep -P x f # '\n");
    const r = runGuard();
    expect(r.code).toBe(1);
    expect(r.out).toContain("GREP_P: scripts/a.sh:1:");
    expect(r.out).not.toContain("SCAN_LOST");
  });

  const allow = [
    ["a comment after a subshell", "(true)#x; grep -P a f"],
    ["a process substitution spelling in a ${ } nested in a quoted ${ }", "echo \"${x:-${y:-<(grep -P a f)}}\""],
    ["a single-quoted heredoc delimiter holding $", "cat <<'E$x'\nE$x"],
    ["a quoted escaped backtick outside backticks", "echo \"\\`\""],
    ["a heredoc begun inside its own $( )", "x=$(cat <<EOF\na\nEOF\n)"],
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

describe("check-bsd-portability — round 9: backticks read raw, heredoc depth, delimiter quoting", () => {
  // [name, body, expected marker, marker that must be absent]
  const deny = [
    ["grep -P after a # inside backticks", "x=`echo # ` ; grep -P x ; : `\n`", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a # inside quoted backticks", "echo \"`echo #`\" ; grep -P x ; : \"`\n`\"", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a body $( ) after a # inside body backticks", "cat <<EOF\n`echo #` $(grep -P x) `\n`\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after a # inside backticks in ${ }", "echo ${u:-`echo #`} ; grep -P x ; : ${u:-`\n`}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a $( ) from \\$ in double quotes inside backticks", "x=`echo \"\\$(grep -P x)\"`", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a single quote that backticks cut off", "x=`echo '`; grep -P x; : '`' # '", "GREP_P: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P in nested backticks inside $( ) inside backticks", "x=`echo $(echo \\`grep -P a f\\`)`", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a case arm inside a quoted $( ) (not scanned)", "echo \"$(case a in a) grep -P x;; esac)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm inside a body $( ) (not scanned)", "cat <<EOF\n$(case a in a) grep -P x;; esac)\nEOF", "SCAN_LOST: scripts/a.sh:3:", "check-bsd-portability: OK"],
    ["a case arm inside a $( ) in ${ } (not scanned)", "echo ${x:-$(case a in a) grep -P x;; esac)}", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a heredoc begun in a $( ) closed on its line (not scanned)", "echo $(cat <<EOF)\ngrep -P a f\nEOF", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["two heredocs pending at different depths (not scanned)", "cat <<'A' $(cat <<B\n$(grep -P x f)\nA\nB\n)", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after a double-quoted delimiter with \\\\", "cat <<\"E\\\\x\"\nE\\x\ngrep -P x f\nE\\\\x", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a double-quoted delimiter with \\$", "cat <<\"E\\$x\"\nE$x\ngrep -P x f\nE\\$x", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a delimiter after a tab", "cat <<\tEOF\nit's\nEOF\ngrep -P x f # '", "GREP_P: scripts/a.sh:5:", "SCAN_LOST"],
    ["a body ${ cmd; } split by a backslash-newline (not scanned)", "cat <<EOF\n$\\\n{ grep -P a f; }\nEOF", "SCAN_LOST: scripts/a.sh:3:", "check-bsd-portability: OK"],
    ["a split-before-word delimiter that never ends, at its opening line", "cat <<\\\nEOF\nbody", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["the first loss before a heredoc across a substitution", "echo ${ a; }\ncat <<EOF $(echo\nb\n)", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["the first loss before a $ delimiter", "echo ${ a; }\ncat <<E$x\nE", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["the first loss before a backtick that never closes", "echo ${ a; }\nx=`echo", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["the first loss inside backticks before a later one", "x=`echo ${ a; }`\necho ${ b; }", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["grep -P in quoted backticks holding escaped double quotes", "x=\"`echo \\\"'\\\"; grep -P a f; : \\\"'\\\"`\"", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["a heredoc pending across a (( )) newline (not scanned)", "cat <<EOF; (( x = 1 +\n2 ))\nbody\nEOF", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after an escaped backslash inside backticks", "x=`echo \\\\'; grep -P a f # '`", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["an escaped double quote in backticks in a quoted ${ } (not scanned)", "x=\"${y:-`echo \\\"'\\\"; grep -P a f; : \\\"'\\\"`}\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after a double-quoted delimiter with \\\"", "cat <<\"E\\\"x\"\nE\"x\ngrep -P x f\nE\\x", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["grep -P after a single-quoted delimiter with \\$", "cat <<'E\\$x'\nE\\$x\ngrep -P x f", "GREP_P: scripts/a.sh:4:", "SCAN_LOST"],
    ["a backtick that never closes", "x=`echo\ngrep -P a f", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["the first loss before one inside backticks", "echo ${ a; }\nx=`echo ${ b; }`", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["a heredoc pending across a backtick newline, with a body after it (not scanned)", "cat <<EOF `echo\nx\n`\nit's\nEOF", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a heredoc pending across a (( )) newline, ended inside it (not scanned)", "cat <<EOF; (( x = 1 +\nEOF\n2 ))\nEOF\ngrep -P a f", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a heredoc pending across a <( ) newline, ended inside it (not scanned)", "cat <<EOF; cat <(echo\nEOF\n)\nEOF\ngrep -P a f", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["the first loss before an escaped double quote in quoted ${ } backticks", "echo ${ a; }\nx=\"${y:-`echo \\\"a\\\"`}\"", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
  ];
  for (const [name, body, marker, absent] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain(absent);
    });
  }

  const allow = [
    ["a heredoc pending across a ( ) subshell newline", "cat <<EOF; (echo\nhi\nEOF\n)"],
    ["a heredoc piped into a subshell spanning lines", "cat <<EOF | (cat\ngrep -P a f\nEOF\n)"],
    ["a heredoc in a subshell closed on its line", "(cat <<EOF)\nit's\nEOF"],
    ["a double-quoted delimiter split by a backslash-newline", "cat <<\"E\\\nOF\"\nit's\nEOF"],
    ["a case arm with a leading ( inside $( )", "echo \"$(case a in (a) echo x;; esac)\""],
    ["a case inside a ( ) subshell", "(case a in a) echo x;; esac)"],
    ["a comment inside backticks", "x=`echo a # b`"],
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

describe("check-bsd-portability — round 9: a process substitution is one word", () => {
  const deny = [
    ["paste reading a redirected process substitution", "paste -sd, < <(printf 'a\\nb\\n')", "PASTE_NO_OPERAND: scripts/a.sh:2:"],
    ["paste with stderr to a process substitution", "paste -s 2> >(cat) </dev/null", "PASTE_NO_OPERAND: scripts/a.sh:2:"],
    ["paste -d taking a process substitution", "printf 'a\\nb\\n' | paste -d <(printf ,)", "PASTE_NO_OPERAND: scripts/a.sh:2:"],
    ["paste -sd taking a process substitution", "printf 'a\\nb\\n' | paste -sd <(printf ,)", "PASTE_NO_OPERAND: scripts/a.sh:2:"],
    ["paste --delimiters taking a process substitution", "printf 'a\\nb\\n' | paste --delimiters <(printf ,)", "PASTE_NO_OPERAND: scripts/a.sh:2:"],
  ];
  for (const [name, body, marker] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain("SCAN_LOST");
    });
  }

  it("passes paste given an output process substitution as its operand", () => {
    writeScript("a.sh", "paste -s >(cat)");
    const r = runGuard();
    expect(r.out).toContain("check-bsd-portability: OK");
    expect(r.code).toBe(0);
  });

  it("passes paste given a process substitution with text glued to it", () => {
    writeScript("a.sh", "paste -s <(true)#x");
    const r = runGuard();
    expect(r.out).toContain("check-bsd-portability: OK");
    expect(r.code).toBe(0);
  });
});

describe("check-bsd-portability — round 10: # in arithmetic, glued process substitutions, case arms", () => {
  // [name, body, expected marker, marker that must be absent]
  const deny = [
    ["grep -P after a # in (( ))", "(( x = 1 # )); cat <<E >/dev/null; grep -P a f\n))\nE", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a # in an if (( ))", "if (( 1 # )); then :; fi; grep -P a f; : <<E\n))\nE", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a # in $(( ))", "x=$(( 1 # )); grep -P a f; : <<E\n))\nE", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after a # in a quoted $(( ))", "x=\"$(( 1 # ))\"; grep -P a f; : <<E\n))\nE", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["paste -sd with a process substitution glued to it", "printf 'a\\n' | paste -sd,<(true)", "PASTE_NO_OPERAND: scripts/a.sh:2:", "SCAN_LOST"],
    ["paste -d with a process substitution glued to it", "printf 'a\\n' | paste -d,<(true)", "PASTE_NO_OPERAND: scripts/a.sh:2:", "SCAN_LOST"],
    ["paste --delimiters= with a process substitution glued to it", "printf 'a\\n' | paste --delimiters=,<(true)", "PASTE_NO_OPERAND: scripts/a.sh:2:", "SCAN_LOST"],
    ["a case arm after then inside a quoted $( ) (not scanned)", "echo \"$(if true; then case a in a) grep -P x f;; esac; fi)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm after ! inside a quoted $( ) (not scanned)", "echo \"$(! case a in a) grep -P x f;; esac)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm after do inside a quoted $( ) (not scanned)", "echo \"$(for i in 1; do case a in a) grep -P x f;; esac; done)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm in a process substitution inside a quoted $( ) (not scanned)", "echo \"$(cat <(case a in a) echo;; esac); grep -P x f)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm in a subshell inside a quoted $( ) (not scanned)", "echo \"$( (case a in a) echo;; esac); grep -P x f)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm in a top-level process substitution (not scanned)", "cat <(case a in a) echo;; esac)", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after an escaped double quote in unquoted backticks", "x=`echo \\\"; grep -P a f; : \\\"`", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after an escaped double quote in quoted backticks in a body ${ }", "cat <<EOF\n${y:-\"`echo \\\"; grep -P a f; : \\\"`\"}\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["an escaped double quote in backticks in a double quote in nested quoted ${ } (not scanned)", "x=\"${y:-${z:-\"`echo \\\"; grep -P a f; : \\\"`\"}}\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm after then in a quoted $( ) with a later quote (not scanned)", "echo \"$(if :; then case a in a) grep -P x;; b) echo \"\";; esac; fi)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm after { in a quoted $( ) (not scanned)", "echo \"$({ case a in a) grep -P x;; b) echo \"\";; esac; })\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a case arm in a quoted $( ) with a later quote (not scanned)", "echo \"$(case a in a) grep -P x;; b) echo \"\";; esac)\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["paste -sd with a process substitution glued to its list", "printf 'a\\nb\\n' | paste -sd,<(printf x)", "PASTE_NO_OPERAND: scripts/a.sh:2:", "SCAN_LOST"],
    ["a heredoc from a closed $( ) while another $( ) is open (not scanned)", "echo $(cat <<EOF) $(echo\ngrep -P a f\nEOF\n)", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a heredoc from a $( ) in ${ } while a <( ) is open (not scanned)", "x=\"${y:-$(cat <<EOF)}\" ; cat <(echo\ngrep -P a f\nEOF\n)", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["a heredoc in closed backticks while a $( ) is open (not scanned)", "echo `cat <<EOF` $(echo\ngrep -P a f\nEOF\n)", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after an escaped double quote in body backticks", "cat <<EOF\n`echo \\\"; grep -P a f; : \\\"`\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["grep -P after an escaped double quote in backticks in an unquoted ${ }", "echo ${x:-`echo \\\"; grep -P a f; : \\\"`}", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["backticks in a double quote nested in a quoted ${ } (not scanned)", "x=\"${y:-\"`echo \\\"'\\\"; grep -P a f; : \\\"'\\\"`\"}\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["an escaped double quote in backticks in a double quote nested in a quoted ${ } (not scanned)", "x=\"${y:-\"`echo \\\"; grep -P a f; : \\\"`\"}\"", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after an escaped double quote in backticks in a quoted $( )", "x=\"$(echo `echo \\\"; grep -P a f; : \\\"`)\"", "GREP_P: scripts/a.sh:2:", "SCAN_LOST"],
    ["an escaped double quote in backticks in a double quote in an unquoted ${ } (not scanned)", "x=${y:-\"`echo \\\"; grep -P a f; : \\\"`\"}", "SCAN_LOST: scripts/a.sh:2:", "check-bsd-portability: OK"],
    ["grep -P after an escaped double quote in backticks in a body ${ }", "cat <<EOF\n${y:-`echo \\\"; grep -P a f; : \\\"`}\nEOF", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
    ["the first loss before a heredoc across a backtick newline", "echo ${ a; }\ncat <<EOF `echo\n`\nEOF", "SCAN_LOST: scripts/a.sh:2:", "SCAN_LOST: scripts/a.sh:3:"],
    ["grep -P after a double-quoted delimiter with an escaped backtick", "cat <<\"E\\`x\"\nE`x\ngrep -P a f", "GREP_P: scripts/a.sh:4:", "check-bsd-portability: OK"],
    ["paste -sd with a quoted <( as its list", "printf 'a\\nb\\n' | paste -sd'<('", "PASTE_NO_OPERAND: scripts/a.sh:2:", "SCAN_LOST"],
    ["grep -P after backticks that start a line, at that line", "echo\n`true` grep -P a f", "GREP_P: scripts/a.sh:3:", "SCAN_LOST"],
  ];
  for (const [name, body, marker, absent] of deny) {
    it(`flags ${name}`, () => {
      writeScript("a.sh", body);
      const r = runGuard();
      expect(r.code).toBe(1);
      expect(r.out).toContain(marker);
      expect(r.out).not.toContain(absent);
    });
  }

  const allow = [
    ["an escaped double quote in quoted backticks", "x=\"`echo \\\"; grep -P a f; : \\\"`\""],
    ["a heredoc with backticks on its line", "cat <<EOF `echo x`\nit's\nEOF"],
    ["a double-quoted delimiter keeping a backslash before a letter", "cat <<\"E\\x\"\nEx\ngrep -P a f\nE\\x"],
    ["paste given a process substitution with a dash glued to it", "paste -s <(true)-x"],
    ["paste -sd given quoted backticks as its list and a file", "printf 'a\\nb\\n' > f; printf 'a\\nb\\n' | paste -sd\"`printf ,`\" f"],
    ["a comment after (( ))", "(( x = 1 )) # it's"],
    ["a comment after $(( ))", "x=$(( 1 + 2 )) # it's"],
    ["a case arm with a leading ( after then inside $( )", "echo \"$(if true; then case a in (a) echo x;; esac; fi)\""],
    ["paste given a file glued to a process substitution", "paste -s x<(true)"],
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
