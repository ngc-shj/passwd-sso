#!/usr/bin/env bash
# Detect E2E test selectors that may break due to source code changes.
#
# Checks two categories against the current git diff (main...HEAD):
#   1. Deleted/renamed route paths referenced in E2E page.goto() calls
#   2. Removed CSS class combinations used in E2E .locator() selectors
#
# Usage: bash scripts/check-e2e-selectors.sh [base-branch]
#   base-branch defaults to "main"

set -euo pipefail
# Pathname expansion OFF. Every unquoted expansion in this file splits a
# newline-separated list that came from `git diff --name-only` or a grep over
# the tree — App Router paths, which are full of `[locale]`, `[id]`, `[teamId]`.
# With globbing on, a bracket expression that matches a real file expands to
# that file and the gate then checks a path nobody changed. Nothing here wants a
# pattern; `case` and `[[ ]]` matching are unaffected by this.
set -f

BASE="${1:-main}"
E2E_DIR="e2e"

# The whole gate is scoped to this directory. If it is absent every block below
# is skipped and the script still prints "No E2E selector issues detected" — a
# gate that examined nothing must not be spelled the same as one that found
# nothing, which is the defect this file has already been fixed for twice.
if [ ! -d "$E2E_DIR" ]; then
  printf '  ERROR: %s/ not found; the E2E selector checks did not run.\n' "$E2E_DIR" >&2
  printf '         Refusing to report success. Update E2E_DIR if the suite moved.\n' >&2
  exit 1
fi

RED='\033[0;31m'
YELLOW='\033[0;33m'
BOLD='\033[1m'
RESET='\033[0m'

# Fail loud if the base ref does not resolve (shallow clone, gitless tree, or a
# CI checkout that did not fetch main). Every diff below is wrapped in `|| true`,
# so a missing base ref would otherwise make every check silently pass — the
# guard would report green while inspecting nothing. Mirror the fail-closed
# preamble of check-test-hygiene.sh (exit 2 = environment error, distinct from
# exit 1 = selector breakage detected).
if ! git rev-parse --verify --quiet "$BASE" >/dev/null; then
  printf "${RED}check-e2e-selectors: base ref '%s' not found. Pass the base branch as \$1 or fetch it (e.g. shallow clone / gitless tree).${RESET}\n" "$BASE" >&2
  exit 2
fi

warnings=0

warn() {
  printf "${YELLOW}  ⚠ %s${RESET}\n" "$1"
  warnings=$((warnings + 1))
}

# ── 1. Route path check ──────────────────────────────────────
#
# Extract deleted route page files from the diff, then check if
# any E2E file references that route path.

printf "${BOLD}▸ Checking deleted/moved route paths vs E2E tests${RESET}\n"

# Find deleted or moved page.tsx files under src/app/. --no-renames: with rename
# detection a `git mv` of a page is reported as R, never D, so a moved route
# still referenced by a spec would pass silently. Without it the old path is a D.
deleted_pages=$(git diff "${BASE}...HEAD" --diff-filter=D --name-only --no-renames \
  | grep -E '^src/app/.*page\.tsx$' || true)

if [ -n "$deleted_pages" ]; then
  for page_file in $deleted_pages; do
    # Convert file path to route path:
    #   src/app/[locale]/dashboard/settings/account/page.tsx
    #   → /dashboard/settings/account
    route=$(echo "$page_file" \
      | sed 's|^src/app/\[locale\]/||' \
      | sed 's|/page\.tsx$||' \
      | sed 's|^|/|')

    # Search E2E files for this route (with or without locale prefix)
    if grep -rq "$route" "$E2E_DIR/" 2>/dev/null; then
      # Filter out files marked with intentional-reference exemption comment.
      # Use case: tests that assert deleted URLs return 404 (regression guard
      # against accidental redirect re-introduction) intentionally reference
      # the deleted route. Mark the test file with:
      #   // e2e-selectors:expected-deleted-routes
      filtered_files=""
      while IFS= read -r f; do
        [ -z "$f" ] && continue
        if ! grep -q "e2e-selectors:expected-deleted-routes" "$f"; then
          filtered_files="${filtered_files:+$filtered_files,}$f"
        fi
      done < <(grep -rl "$route" "$E2E_DIR/" 2>/dev/null)
      if [ -n "$filtered_files" ]; then
        warn "Deleted route '$route' is still referenced in: $filtered_files"
      fi
    fi
  done
fi

# ── 2. CSS class selector check ──────────────────────────────
#
# Extract CSS class selectors used in E2E .locator() calls,
# then check if any of those classes were removed from changed source files.

printf "${BOLD}▸ Checking CSS class selectors in E2E vs source changes${RESET}\n"

# Extract unique CSS class patterns from E2E locator() calls
# Matches patterns like: .locator(".px-4.py-3") or .locator('.border.rounded-md')
e2e_class_selectors=$(grep -rohE '\.locator\([[:space:]]*["'"'"'](\.[a-zA-Z0-9_-]+)+["'"'"']' "$E2E_DIR/" \
  | sed -E "s/.*\.locator\([[:space:]]*[\"']//; s/[\"']$//" \
  | sort -u || true)

# Get the full list of changed .tsx source files (reused by checks 2, 3, 5, 6, 7).
# --no-renames lists a renamed file under both paths; with rename detection only
# the new path is listed, the scoped diffs below see the file as wholly added,
# and a selector dropped during the move never shows up as a removed line.
changed_src=$(git diff "${BASE}...HEAD" --name-only --no-renames \
  | grep -E '^src/.*\.tsx$' \
  | grep -v '\.test\.' \
  | grep -v '__tests__' || true)

if [ -n "$e2e_class_selectors" ]; then

  if [ -n "$changed_src" ]; then
    # Get removed lines from the diff (lines starting with -)
    removed_classes=$(git diff "${BASE}...HEAD" -- $changed_src \
      | grep -E '^\-.*className=' \
      | grep -v '^\-\-\-' || true)

    for selector in $e2e_class_selectors; do
      # Split compound selector (.border.rounded-md.p-3) into individual classes
      classes=$(echo "$selector" | tr '.' ' ' | xargs)
      for cls in $classes; do
        [ -z "$cls" ] && continue
        # Check if this class appears in removed lines but NOT in added lines
        if grep -q "\b${cls}\b" 2>/dev/null <<<"$removed_classes"; then
          # Verify it's actually gone (not just moved)
          added_with_class=$(git diff "${BASE}...HEAD" -- $changed_src \
            | grep -E '^\+.*className=.*\b'"${cls}"'\b' \
            | grep -vE '^\+\+\+' || true)
          if [ -z "$added_with_class" ]; then
            ref_files=$(grep -rl "\\.$cls" "$E2E_DIR/" 2>/dev/null | tr '\n' ', ' | sed 's/,$//')
            warn "CSS class '$cls' removed from source but used in E2E selector '$selector' in: $ref_files"
          fi
        fi
      done
    done
  fi
fi

# ── 3. data-testid check ─────────────────────────────────────
#
# Check if any data-testid values used in E2E were removed from source.

printf "${BOLD}▸ Checking data-testid attributes vs source changes${RESET}\n"

e2e_testids=$(grep -rohE "data-testid=[\"'][^\"']+[\"']" "$E2E_DIR/" \
  | sed -E "s/data-testid=[\"']//; s/[\"']$//" \
  | sort -u || true)

if [ -n "$e2e_testids" ] && [ -n "$changed_src" ]; then
  for testid in $e2e_testids; do
    # Check if this testid was removed from any source file
    removed=$(git diff "${BASE}...HEAD" -- $changed_src \
      | grep -E '^\-.*data-testid=.*'"$testid" \
      | grep -v '^\-\-\-' || true)
    if [ -n "$removed" ]; then
      added=$(git diff "${BASE}...HEAD" -- $changed_src \
        | grep -E '^\+.*data-testid=.*'"$testid" \
        | grep -vE '^\+\+\+' || true)
      if [ -z "$added" ]; then
        ref_files=$(grep -rl "$testid" "$E2E_DIR/" 2>/dev/null | tr '\n' ', ' | sed 's/,$//')
        warn "data-testid='$testid' removed from source but used in E2E: $ref_files"
      fi
    fi
  done
fi

# ── 4. Deleted export/component name check ───────────────────
#
# When a component or function is removed from source, E2E page objects
# may still reference it by name (e.g. ManageSection deleted →
# expandManageSection in E2E breaks).

printf "${BOLD}▸ Checking deleted exports/components referenced in E2E${RESET}\n"

# Extract names from removed "export function/class/const" lines.
# Use grep -oE so only the matched substring (not the full line) is kept —
# otherwise `export type { X }` style lines fail sed substitution and leak
# stray tokens like `{`, `}`, `from` into the identifier list.
removed_exports=$(git diff "${BASE}...HEAD" -- 'src/**/*.tsx' 'src/**/*.ts' \
  | grep -E '^\-.*export (function|class|const|interface|type) ' \
  | grep -vE '^---' \
  | grep -oE 'export (function|class|const|interface|type) [A-Za-z0-9_]+' \
  | awk '{print $NF}' \
  | sort -u || true)

# Check if added lines re-introduce the same export (renamed, not deleted)
# NOTE: anchor the +++/--- header filter with -E '^\+\+\+' — bare BRE `^\+\+\+`
# is interpreted by GNU grep as the "one or more" extension and silently matches
# every +-prefixed line, yielding an empty result and false-positive deleted-export
# warnings.
added_exports=$(git diff "${BASE}...HEAD" -- 'src/**/*.tsx' 'src/**/*.ts' \
  | grep -E '^\+.*export (function|class|const|interface|type) ' \
  | grep -vE '^\+\+\+' \
  | grep -oE 'export (function|class|const|interface|type) [A-Za-z0-9_]+' \
  | awk '{print $NF}' \
  | sort -u || true)

for name in $removed_exports; do
  # Skip if re-exported under the same name
  if grep -qx "$name" <<<"$added_exports"; then
    continue
  fi
  # Look for the symbol inside an actual import statement only — not local
  # variables, comments, or substring matches. The previous bare-substring
  # check produced false positives on short export names like `hash` that
  # collide with column names (`master_password_server_hash`), local
  # variables (`const hash = ...`), and English nouns in comments ("auth
  # hash").
  #
  # Patterns matched (TS/JS module syntax):
  #   import { Name } from "..."
  #   import { Name as Alias } from "..."
  #   import { A, Name, B } from "..."
  #   import Name from "..."
  #   import * as Name from "..."
  #   const { Name } = require("...")
  #   import("...").then(({ Name }) => ...)
  import_pattern="(import\\b[^;]*\\b${name}\\b|require\\b[^;]*\\b${name}\\b)"
  if grep -rEq "$import_pattern" "$E2E_DIR/" 2>/dev/null; then
    ref_files=$(grep -rElq "$import_pattern" "$E2E_DIR/" 2>/dev/null \
                || grep -rEl "$import_pattern" "$E2E_DIR/" 2>/dev/null \
                | tr '\n' ', ' | sed 's/,$//')
    warn "Deleted export '$name' is still imported by E2E: $ref_files"
  fi
done

# ── 5. aria-label check ───────────────────────────────────────
#
# E2E uses getByRole("button", { name: "..." }) which matches aria-label.
# If an aria-label value is removed/changed, E2E selectors break.

printf "${BOLD}▸ Checking aria-label changes vs E2E selectors${RESET}\n"

# Extract aria-label values used in E2E (from { name: "..." } or { name: /.../ })
e2e_aria_names=$(grep -rohE 'name:[[:space:]]*["'"'"'/][^"'"'"'/]+["'"'"'/]' "$E2E_DIR/" \
  | sed -E "s/name:[[:space:]]*[\"'/]//; s/[\"'/]$//" \
  | grep -v '|' \
  | sort -u || true)

if [ -n "$e2e_aria_names" ] && [ -n "$changed_src" ]; then
  removed_aria=$(git diff "${BASE}...HEAD" -- $changed_src \
    | grep -E '^\-.*aria-label=' \
    | grep -v '^\-\-\-' || true)

  if [ -n "$removed_aria" ]; then
    for name in $e2e_aria_names; do
      [ ${#name} -lt 3 ] && continue
      if grep -qi "$name" 2>/dev/null <<<"$removed_aria"; then
        added_aria=$(git diff "${BASE}...HEAD" -- $changed_src \
          | grep -E '^\+.*aria-label=.*'"$name" \
          | grep -vE '^\+\+\+' || true)
        if [ -z "$added_aria" ]; then
          ref_files=$(grep -ril "$name" "$E2E_DIR/" 2>/dev/null | tr '\n' ', ' | sed 's/,$//')
          warn "aria-label containing '$name' removed from source but used in E2E: $ref_files"
        fi
      fi
    done
  fi
fi

# ── 6. id attribute check ────────────────────────────────────
#
# E2E uses #id selectors (e.g. #title, #password, #unlock-passphrase).
# If an id is removed, those selectors break.

printf "${BOLD}▸ Checking id attribute changes vs E2E selectors${RESET}\n"

# Extract #id selectors from E2E (from locator("#foo") or page.locator("#foo"))
e2e_ids=$(grep -rohE '#[a-zA-Z][a-zA-Z0-9_-]+' "$E2E_DIR/" \
  | sed 's/^#//' \
  | sort -u || true)

if [ -n "$e2e_ids" ] && [ -n "$changed_src" ]; then
  removed_ids=$(git diff "${BASE}...HEAD" -- $changed_src \
    | grep -E '^\-.*\bid=' \
    | grep -v '^\-\-\-' || true)

  if [ -n "$removed_ids" ]; then
    for id in $e2e_ids; do
      [ ${#id} -lt 2 ] && continue
      if grep -q "\"${id}\"" 2>/dev/null <<<"$removed_ids"; then
        added_id=$(git diff "${BASE}...HEAD" -- $changed_src \
          | grep -E '^\+.*\bid=.*"'"${id}"'"' \
          | grep -vE '^\+\+\+' || true)
        if [ -z "$added_id" ]; then
          ref_files=$(grep -rl "#${id}" "$E2E_DIR/" 2>/dev/null | tr '\n' ', ' | sed 's/,$//')
          warn "id='$id' removed from source but used as #$id in E2E: $ref_files"
        fi
      fi
    done
  fi
fi

# ── 7. data-slot attribute check ─────────────────────────────
#
# shadcn/ui uses data-slot for component identification.
# E2E heavily relies on [data-slot='card'], [data-slot='select-trigger'], etc.

printf "${BOLD}▸ Checking data-slot attribute changes vs E2E selectors${RESET}\n"

e2e_slots=$(grep -rohE "data-slot=[\"'][^\"']+[\"']" "$E2E_DIR/" \
  | sed -E "s/data-slot=[\"']//; s/[\"']$//" \
  | sort -u || true)

if [ -n "$e2e_slots" ] && [ -n "$changed_src" ]; then
  for slot in $e2e_slots; do
    removed=$(git diff "${BASE}...HEAD" -- $changed_src \
      | grep -E '^\-.*data-slot=.*'"$slot" \
      | grep -v '^\-\-\-' || true)
    if [ -n "$removed" ]; then
      added=$(git diff "${BASE}...HEAD" -- $changed_src \
        | grep -E '^\+.*data-slot=.*'"$slot" \
        | grep -vE '^\+\+\+' || true)
      if [ -z "$added" ]; then
        ref_files=$(grep -rl "data-slot.*$slot" "$E2E_DIR/" 2>/dev/null | tr '\n' ', ' | sed 's/,$//')
        warn "data-slot='$slot' removed from source but used in E2E: $ref_files"
      fi
    fi
  done
fi

# ── 8. i18n value change vs E2E regex selectors ─────────────
#
# E2E tests use regex patterns like /Revoke|失効/i in getByRole({ name })
# and filter({ hasText }). When a messages/ja/*.json value changes, these
# regexes may stop matching.
#
# Approach: extract Japanese strings from E2E regex patterns, then check
# if any appear in the "removed" side of the i18n diff.

printf "${BOLD}▸ Checking i18n value changes vs E2E regex selectors${RESET}\n"

# `set -o pipefail` reports the RIGHTMOST non-zero status, so an upstream grep
# failing with 2 is masked by a downstream grep returning 1 ("matched nothing").
# Each grep therefore runs on its own, and its status is read before the next
# stage: 1 is a legitimate empty result, >=2 means the scan did not run and must
# not be spelled the same as success.
grep_or_die() {  # grep_or_die <label> <grep args...>   (input on stdin)
  local label="$1"; shift
  local out rc
  set +e
  out=$(grep "$@")
  rc=$?
  set -e
  if [ "$rc" -gt 1 ]; then
    printf '  ERROR: %s — grep exited %s; this check did not run.\n' "$label" "$rc" >&2
    printf '         Refusing to report success.\n' >&2
    exit 1
  fi
  printf '%s' "$out"
}

# Get removed Japanese values from messages/ja/ diff (old values that were replaced)
ja_diff=$(git diff "${BASE}...HEAD" -- 'messages/ja/*.json')
i18n_removed_lines=$(printf '%s\n' "$ja_diff" | grep_or_die "i18n ja removed-line scan" -E '^\-\s*"[^"]+"\s*:\s*"')
i18n_removed_lines=$(printf '%s\n' "$i18n_removed_lines" | grep_or_die "i18n ja ----header filter" -v '^\-\-\-')
i18n_removed_ja=$(printf '%s\n' "$i18n_removed_lines" \
  | sed -E 's/^\-[[:space:]]*"[^"]+"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' \
  | sort -u)

if [ -n "$i18n_removed_ja" ] && [ -d "$E2E_DIR" ]; then
  # Extract Japanese text fragments from E2E regex patterns
  # Matches: /English|日本語/i, /English|日本語1|日本語2/i, hasText: /日本語/
  # Split regex alternatives on '|', keep only those containing Japanese chars
  # Unicode code points, not literal bracket ranges: `[ぁ-ん]` and friends are a
  # COLLATION range, and under C.UTF-8 glibc rejects them with
  # "grep: Invalid collation character". Combined with a `|| true` that swallowed
  # the failure, this whole check silently examined nothing and still printed
  # "No E2E selector issues detected" with exit 0.
  # perl, not `grep -P`: BSD grep (macOS) has no -P, so the gate errored out on
  # every macOS run whose diff touched messages/ja. -CSD decodes stdin as UTF-8
  # regardless of LC_ALL; without it a `C` locale treats the bytes as latin-1
  # and never matches the >255 code points.
  ja_filter() {
    local out rc
    set +e
    out=$(perl -CSD -ne 'print if /[\x{3040}-\x{309F}\x{30A0}-\x{30FF}\x{4E00}-\x{9FFF}\x{FF21}-\x{FF3A}]/')
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
      printf '  ERROR: E2E Japanese-literal filter — perl exited %s; this check did not run.\n' "$rc" >&2
      printf '         Refusing to report success.\n' >&2
      exit 1
    fi
    printf '%s' "$out"
  }

  # Two separate stages, each checked: the recursive scan of e2e/ and the
  # Japanese-literal filter. Piping them together would let pipefail hide a
  # failed scan behind the filter's "matched nothing".
  e2e_regex_literals=$(grep_or_die "E2E regex-literal scan" -roE '/[^/]+/' "$E2E_DIR/")
  e2e_candidates=$(printf '%s\n' "$e2e_regex_literals" \
    | sed 's|^[^:]*:||' \
    | tr '|' '\n' \
    | sed 's|^/||; s|/$||; s|/[gi]*$||')
  e2e_ja_raw=$(printf '%s\n' "$e2e_candidates" | ja_filter)

  # Keep the anchors: /^使用$/ must be compared as an exact label, not as a
  # substring that any removed help text containing 使用 would "match".
  e2e_ja_patterns=$(printf '%s\n' "$e2e_ja_raw" | sort -u)

  # Every value currently in messages/ja — the E2E regex is only broken if it
  # no longer matches ANY of them, whatever the diff removed.
  # `set -f` is on, so list the files with find, and refuse to report success
  # if there are none or the scan fails — an empty haystack would suppress
  # every warning below.
  if [ ! -d messages/ja ]; then
    printf '  ERROR: messages/ja/ not found; this check did not run.\n' >&2
    printf '         Refusing to report success.\n' >&2
    exit 1
  fi
  ja_files=$(find messages/ja -name '*.json' -type f | sort)
  if [ -z "$ja_files" ]; then
    printf '  ERROR: no messages/ja/*.json found; this check did not run.\n' >&2
    exit 1
  fi
  ja_pairs=""
  while IFS= read -r ja_file; do
    pairs=$(grep_or_die "ja value scan ($ja_file)" -hoE '"[^"]+"[[:space:]]*:[[:space:]]*"[^"]*"' "$ja_file")
    ja_pairs+="$pairs"$'\n'
  done <<<"$ja_files"
  current_ja_values=$(printf '%s' "$ja_pairs" | sed -E 's/^"[^"]+"[[:space:]]*:[[:space:]]*"(.*)"$/\1/')
  if [ -z "$current_ja_values" ]; then
    printf '  ERROR: no values extracted from messages/ja; this check did not run.\n' >&2
    exit 1
  fi

  # ja_matches <core> <exact:0|1> <haystack>
  ja_matches() {
    if [ "$2" = 1 ]; then grep -qxF -- "$1" <<<"$3"; else grep -qF -- "$1" <<<"$3"; fi
  }

  if [ -n "$e2e_ja_patterns" ]; then
    while IFS= read -r raw_pattern; do
      [ -n "$raw_pattern" ] || continue
      exact=0
      case "$raw_pattern" in ^*\$) exact=1 ;; esac
      ja_pattern=$(printf '%s' "$raw_pattern" | sed 's/[\^$]//g')
      # Skip very short patterns (single character) — too noisy
      [ "$(echo -n "$ja_pattern" | wc -m)" -lt 2 ] && continue

      if ja_matches "$ja_pattern" "$exact" "$i18n_removed_ja" \
        && ! ja_matches "$ja_pattern" "$exact" "$current_ja_values"; then
        ref_files=$(grep -rlF -- "$ja_pattern" "$E2E_DIR/" 2>/dev/null | tr '\n' ', ' | sed 's/,$//')
        warn "i18n value '$ja_pattern' was changed in messages/ja/ but is still used in E2E regex: $ref_files"
      fi
    done <<<"$e2e_ja_patterns"
  fi
fi

# ── Summary ──────────────────────────────────────────────────

echo ""
if [ "$warnings" -gt 0 ]; then
  printf "${YELLOW}${BOLD}⚠ %d potential E2E breakage(s) detected.${RESET}\n" "$warnings"
  printf "${YELLOW}  Review the warnings above and update E2E tests if needed.${RESET}\n"
  exit 1
else
  printf "  No E2E selector issues detected.\n"
  exit 0
fi
