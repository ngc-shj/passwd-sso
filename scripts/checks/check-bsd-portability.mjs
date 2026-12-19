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
 * hosts). Not .github/workflows: those steps run on ubuntu only. Comments are
 * skipped; the scan is per command segment of each logical line (continuations
 * joined), quote- and substitution-aware.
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
 * Split a logical line into command segments of words. Quotes group (and are
 * removed); `|`, `;`, `&`, `(`, `)` and backticks end a segment, and a command
 * substitution — `$( … )` or backticks, inside double quotes too — is scanned
 * as segments of its own. A process substitution `<( … )` is kept as a word
 * (an operand) of the command it belongs to. Not a shell parser: enough to
 * tell a command's own arguments from the next command's.
 */
function segments(line) {
  const segs = [];
  let words = [];
  let cur = "";
  let have = false;
  let q = "";
  // Open substitutions: the quote state to return to and the closing char.
  const stack = [];
  const flush = () => {
    if (have) words.push(cur);
    cur = "";
    have = false;
  };
  const endSeg = () => {
    flush();
    if (words.length) segs.push(words);
    words = [];
  };
  const open = (close) => {
    endSeg();
    stack.push({ q, close });
    q = "";
  };
  const closes = (c) => stack.length > 0 && stack[stack.length - 1].close === c;
  const close = () => {
    endSeg();
    q = stack.pop().q;
    // Back inside the word the substitution sat in (if quoted).
    have = q !== "";
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q === "'") {
      if (c === "'") q = "";
      else cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = "";
      else if (c === "\\") cur += line[++i] ?? "";
      else if (c === "$" && line[i + 1] === "(") {
        open(")");
        i++;
      } else if (c === "`") open("`");
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      have = true;
    } else if (c === "\\") {
      cur += line[++i] ?? "";
      have = true;
    } else if (c === " " || c === "\t") flush();
    else if ((c === "<" || c === ">") && line[i + 1] === "(") {
      flush();
      words.push(`${c}(`);
      open(")");
      i++;
    } else if (c === "(") open(")");
    else if (c === ")") {
      if (closes(")")) close();
      else endSeg();
    } else if (c === "`") {
      if (closes("`")) close();
      else open("`");
    } else if ("|;&".includes(c)) endSeg();
    else if (c === "#" && !have) break;
    else {
      cur += c;
      have = true;
    }
  }
  endSeg();
  return segs;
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

/** The file's logical lines (backslash-newline joined), with their first line number. */
function logicalLines(text) {
  const out = [];
  let buf = "";
  let first = 0;
  text.split("\n").forEach((line, idx) => {
    if (buf === "") first = idx + 1;
    const trailing = line.match(/\\*$/)[0].length;
    if (trailing % 2 === 1) {
      buf += line.slice(0, -1);
    } else {
      out.push([first, buf + line]);
      buf = "";
    }
  });
  if (buf !== "") out.push([first, buf]);
  return out;
}

const violations = [];
let scanned = 0;
for (const file of walk(scanDir)) {
  scanned++;
  const rel = relative(ROOT, file);
  for (const [lineNo, line] of logicalLines(readFileSync(file, "utf8"))) {
    // segments() drops comments, full-line or trailing.
    for (const words of segments(line)) {
      if (grepPerl(words)) violations.push(`GREP_P: ${rel}:${lineNo}: ${line.trim()}`);
      if (pasteNoOperand(words)) violations.push(`PASTE_NO_OPERAND: ${rel}:${lineNo}: ${line.trim()}`);
    }
  }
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
