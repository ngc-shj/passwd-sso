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
 * continues after it, so `grep "$(cat p)" -P f` stays one grep. Backticks are
 * read raw to their closing backtick and their unescaped text scanned as a
 * script, as bash does. A process substitution `<( … )` is kept as one word
 * (an operand) of its command.
 * Comments are dropped. A heredoc body is input to its command, not commands
 * of this script; but with an unquoted delimiter the shell still runs the
 * substitutions in it, so those are scanned (body mode: quotes are text, only
 * \$ \` and \\ escape). Inside `$(( … ))` / `(( … ))` a `<<` is a
 * shift, not a heredoc; a `$( … )` or backticks there are commands again. In
 * a `${ … }`, parentheses, `#` and blanks are text. Lookaheads read past a
 * backslash-newline, as bash does. What bash 3.2 and 5 read differently, or
 * what this scan does not model (a heredoc in `(( ))`, a delimiter with `$`
 * or a backtick, a heredoc pending across a newline inside a substitution or
 * opened in one that closed on its line, `${ cmd; }`, a case arm inside
 * `$( )` or `<( )`, `\"` in backticks in a quoted `${ }`), fails closed. In
 * arithmetic a `#` is text. Not a shell parser: enough to
 * tell a command's own arguments from the next command's.
 *
 * Returns { segs, lost }: lost is [line, reason] when the scan ended inside a
 * quote, a substitution or a heredoc body — it lost its place, and everything
 * after that point may not have been scanned as commands.
 */
// Words that may precede a command's own first word.
const RESERVED = new Set(["!", "{", "if", "then", "else", "elif", "while", "until", "do", "time"]);

function segments(text, firstLine = 1, body = false) {
  const segs = [];
  let lost = null;
  let words = [];
  let cur = "";
  let have = false;
  let q = body ? "body" : "";
  let qLine = firstLine;
  // Index of the last unquoted, unescaped `$` that starts an expansion (not
  // the second of `$$`): a `'` right after it opens $'…', a `(` a command
  // substitution, a `{` a parameter expansion.
  let bareDollar = -1;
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
    if (words.length) {
      segs.push([segLine, words]);
      // A case arm's `)` would close an enclosing frame; see close().
      const first = words.find((w) => !RESERVED.has(w));
      if (stack.length && (first === "case" || first === "esac")) {
        top().cases = (top().cases ?? 0) + (first === "case" ? 1 : -1);
      }
    }
    words = [];
  };
  const startWord = () => {
    if (words.length === 0 && !have) segLine = line;
  };
  // bash deletes a backslash-newline before it reads a line (outside single
  // quotes), so `$\<newline>(` is still `$(`. nx(j) is the first index at or
  // after j that is not such a pair; at(i, s) the index of the last character
  // of s read that way from i, or -1; go(to) moves i to `to`, counting lines.
  let i = 0;
  const nx = (j) => {
    while (text[j] === "\\" && text[j + 1] === "\n") j += 2;
    return j;
  };
  const at = (from, s) => {
    let j = from - 1;
    for (const ch of s) {
      j = nx(j + 1);
      if (text[j] !== ch) return -1;
    }
    return j;
  };
  const go = (to) => {
    for (let k = i; k < to; k++) if (text[k] === "\n") line++;
    return to;
  };
  // Open frames bash 3.2 reads raw before parsing: substitutions, ${ } and
  // arithmetic, not a plain ( ) subshell.
  const rawFrames = () => stack.filter((f) => f.joins || f.procsub || f.arith);
  const sameFrames = (a, b) => a.length === b.length && a.every((f, k) => f === b[k]);
  const afterDollar = () => bareDollar >= 0 && nx(bareDollar + 1) === i;
  const top = () => stack[stack.length - 1];
  const inArith = () => stack.length > 0 && top().arith;
  const inParam = () => stack.length > 0 && top().param;
  // joins: the substitution's output is part of the word it sits in ($( ),
  // backticks, ${ }), not a subshell or a process substitution's own word.
  // arith: $(( … )), (( … )) and the parentheses nested in them.
  const open = (close, joins, arith = false, param = false) => {
    stack.push({ q, qLine, close, joins, arith, param, words, cur, have, segLine, line });
    words = [];
    cur = "";
    have = false;
    q = "";
  };
  // A ${ … } whose brace is at j. Inside double quotes too: there a `"`
  // nests a new quote, as in bash. bash 5.3's ${ cmd; } and ${| cmd; } run
  // commands this scan does not read, so they fail closed.
  const funsub = (j) => {
    if (text[nx(j + 1)] !== undefined && " \t\n|".includes(text[nx(j + 1)]) && !lost) {
      lost = [line, "a ${ command; } substitution is not scanned"];
    }
  };
  // `…` at i: bash reads it raw up to the next unescaped backtick, removes
  // the backslash from \$ \` \\ (and \" in double quotes), and parses what
  // is left as a script, so `#`, quotes and nested \`…\` inside are its own.
  // Scanned recursively; returns the index of the closing backtick. In a
  // double-quoted ${ } bash 3.2 keeps the backslash of \" (bash 5 may not),
  // so there a \" fails closed.
  const backticks = (inDq, inDqParam = false) => {
    let inner = "";
    let j = i + 1;
    for (; j < text.length && text[j] !== "`"; j++) {
      if (text[j] === "\\" && j + 1 < text.length) {
        const n = text[++j];
        if (inDqParam && n === '"' && !lost) lost = [line, 'a \\" in backticks in a quoted ${ } is read differently by bash 3.2 and 5'];
        inner += "$`\\".includes(n) || (inDq && n === '"') ? n : `\\${n}`;
      } else inner += text[j];
    }
    if (j >= text.length) {
      if (!lost) lost = [line, "a backtick substitution never closes"];
      return j;
    }
    const sub = segments(inner, line, false);
    segs.push(...sub.segs);
    if (sub.lost && !lost) lost = sub.lost;
    // bash 3.2 does not collect a pending heredoc's body at a newline it
    // read raw. Fail closed.
    if (heredocs.length && inner.includes("\n") && !lost) {
      lost = [line, "a heredoc's body would start inside a substitution"];
    }
    return go(j);
  };
  const openParam = (j) => {
    funsub(j);
    // dq: the ${ } sits in double quotes, directly or through an outer ${ }.
    const dq = q === '"' || (inParam() && top().dq);
    open("}", true, false, true);
    top().dq = dq;
  };
  const closes = (c) => stack.length > 0 && stack[stack.length - 1].close === c;
  const close = () => {
    // A parameter expansion's text is part of a word, not a command.
    if (top().param) {
      words = [];
      cur = "";
      have = false;
    } else endSeg();
    // A case arm's `)` closed this frame early. bash 5 accepts that inside
    // $( ) and <( ), bash 3.2 rejects it; only a top-level ( ) subshell
    // parses the same in both, and there the outer state is unquoted.
    if (!top().param && top().cases > 0 && (top().joins || top().procsub || stack.length > 1) && !lost) {
      lost = [line, "a case arm inside a substitution is not scanned"];
    }
    const s = stack.pop();
    ({ q, qLine, words, cur, segLine } = s);
    // The output stands in the word as a non-option placeholder, so a
    // substitution glued to an option (-sd$(…), -e`…`) still reads as that
    // option's value.
    if (s.joins) cur += "$";
    // A process substitution is one word, `<(` or `>(`, of its command; text
    // glued to it (<(…)#x) is part of that word, so a `#` there starts no
    // comment.
    if (s.procsub) cur += `${s.procsub}(`;
    have = s.joins || s.have || Boolean(s.procsub);
  };
  // Heredoc bodies, scanned only for what the shell would run in them.
  const scanBody = (body, start) => {
    const inner = segments(body, start, true);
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
        // With an unquoted delimiter a line ending in an odd run of
        // backslashes joins the next before the delimiter is matched; <<-
        // strips the leading tabs of the joined line, as bash does.
        const phys = [];
        let logical = "";
        do {
          const end = text.indexOf("\n", i + 1);
          const stop = end < 0 ? text.length : end;
          const ln = text.slice(i + 1, stop);
          phys.push(ln);
          logical = logical.replace(/\\$/, "") + ln;
          line++;
          i = stop;
        } while (!quoted && /(?:^|[^\\])(?:\\\\)*\\$/.test(logical) && i < text.length);
        if (strip) logical = logical.replace(/^\t+/, "");
        if (logical === word) break;
        body.push(...phys);
      }
      if (!quoted && body.length) scanBody(body.join("\n"), start);
    }
    return i;
  };
  // Reads the delimiter word after `<<`/`<<-` starting at i; returns the
  // index of its last character.
  const readDelimiter = (i, strip) => {
    const opened = line;
    for (;;) {
      if (text[i] === " " || text[i] === "\t") i++;
      else if (text[i] === "\\" && text[i + 1] === "\n") {
        i += 2;
        line++;
      } else break;
    }
    let word = "";
    let dq = "";
    let quoted = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === "\\" && text[i + 1] === "\n" && dq !== "'") {
        i++;
        line++;
        continue;
      }
      // bash expands or quote-removes $'…', $"…", $( ) and backticks in a
      // delimiter in ways this scan does not model. Fail closed.
      if ((c === "$" || c === "`") && dq !== "'" && !lost) {
        lost = [line, "a heredoc delimiter with $ or a backtick is not scanned"];
      }
      if (dq) {
        if (c === dq) dq = "";
        // In double quotes a backslash escapes only these, and quote removal
        // drops it.
        else if (dq === '"' && c === "\\" && '$`"\\'.includes(text[i + 1])) word += text[++i];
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
    if (word) heredocs.push({ word, strip, quoted, opened, frames: rawFrames() });
    return i - 1;
  };
  for (; i < text.length; i++) {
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
    if (q === "body") {
      // A heredoc body: quotes are text; only substitutions run.
      if (c === "\\" && "$`\\".includes(text[i + 1])) i++;
      else if (c === "$" && at(i + 1, "{") >= 0) funsub(at(i + 1, "{"));
      else if (c === "$" && at(i + 1, "(") >= 0) {
        i = go(at(i + 1, "("));
        open(")", true, at(i + 1, "(") >= 0);
      } else if (c === "`") i = backticks(false);
      else if (c === "\n") line++;
      continue;
    }
    if (
      inParam() &&
      !"'\"\\`$}".includes(c) &&
      !("({".includes(c) && afterDollar()) &&
      // A process substitution still runs there, unless the ${ } is quoted.
      !("<>".includes(c) && !top().dq && at(i + 1, "(") >= 0)
    ) {
      // In ${ … }: text, up to its closing brace.
      if (c === "\n") line++;
      cur += c;
      have = true;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = "";
      else if (c === "\\") {
        const n = text[++i] ?? "";
        if (n === "\n") line++;
        else cur += n;
      } else if (c === "$" && at(i + 1, "(") >= 0) {
        i = go(at(i + 1, "("));
        open(")", true, at(i + 1, "(") >= 0);
      } else if (c === "$" && at(i + 1, "{") >= 0) {
        i = go(at(i + 1, "{"));
        openParam(i);
      } else if (c === "`") {
        // In a double quote nested in a ${ }, bash 3.2 keeps \"'s backslash.
        i = backticks(true, inParam());
        cur += "$";
      } else {
        if (c === "\n") line++;
        cur += c;
      }
      continue;
    }
    if (c === "\n") {
      // bash 3.2 reads a substitution raw, so a heredoc begun outside it does
      // not take its body from a newline inside it, and one begun in a
      // substitution that closed on its line has no body after it. Fail
      // closed.
      if (heredocs.some((h) => !sameFrames(h.frames, rawFrames())) && !lost) {
        lost = [line, "a heredoc's body would start inside a substitution"];
      }
      line++;
      // A newline inside $( ) or backticks ends that inner command only.
      endSeg();
      i = skipHeredocBodies(i);
      continue;
    }
    if (c === "'" || c === '"') {
      startWord();
      q = c === "'" && afterDollar() ? "$'" : c;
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
    else if (c === "<" && at(i, "<<<") >= 0) {
      // A here-string: its word follows on the same line.
      startWord();
      cur += "<<<";
      have = true;
      i = go(at(i, "<<<"));
    } else if (c === "<" && at(i, "<<") >= 0 && !inArith()) {
      flush();
      // bash 3.2 reads the (( … )) command raw up to `))`, so there a `<<`
      // in a nested $( ) is no heredoc; bash 5 parses it as one ($(( … ))
      // both parse). Fail closed.
      if (stack.some((s) => s.arithCmd) && !lost) lost = [line, "a heredoc inside (( )) is read differently by bash 3.2 and 5"];
      i = go(at(i, "<<"));
      const strip = at(i + 1, "-") >= 0;
      if (strip) i = go(at(i + 1, "-"));
      i = readDelimiter(i + 1, strip);
    } else if ((c === "<" || c === ">") && at(i + 1, "(") >= 0) {
      // Glued to text before it (-sd,<(…)), it stays part of that word.
      startWord();
      i = go(at(i + 1, "("));
      open(")", false);
      top().procsub = c;
    } else if (c === "(") {
      if (afterDollar()) {
        // $( … ): the output becomes (part of) a word of this command. It
        // runs commands even inside arithmetic; $(( … )) is arithmetic.
        cur = cur.slice(0, -1);
        open(")", true, at(i + 1, "(") >= 0);
      } else {
        // (( … )) is arithmetic, and so is a ( … ) inside it.
        endSeg();
        const arithCmd = !inArith() && at(i + 1, "(") >= 0;
        open(")", false, inArith() || arithCmd);
        top().arithCmd = arithCmd;
      }
    } else if (c === "{" && afterDollar()) {
      cur = cur.slice(0, -1);
      openParam(i);
    } else if (c === "}" && inParam()) {
      close();
    } else if (c === ")") {
      if (closes(")")) close();
      else endSeg();
    } else if (c === "`") {
      // The output joins the word it sits in, as with $( ).
      startWord();
      i = backticks(false, inParam() && top().dq);
      cur += "$";
      have = true;
    } else if ("|;&".includes(c)) endSeg();
    // In arithmetic bash reads `#` as text, not a comment.
    else if (c === "#" && !have && !inArith()) {
      // A comment runs to the end of the line.
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else {
      startWord();
      if (c === "$") bareDollar = afterDollar() ? -1 : i;
      cur += c;
      have = true;
    }
  }
  endSeg();
  if (!lost) {
    if (q && q !== "body") lost = [qLine, "a quote never closes"];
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
    if (/^[<>]\(/.test(w)) return false;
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
