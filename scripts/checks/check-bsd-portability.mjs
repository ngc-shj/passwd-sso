#!/usr/bin/env node
/**
 * Forbids the two GNU-only spellings that made scripts/pre-pr.sh fail on every
 * macOS run, in the shell scripts under scripts/.
 *
 *   grep -P         BSD grep has no PCRE mode: it exits 2 ("invalid option"),
 *                   so the gate that used it errored out on macOS. Also caught
 *                   when the flag goes through a grep wrapper (grep_or_die).
 *   paste …         BSD paste needs an explicit file operand, with or without
 *   (no operand)    -s; without one it prints its usage and reads nothing, so
 *                   `… | paste -sd,` produced an empty string — the RLS step's
 *                   expected-table list was empty and its whitelist never
 *                   matched.
 *
 * Linux CI cannot see either defect (GNU grep has -P, GNU paste reads stdin
 * without `-`), so only a static rule makes the regression visible there.
 * Use `perl -CSD -ne` for PCRE classes and `paste -sd, -` for stdin.
 *
 * Scope: every *.sh under scripts/ (fixtures included — they run on the same
 * hosts). Not .github/workflows: those steps run on ubuntu only. Comments and
 * heredoc bodies are skipped (but not the substitutions an unquoted body
 * runs); the scan is per command segment of the whole file (continuations
 * joined, quotes spanning lines), quote- and substitution-aware. A file whose
 * scan ends inside a quote, a substitution or a heredoc fails as SCAN_LOST.
 *
 * Run: node scripts/checks/check-bsd-portability.mjs
 * BSD_PORTABILITY_ROOT overrides the scan root (self-test fixtures only).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.BSD_PORTABILITY_ROOT || REPO_ROOT;

if (process.env.CI === "true" && process.env.BSD_PORTABILITY_ROOT && process.env.BSD_PORTABILITY_FIXTURE_MODE !== "1") {
  console.error(
    "ENV_POLLUTION_GUARD: BSD_PORTABILITY_ROOT override set under CI=true without BSD_PORTABILITY_FIXTURE_MODE=1 — refusing to run against a possibly-unintended path.",
  );
  process.exit(1);
}

const scanDir = join(ROOT, "scripts");
try {
  if (!statSync(scanDir).isDirectory()) throw new Error("not a directory");
} catch {
  console.error(`ERROR: ${scanDir} not found — this check did not run.`);
  process.exit(1);
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && e.name.endsWith(".sh")) yield p;
  }
}

/**
 * Split a file into command segments of words, each with the line it starts
 * on. Quotes group (and are removed) and carry across newlines; `|`, `;`, `&`,
 * `(`, `)`, backticks and unquoted newlines end a segment; a backslash-newline
 * joins lines. A command substitution — `$( … )` or backticks, inside double
 * quotes too — is scanned as segments of its own, and the command it sits in
 * continues after it, so `grep "$(cat p)" -P f` stays one grep. A process
 * substitution `<( … )` is kept as a word (an operand) of its command.
 * Comments are dropped. A heredoc body is input to its command, not commands
 * of this script; but with an unquoted delimiter the shell still runs the
 * substitutions in it, so those are scanned. Inside `$(( … ))` / `(( … ))`
 * a `<<` is a shift, not a heredoc. Not a shell parser: enough to tell a
 * command's own arguments from the next command's.
 *
 * Returns { segs, lost }: lost is [line, reason] when the scan ended inside a
 * quote, a substitution or a heredoc body — it lost its place, and everything
 * after that point may not have been scanned as commands.
 */
function segments(text, firstLine = 1) {
  const segs = [];
  let lost = null;
  let words = [];
  let cur = "";
  let have = false;
  let q = "";
  let qLine = firstLine;
  let line = firstLine;
  let segLine = firstLine;
  // Open substitutions: the state of the command they interrupt.
  const stack = [];
  // Heredoc delimiters whose bodies start after the current line.
  const heredocs = [];
  const flush = () => {
    if (have) words.push(cur);
    cur = "";
    have = false;
  };
  const endSeg = () => {
    flush();
    if (words.length) segs.push([segLine, words]);
    words = [];
  };
  const startWord = () => {
    if (words.length === 0 && !have) segLine = line;
  };
  const inArith = () => stack.length > 0 && stack[stack.length - 1].arith;
  // joins: the substitution's output is part of the word it sits in ($( ),
  // backticks), not a subshell or a process substitution's own word.
  const open = (close, joins, arith = inArith()) => {
    stack.push({ q, close, joins, arith, words, cur, have, segLine, line });
    words = [];
    cur = "";
    have = false;
    q = "";
  };
  const closes = (c) => stack.length > 0 && stack[stack.length - 1].close === c;
  const close = () => {
    endSeg();
    const s = stack.pop();
    ({ q, words, cur, segLine } = s);
    // The output stands in the word as a non-option placeholder, so a
    // substitution glued to an option (-sd$(…), -e`…`) still reads as that
    // option's value.
    if (s.joins) cur += "$";
    have = s.joins || s.have;
  };
  // Heredoc bodies, scanned only for what the shell would run in them.
  const scanBody = (body, start) => {
    // A double-quoted string runs the same substitutions; only \$ \` \\ and
    // \newline are escapes in a body, so quote everything else literally.
    const asDq = body.replace(/\\(?![$`\\\n])/g, "\\\\").replace(/"/g, '\\"');
    const inner = segments(`"${asDq}"`, start);
    segs.push(...inner.segs);
    if (inner.lost && !lost) lost = inner.lost;
  };
  const skipHeredocBodies = (i) => {
    // i is at a newline; consume each pending body up to its delimiter line.
    while (heredocs.length) {
      const { word, strip, quoted, opened } = heredocs.shift();
      const start = line;
      const body = [];
      for (;;) {
        if (i >= text.length) {
          if (!lost) lost = [opened, `heredoc '${word}' never ends`];
          return i;
        }
        const end = text.indexOf("\n", i + 1);
        const stop = end < 0 ? text.length : end;
        let ln = text.slice(i + 1, stop);
        if (strip) ln = ln.replace(/^\t+/, "");
        line++;
        i = stop;
        if (ln === word) break;
        body.push(ln);
      }
      if (!quoted && body.length) scanBody(body.join("\n"), start);
    }
    return i;
  };
  // Reads the delimiter word after `<<`/`<<-` starting at i; returns the
  // index of its last character.
  const readDelimiter = (i, strip) => {
    while (text[i] === " " || text[i] === "\t") i++;
    let word = "";
    let dq = "";
    let quoted = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (dq) {
        if (c === dq) dq = "";
        else word += c;
      } else if (c === "'" || c === '"') {
        dq = c;
        quoted = true;
      } else if (c === "\\") {
        word += text[++i] ?? "";
        quoted = true;
      } else if (/[\s;&|<>()]/.test(c)) break;
      else word += c;
    }
    if (word) heredocs.push({ word, strip, quoted, opened: line });
    return i - 1;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") {
      if (c === "'") q = "";
      else cur += c;
      if (c === "\n") line++;
      continue;
    }
    if (q === "$'") {
      // ANSI-C quoting: a backslash escapes the next character, \' included.
      if (c === "'") q = "";
      else if (c === "\\") {
        const n = text[++i] ?? "";
        if (n === "\n") line++;
        cur += n;
      } else {
        if (c === "\n") line++;
        cur += c;
      }
      continue;
    }
    if (q === '"') {
      if (c === '"') q = "";
      else if (c === "\\") {
        const n = text[++i] ?? "";
        if (n === "\n") line++;
        else cur += n;
      } else if (c === "$" && text[i + 1] === "(") {
        open(")", true, inArith() || text[i + 2] === "(");
        i++;
      } else if (c === "`") open("`", true);
      else {
        if (c === "\n") line++;
        cur += c;
      }
      continue;
    }
    if (c === "\n") {
      line++;
      // A newline inside $( ) or backticks ends that inner command only.
      endSeg();
      i = skipHeredocBodies(i);
      continue;
    }
    if (c === "'" || c === '"') {
      startWord();
      q = c === "'" && cur.endsWith("$") ? "$'" : c;
      qLine = line;
      have = true;
    } else if (c === "\\") {
      const n = text[++i] ?? "";
      if (n === "\n") line++;
      else {
        startWord();
        cur += n;
        have = true;
      }
    } else if (c === " " || c === "\t") flush();
    else if (c === "<" && text.startsWith("<<<", i)) {
      // A here-string: its word follows on the same line.
      startWord();
      cur += "<<<";
      have = true;
      i += 2;
    } else if (c === "<" && text[i + 1] === "<" && !inArith()) {
      flush();
      const strip = text[i + 2] === "-";
      i = readDelimiter(i + (strip ? 3 : 2), strip);
    } else if ((c === "<" || c === ">") && text[i + 1] === "(") {
      flush();
      startWord();
      words.push(`${c}(`);
      open(")", false);
      i++;
    } else if (c === "(") {
      // $(( … )) and (( … )) are arithmetic.
      const arith = inArith() || text[i + 1] === "(";
      if (cur.endsWith("$")) {
        // $( … ): the output becomes (part of) a word of this command.
        cur = cur.slice(0, -1);
        open(")", true, arith);
      } else {
        endSeg();
        open(")", false, arith);
      }
    } else if (c === ")") {
      if (closes(")")) close();
      else endSeg();
    } else if (c === "`") {
      if (closes("`")) close();
      else open("`", true);
    } else if ("|;&".includes(c)) endSeg();
    else if (c === "#" && !have) {
      // A comment runs to the end of the line.
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else {
      startWord();
      cur += c;
      have = true;
    }
  }
  endSeg();
  if (!lost) {
    if (q) lost = [qLine, "a quote never closes"];
    else if (stack.length) lost = [stack[stack.length - 1].line, "a substitution or subshell never closes"];
    else if (heredocs.length) lost = [heredocs[0].opened, `heredoc '${heredocs[0].word}' never ends`];
  }
  return { segs, lost };
}

/** grep (or a grep_* wrapper) given -P (alone or in a cluster) or --perl-regexp. */
function grepPerl(words) {
  const k = words.findIndex((w) => /^(?:.*\/)?grep(?:_[A-Za-z_]+)?$/.test(w));
  if (k < 0) return false;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i];
    if (w === "--") return false;
    if (w === "--perl-regexp") return true;
    if (w === "--regexp" || w === "--file") {
      i++;
      continue;
    }
    if (!/^-[A-Za-z]/.test(w) || w.startsWith("--")) continue;
    // A short cluster: options up to the first one that takes a value; the
    // rest of the cluster, or the next word, is that value.
    for (let j = 1; j < w.length; j++) {
      if (w[j] === "P") return true;
      if ("efABCm".includes(w[j])) {
        if (j === w.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

/**
 * paste with no file operand (a `-` or a process substitution counts as one).
 * BSD paste refuses to read stdin implicitly, with or without -s.
 */
function pasteNoOperand(words) {
  const k = words.findIndex((w) => /^(?:.*\/)?paste$/.test(w));
  if (k < 0) return false;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i];
    if (w === "<(" || w === ">(") return false;
    if (w.startsWith("--delimiters")) {
      if (w === "--delimiters") i++;
    } else if (w.startsWith("--")) {
      // Another long option (--serial): not an operand.
    } else if (w.startsWith("-") && w !== "-") {
      // A short cluster: -s, -d<list>, -sd<list>, -sd <list>.
      const d = w.indexOf("d");
      if (d >= 0 && d === w.length - 1) i++;
    } else if (/^[0-9]*[<>]/.test(w)) {
      // A redirection is not an operand.
      if (/[<>]$/.test(w)) i++;
    } else return false;
  }
  return true;
}

const violations = [];
let scanned = 0;
for (const file of walk(scanDir)) {
  scanned++;
  const rel = relative(ROOT, file);
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  const { segs, lost } = segments(text);
  for (const [lineNo, words] of segs) {
    const line = (lines[lineNo - 1] ?? "").trim();
    if (grepPerl(words)) violations.push(`GREP_P: ${rel}:${lineNo}: ${line}`);
    if (pasteNoOperand(words)) violations.push(`PASTE_NO_OPERAND: ${rel}:${lineNo}: ${line}`);
  }
  // Fail closed: past the point the scan lost its place, offenders go unseen.
  if (lost) violations.push(`SCAN_LOST: ${rel}:${lost[0]}: ${lost[1]} — the rest of the file was not scanned as commands`);
}

if (scanned === 0) {
  console.error(`ERROR: no *.sh found under ${scanDir} — this check did not run.`);
  process.exit(1);
}
if (violations.length) {
  console.log("GNU-only spellings that fail on macOS (BSD grep/paste):");
  for (const v of violations) console.log(`  ${v}`);
  console.log("Use `perl -CSD -ne` for PCRE, and give `paste` an explicit file operand (`-` for stdin).");
  process.exit(1);
}
console.log(`check-bsd-portability: OK (${scanned} shell scripts)`);
