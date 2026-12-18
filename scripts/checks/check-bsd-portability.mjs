#!/usr/bin/env node
/**
 * Forbids the two GNU-only spellings that made scripts/pre-pr.sh fail on every
 * macOS run, in the shell scripts under scripts/.
 *
 *   grep -P         BSD grep has no PCRE mode: it exits 2 ("invalid option"),
 *                   so the gate that used it errored out on macOS. Also caught
 *                   when the flag goes through a grep wrapper (grep_or_die).
 *   paste -s …      BSD paste needs an explicit file operand; without one it
 *   (no operand)    prints its usage and reads nothing, so `… | paste -sd,`
 *                   produced an empty string — the RLS step's expected-table
 *                   list was empty and its whitelist never matched.
 *
 * Linux CI cannot see either defect (GNU grep has -P, GNU paste reads stdin
 * without `-`), so only a static rule makes the regression visible there.
 * Use `perl -CSD -ne` for PCRE classes and `paste -sd, -` for stdin.
 *
 * Scope: every *.sh under scripts/ (fixtures included — they run on the same
 * hosts). Not .github/workflows: those steps run on ubuntu only. Full-line
 * comments are skipped; the scan is per command segment, quote-aware.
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
 * Split a line into command segments of words. Quotes group (and are removed),
 * `|`, `;`, `&`, `(`, `)` and backticks end a segment. Not a shell parser:
 * enough to tell a command's own arguments from the next command's.
 */
function segments(line) {
  const segs = [];
  let words = [];
  let cur = "";
  let have = false;
  let q = "";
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
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = "";
      else if (c === "\\" && q === '"') cur += line[++i] ?? "";
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      have = true;
    } else if (c === " " || c === "\t") flush();
    else if ("|;&()`".includes(c)) endSeg();
    else if (c === "$" && line[i + 1] === "(") {
      endSeg();
      i++;
    } else if (c === "#" && !have) break;
    else {
      cur += c;
      have = true;
    }
  }
  endSeg();
  return segs;
}

/** grep (or a grep_* wrapper) given a -P cluster or --perl-regexp. */
function grepPerl(words) {
  const k = words.findIndex((w) => /^(?:.*\/)?grep(?:_[A-Za-z_]+)?$/.test(w));
  if (k < 0) return false;
  return words.slice(k + 1).some((w) => /^-[A-Za-z]*P[A-Za-z]*$/.test(w) || w === "--perl-regexp");
}

/** paste -s with no file operand (a `-` counts as one). */
function pasteNoOperand(words) {
  const k = words.indexOf("paste");
  if (k < 0) return false;
  let serial = false;
  let operand = false;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i];
    if (w === "--serial") serial = true;
    else if (w.startsWith("--delimiters")) {
      if (w === "--delimiters") i++;
    } else if (w.startsWith("--")) {
      // Another long option: neither -s nor an operand.
    } else if (w.startsWith("-") && w !== "-") {
      // A short cluster: -s, -d<list>, -sd<list>, -sd <list>.
      const d = w.indexOf("d");
      const flags = d < 0 ? w.slice(1) : w.slice(1, d);
      if (flags.includes("s")) serial = true;
      if (d >= 0 && d === w.length - 1) i++;
    } else if (/^[0-9]*[<>]/.test(w)) {
      // A redirection is not an operand.
      if (/[<>]$/.test(w)) i++;
    } else operand = true;
  }
  return serial && !operand;
}

const violations = [];
let scanned = 0;
for (const file of walk(scanDir)) {
  scanned++;
  const rel = relative(ROOT, file);
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, idx) => {
      // segments() drops comments, full-line or trailing.
      for (const words of segments(line)) {
        if (grepPerl(words)) violations.push(`GREP_P: ${rel}:${idx + 1}: ${line.trim()}`);
        if (pasteNoOperand(words)) violations.push(`PASTE_NO_OPERAND: ${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
}

if (scanned === 0) {
  console.error(`ERROR: no *.sh found under ${scanDir} — this check did not run.`);
  process.exit(1);
}
if (violations.length) {
  console.log("GNU-only spellings that fail on macOS (BSD grep/paste):");
  for (const v of violations) console.log(`  ${v}`);
  console.log("Use `perl -CSD -ne` for PCRE, and give `paste -s` an explicit file operand (`-` for stdin).");
  process.exit(1);
}
console.log(`check-bsd-portability: OK (${scanned} shell scripts)`);
