# Code Review: pre-pr-macos-portability
Date: 2026-12-19
Review round: 10 (code)

Two branches were reviewed together, because the second exists to make the first pushable:

- **A** — passwd-sso `fix/pre-pr-macos-portability` (commit `eba9d5e36` + review fixes): `scripts/pre-pr.sh` and its self-tests failed on macOS (BSD `paste`, no `grep -P`, bash 3.2, APFS case-insensitivity, `/var` → `/private/var`), so the Claude push hook blocked every push from a Mac.
- **B** — claude-code-config `fix/pre-pr-push-target` (`hooks/check-pre-pr.sh`, `tests/check-pre-pr.bats`): the push hook gated `$CLAUDE_PROJECT_DIR`'s tree whatever was pushed, so a push from another worktree, or of a branch other than HEAD, was verified against the wrong tree.

Round 1 is recorded first (findings, then its Resolution Status); rounds 2 to 10 follow under "Round 2" to "Round 10".

## Changes from Previous Round
Round 1: initial review. Three expert sub-agents (functionality, security, testing) reviewed both branches; seed pre-screening was unavailable.

Round 2: the round-1 redesign of B (`64b32ae`) still replaced the project directory with the replayed tree whenever it judged the replay exact. Security and functionality both broke that invariant with commands whose shell meaning the text does not show (control flow, `GIT_DIR`, unrecognised push forms, path resolution), so the design changed: the project directory and the start tree are always gated, and the replay only adds. A's static gate missed the most common quoted form. All round-1 resolutions held; nothing resolved in round 1 reopened.

## Functionality Findings
A: no Critical/Major findings.

- **F1 [Major] (B)** Quoted arguments either skipped the gate (`git -C "dir with space" push`, `git -c "k=v w" push` — the verb regex stopped at the space) or gated the wrong tree (quotes stripped, then word-split).
- **F2 [Major] (B)** A non-branch source (`<sha>:main`, `HEAD~1:main`, a tag on an older commit) was pushed while HEAD was what got verified.
- **F3 [Major] (B)** Only the first push segment of a command was resolved; later pushes shipped unverified.
- **F4 [Minor] (B)** A backslash line continuation hid the refspec.
- **F5 [Minor] (B)** Chained `cd`, `pushd`, `--git-dir`, and the hook's `$PWD` instead of the input's `.cwd` resolved the wrong directory.
- **F6 [Minor] (B)** `-H` inside a quoted `gh pr create --title` caused a false block.
- **F7 [Minor] (B)** Block guidance printed `git switch refs/heads/<x>`, which git rejects.
- **F8 [Minor] (B)** `check-pre-pr.sh run` verified the project dir, not the worktree it was run from.
- **F9 [Minor] (A)** The `backup-db.sh` cleanup comment described the bash 3.2 stale-buffer corruption in the wrong order (the warning is appended after the pid, not before it).

## Security Findings
A: no findings.

- **S-B1 [Critical] (B)** Regression against `origin/main`: the parser took its directory from any earlier `cd` (including one inside `( … )`), stopped at the first push, and then gated only that tree. A command such as `(cd $CLEAN && git status) ; git push origin HEAD` pushed the project HEAD with a green gate from a decoy worktree, where the old hook blocked it.
- **S-B2 [Major] (B)** Retargeting to a worktree with no executable `scripts/pre-pr.sh` exited 0 silently (control reach extended, R52).
- **S-B3 [Minor] (B)** The refspec block recognised only literal local-branch names (rev expressions, shas, tags, `$VAR`, globs, backslashes and later segments passed).
- **S-B4 [Minor] (B)** Relative paths resolved against the hook's `$PWD`, not `.cwd` (same as F5).
- **S-B5 [Minor] (B)** Pre-existing: `PUSH_REGEX` missed separated option values; the gate checks the working tree at hook time, not the commit that is sent (R51).

## Testing Findings
- **T-B1 [Major] (B)** 7 of 13 parser/regex clauses survived single-clause mutation; no bats test failed (Remedy Floor clause 2).
- **T-B2 [Minor] (B)** The widened `PUSH_REGEX` had no negative pair, and `git -c push.default=x status` became a false positive.
- **T-B3 [Minor] (B)** Text inside a quoted argument (`git commit -m 'fix git push origin other'`) was parsed as a push and hard-blocked.
- **T-B4 [Minor] (B)** `git push --repo origin other` counted `other` as the remote.
- **T-B5 [Minor] (B)** Push-target fixtures in `$TMPREPO/..` leaked when an assertion failed (cleanup was not in `teardown`).
- **T-B6 [Minor] (B)** Retarget tests pinned the cwd, not that the pushed worktree's own copy of the script ran.
- **T-B7 [Minor] (B)** The `--delete` allow test did not assert the gate still ran.
- **T-A1 [Minor] (A)** The BSD/bash 3.2 fixes can go red only on macOS; Linux CI cannot see a regression. Suggested a static portability gate with a self-test.
- **T-A2 [Minor] (A)** The backup-db bash 3.2 regression test ran under whichever `bash` came first in `PATH`.
- **T-A3 [Minor] (A)** The case-sensitivity skip in `check-raw-sql-usage.test.mjs` was silent; it should fail loudly under CI.
- **T-A4 [Minor] (A)** The `ja_filter` perl-failure branch had no test.

## Adjacent Findings
T-B3 and T-B4 were tagged Adjacent: Functionality and were handled with the functionality findings.

## Quality Warnings
None. Every finding carried a reproduction command or a mutation result.

## Recurring Issue Check
### Functionality expert
- R3 (pattern propagation): F8. A's `paste` / `grep -P` propagation checked, no issue.
- R16 (dev/CI parity): no issue; Linux CI path unchanged, the case-sensitive row still runs on Linux, perl is present on ubuntu.
- R29 (rationale accuracy): F9.
- R33 (CI gate reach): no issue; the e2e-selectors filter fails closed when perl exits non-zero.
- R44 (exit status through a lossy channel): no issue.
- R47 (surface form vs interpreter meaning): F1, F4, F6.
- R48: F2.
- R49 (claim stronger than implementation): F1, F3.
- R50, R51: no issue.
- R52: F1.
- R1, R2, R4–R15, R17–R28, R30–R32, R34–R43, R45, R46, R53–R57: N/A.

### Security expert
- R3: S-B3 (first segment only).
- R33 (fail-open on missing input): S-B2.
- R43 (fix-induced boundary widening): S-B1.
- R44: OK for A (`ja_filter`, `grep_or_die`) and B's block path.
- R47: S-B3.
- R48: S-B1, S-B3.
- R49: S-B5.
- R50: S-B3.
- R51: S-B5.
- R52: S-B1, S-B2.
- R1, R2, R4–R32, R34–R42, R45, R46, R53–R57: N/A or no issue.
- RS1, RS2, RS5: N/A.
- RS3 (untrusted input to a security decision): S-B1, S-B3 — agent-written command text decides which tree is gated.
- RS4: OK (nothing is evaluated; the block reason goes through `jq -Rs`).
- RS6 (gate bypass): S-B1.

### Testing expert
- R16: no other `grep -P` / operand-less `paste -s` in `scripts/`.
- R33: T-A1, T-A2; B has no CI at all.
- R44: T-A3, T-A4.
- R1–R15, R17–R32, R34–R43, R45–R57: N/A (testing scope).
- RT1, RT3, RT4, RT6, RT9: N/A or OK.
- RT2: T-B6, T-B7.
- RT5: T-B1, T-B4.
- RT7: T-B1, T-A4.
- RT8: T-B1, T-B2.
- RT10: T-A1, T-A2, T-A3.
- RT11: T-B5.

## Environment Verification Report
N/A — no environment constraints declared in Phase 1 (Phase 3 standalone review). Verification was local on macOS (Darwin 25.6, `/bin/bash` 3.2.57), the platform the branches target:

- A: `npx vitest run` with `PATH=/opt/homebrew/opt/libpq/bin:$PATH` — 1304 files, 28693 passed, 5 skipped; `npx next build` exit 0.
- B: `bats tests/check-pre-pr.bats` — 115/115.

## Resolution Status

### S-B1 [Critical] Decoy-tree push passes the gate — fixed
- Action: replaced first-segment parsing with a quote-aware tokenizer and a replay of every segment (`_tokenize`, `_replay_element`, `resolve_push_target`). Fail-safe precedence: whenever the replay is inexact (subshells, `pushd`, `$`/backticks, `sh -c`, `||`, `&`, unresolvable `cd`, foreign repository), the hook gates the **union** of the project dir and the start cwd's tree plus every recorded tree. It never gates fewer trees than the old hook. Alternatives searched: gating only the resolved tree (the regression itself), and blocking every ambiguous command (rejected: it blocks ordinary `cd x && …` chains that the old hook allowed).
- Modified file: `hooks/check-pre-pr.sh` (B) `resolve_push_target`, `_tokenize`, `_replay_element`, `_chdir`.

### S-B2 [Major] Missing script in the retarget tree exits 0 — fixed
- Action: when the project has an executable `scripts/pre-pr.sh` and a gated tree does not, the push is blocked, naming the tree. Projects without the script still pass.
- Modified file: `hooks/check-pre-pr.sh` (B), hook main (`REPO_HAS_SCRIPT`).

### F1 / F6 / T-B3 Quoting — fixed
- Action: the tokenizer honours quotes and escapes. The verb regex accepts quoted option values. `-t/--title/-b/--body/…` consume their value, so text inside a quoted argument is never a push segment (it still runs the project gate, as before).

### F2 / S-B3 Non-branch sources — fixed
- Action: each source is resolved with `rev-parse -q --verify "<src>^{commit}"`. Any revision different from the pushing tree's HEAD blocks. Patterns block. `--all/--mirror/--branches` block. Guidance names `git switch <branch>` or `git switch --detach <src>` (F7).

### F3 Only the first push — fixed
- Action: every recorded push / `gh pr create` segment is checked; every tree is gated, and a failure names the tree when several run.

### F4 Line continuation — fixed (tokenizer joins `\`-newline).

### F5 / S-B4 Directory resolution — fixed
- Action: the replay starts at the input's `.cwd`, follows chained `cd` and `git -C`, and handles `~`. `pushd`/`popd`, `cd -`, `--git-dir` and `--work-tree` mark the replay inexact (union). A literal `cd`/`-C` target that does not exist when the command starts blocks with guidance.

### F7 Guidance — fixed (see F2).

### F8 Run mode — fixed
- Action: `run_direct` verifies the worktree it is run from when it belongs to the project's repository.

### F9 Comment order — fixed
- Modified file: `scripts/backup-db.sh` (A) `cleanup` comment.

### T-B1 Mutation survivors — fixed
- Action: added deny/allow pairs per clause and a mutation runner (one literal replacement per mutant on a scratch copy). After the redesign 28 mutants were run (M01–M29, M23 dropped as equivalent). The first run left four survivors (M12, M24, M28, M29). Investigating M24 found a harness defect, recorded below. With it fixed and three tests added, **all 28 are killed**.
- **Found while fixing — vacuous `[[ ]]` assertions on macOS (B):** bats runs under `/usr/bin/env bash`, which is `/bin/bash` 3.2 on this host. bash < 4.1 does not apply errexit to a failing `[[ ]]`, so any standalone `[[ … ]]` assertion that is not the last line of a test asserted nothing locally. The M24 mutant produced a block that the `[[ "$output" != *'"decision"'* ]]` line should have failed on, and the test stayed green. All 127 such lines in `tests/check-pre-pr.bats` now carry `|| return 1`, with a header comment explaining why; the suite is 115/115 with them.
- Modified file: `tests/check-pre-pr.bats` (B).

### T-B2 Regex negative pair — fixed
- Action: `-c`/`-C` take their value only through the value branch, so `push` given as an option value is not the verb; allow tests added.

### T-B4 `--repo` — rejected
- Reason: git-push(1): "`--repo=<repository>` … if both are specified, the command-line argument takes priority". In `git push --repo origin other`, `other` is the repository argument, not a refspec. The hook now treats `--repo` as consuming its value, and the test `--repo names the repository, so the next word is not a refspec` pins that reading.

### T-B5 / T-B6 / T-B7 — fixed
- Action: fixture cleanup moved into `teardown`. The fixture script records both cwd and the script's own tree. The `--delete` test asserts the gate ran.

### T-A1 Static portability gate — fixed
- Action: new `scripts/checks/check-bsd-portability.mjs` (refuses `grep -P`/`--perl-regexp`, including `grep_*` wrappers, and `paste -s`/`--serial` without a file operand, in `scripts/**/*.sh`; quote- and comment-aware). It fails loudly when it has nothing to scan. Wired into `scripts/pre-pr.sh` as `Static: bsd-portability`. Self-test `scripts/__tests__/check-bsd-portability.test.mjs` has 22 tests; all 13 single-clause mutants are killed. Against main's tree it flags all four original offenders.
- The bash 3.2 cleanup bug cannot be caught statically. T-A2 covers it on macOS hosts.

### T-A2 — fixed
- Action: the stderr-closed cleanup case runs under `PATH`'s bash and, when different and version 3, also under `/bin/bash`.
- Modified file: `scripts/__tests__/backup-db.test.mjs` (A).

### T-A3 — fixed
- Action: the probe uses its own temporary directory, removed in `finally`. Under `CI` a case-insensitive tmpdir throws instead of skipping.
- Modified file: `scripts/__tests__/check-raw-sql-usage.test.mjs` (A).

### T-A4 — fixed
- Action: a new case puts a `perl` stub exiting 2 first in `PATH` and expects exit 1 with "this check did not run".
- Modified file: `scripts/__tests__/check-e2e-selectors.test.mjs` (A).

### S-B5 [Minor] Gate checks the working tree, not the commit sent — Accepted (pre-existing)
- **Anti-Deferral check**: pre-existing in unchanged behaviour (the old hook had the same property).
- **Justification**:
  - Worst case: `git commit … && git push` or `git switch other && git push` sends a commit the gate never ran on. The same applies to `push.default=matching`, `remote.*.push` and `--tags`/`--follow-tags`.
  - Likelihood: low for the agent workflow (pre-pr runs on the tree that was just committed); the hook is a safety net and CI is the enforcing gate.
  - Cost to fix: high. Gating the sent commit means a clean checkout or worktree per push, and re-running the full pre-pr there (minutes per push).
- **Orchestrator sign-off**: accepted. The hook header lists these forms as not covered.

### Vacuous `[[ ]]` in the other bats suites of claude-code-config — Out of scope (different feature)
- **Anti-Deferral check**: out of scope (different feature).
- **Justification**:
  - Scope: 44 of the repository's 47 `.bats` files contain standalone `[[ … ]]` assertions. They test other hooks this branch does not touch.
  - Worst case: on a macOS host those assertions are decorative; a regression in another hook passes its suite locally.
  - Likelihood: high that some are vacuous, unknown how many hide real failures. Making them strict may surface failing tests (7 in `round-24-briefs/measure.bats` already fail on `origin/main`).
  - Cost to fix: the edit is mechanical (append `|| return 1`, or run bats under bash ≥ 4.1), but each newly failing test needs triage.
- **Orchestrator sign-off**: tracked as a follow-up for the claude-code-config repository; the suite this branch changes is fixed.

# Round 2

## Functionality Findings (round 2)
- **F-R2-1 [Critical] (B)** A `cd` after a reserved word (`then cd X`, `do cd X`, `! cd X`) was not replayed, yet the replay counted as exact: `if true; then cd P; fi; <push>` from a worktree gated only the worktree.
- **F-R2-2 [Major] (B)** A push the replay did not recognise (`/usr/bin/git`, `nice -n 5`, `caffeinate`, a push after `then`) was dropped once another push was recorded.
- **F-R2-3 [Major] (B)** `GIT_DIR=` / `GIT_WORK_TREE=` prefixes and `export GIT_DIR` were not treated like `--git-dir`.
- **F-R2-4 [Major] (B)** A project directory below its repository's toplevel blocked every push, because trees were looked up at the toplevel.
- **F-R2-5 [Minor] (B)** Sources were split at `{` (`HEAD@{1}`, `other@{0}`), and sources spelled with an expansion skipped the non-HEAD check.
- **F-R2-6 [Minor] (B)** Run mode exited 0 in a worktree without the project's script; hook mode blocks that.
- **F-R2-7 [Minor] (B)** False blocks on `cd --`, a `--delete` after the refspec, and a backslash inside double quotes.
- **F-R2-8 [Minor] (B)** The start cwd was resolved physically, but bash's `cd ..` is logical.
- **F-R2-9 [Major] (A)** check-bsd-portability missed `grep -P` / `paste -s` inside a double-quoted `$( … )` or backticks. That is the most common spelling.
- **F-R2-10 [Minor] (A)** Line continuations hid an offender; `paste -sd, <(…)` and `grep -- -P` were false positives.

## Security Findings (round 2)
A: no findings. The CI `ENV_POLLUTION_GUARD` holds, and the gate runs in CI's `PRE_PR_STATIC_ONLY=1` static job.

Each B finding below is a regression against `origin/main`. Every one reproduced with a red project gate and a green decoy worktree. Four of them sent the red commit to a real bare remote.
- **S-R2-1 [Critical]** Replay ignored control flow: `false && cd decoy ; <push>`, a `cd` that fails at runtime, `then` / `!` segments.
- **S-R2-2 [Critical]** `GIT_DIR=$P/.git` as a prefix, or exported, pushed the project HEAD on a decoy gate.
- **S-R2-3 [Major]** Unrecognised push forms were ignored once another push was recorded: `/usr/bin/git`, `$( <push> )` inside a heredoc body.
- **S-R2-4 [Major]** Path resolution diverged from the shell that runs the command:
  - zsh's two-argument `cd`
  - `CDPATH`
  - `cd -P` / `git -C` through a symlink
  - a backslash inside double quotes
  - a `\x1f` inside a word
  - `<<` stripping tabs
- **S-R2-5 [Major]** The matching refspec `:` / `+:` and `--tags` sent refs other than HEAD from an "exact" tree.
- **S-R2-6 [Minor, pre-existing]** Neither hook detects these forms: `git -c alias.p=push p`, configured aliases, `-c remote.*.push`, `-c push.default=matching`.

## Testing Findings (round 2)
- **T-R2-1 [Major] (B)** The never-fewer-trees union was pinned for only some ambiguity sources. Mutants of `||`, `&`, a pipeline `cd`, a quoted `$`, the interpreter list, `--git-dir` and `foreign` each reproduced S-B1.
- **T-R2-2 [Major] (B)** Prefix stripping (`VAR=`, `rtk`, `env`) and `<<-` were unpinned.
- **T-R2-3 [Major] (B)** The per-tree cache loop was never run with a worktree or with more than one tree.
- **T-R2-4 [Minor] (B)** The run-mode retarget guards were unpinned: run from a non-repo dir, run from an unrelated repo.
- **T-R2-5 [Minor] (B)** Untested: bare `cd` → `$HOME`, the `gh pr create` directory, `\x01` strip, `--branches`.
- **T-R2-6 [Minor] (B)** Missing allow pairs: trailing comment, `&>file`, `cd -P`, `cd -`.
- **T-R2-7 [Minor] (B)** `../ptwt-new` was outside the teardown namespace.
- **T-R2-8 [Minor] (A)** In the portability check, the segment separators, path-qualified grep, the `#` clause and the escaped-quote clause survived mutation; the `|` and `;` mutants failed open.
- **T-R2-9 [Minor] (A)** The portability check missed continuations, `paste` without `-s` (BSD needs an operand either way, confirmed: `printf 'a\nb\n' | /usr/bin/paste -d,` prints usage, rc 1), and `/usr/bin/paste`.

## Adjacent Findings (round 2)
F-R2-1/2/3/5/6/8 were tagged Adjacent: Security. They were merged with S-R2-1..5, which share the root cause. T-R2-9 was tagged Adjacent: Functionality and handled with F-R2-10.

## Quality Warnings (round 2)
None. Every finding carried a reproduction command or a mutation result.

## Recurring Issue Check (round 2)
### Functionality expert
- R3: F-R2-6, F-R2-3.
- R16: F-R2-9.
- R29: header claim "no command is gated on fewer trees" (F-R2-1/2/3/8); S-B3 resolution text (F-R2-5).
- R33: F-R2-5, F-R2-6.
- R43: F-R2-1/2/3/8, F-R2-4.
- R44: no issue.
- R47: F-R2-1/3/5/7/8/9.
- R48: F-R2-5.
- R49: F-R2-1/2/5/9.
- R50: F-R2-5.
- R51: unchanged.
- R52: F-R2-4/6.
- Per-tree cache: no issue.
- Others: N/A.
### Security expert
- R43: S-R2-1..5.
- R44: OK (22 odd inputs, no crash).
- R47: S-R2-5.
- R48: S-R2-1/4.
- R49: S-R2-5.
- R50: S-R2-5.
- R51: S-R2-5/6.
- R52: S-R2-1..4.
- R16: B S-R2-4.
- R33: A OK.
- Others: N/A.
- RS3: S-R2-1..6.
- RS4: OK.
- RS6: S-R2-1..5 (regressions), S-R2-6 (pre-existing).
- RS1/2/5: N/A.
### Testing expert
- R16: T-R2-9.
- R33: OK for A; B has no CI.
- R44: OK.
- Others: N/A.
- RT1/3/4/6/9: OK.
- RT2: T-R2-4.
- RT5: T-R2-1/2/3.
- RT7: T-R2-1/2/3/8.
- RT8: T-R2-6/8.
- RT10: no new platform dependence.
- RT11: T-R2-7.

## Environment Verification Report (round 2)
N/A — no environment constraints declared in Phase 1. Local verification on macOS (`/bin/bash` 3.2.57):
- B: `bats tests/check-pre-pr.bats` 140/140.
- A: the check-bsd-portability self-test passes 46/46.
- A: the full `scripts/pre-pr.sh` was run through `check-pre-pr.sh run`, with libpq on `PATH` (see Resolution Status).

## Resolution Status (round 2)

### S-R2-1..5 / F-R2-1/2/3 / T-R2-1 [Critical] Replay judged exact replaced the project dir — fixed by design change
- **Action:** `resolve_push_target` now always adds two trees: the project directory and the start tree (`.cwd`'s worktree). Anything the replay follows is only added on top, so the old hook's tree is gated for every command. This is a direct consequence of the claim, not something enumerated per shell construct.
- **Removed as dead weight:** the "ambiguous" flag (and with it the `foreign` / empty fallbacks).
- **Kept (fail-closed):** the blocks for non-HEAD sources, a missing literal directory, `--all`/`--mirror`/`--branches`, patterns, and a missing script.
- **Alternatives searched:**
  1. Keep replace semantics and enumerate the desync sources. Rejected: they are open-ended (zsh as the user's shell, inherited `CDPATH`, aliases, git's physical chdir). Both experts showed each enumeration leaks.
  2. Declare "exact" only for a single simple `git` command. Rejected: still wrong under zsh and an inherited `CDPATH`.
- **Cost accepted:** a push from a second worktree also runs the project's gate. It is cheap when the opt-in pass cache is enabled and the project tree is unchanged.
- **The replay now models more shell semantics, to cut false blocks and wrong extra trees:**
  - subshells `( … )`, `$( … )`, backticks and `&` jobs do not move the cwd past their end;
  - reserved words and wrappers (`then`, `!`, `nice`, `timeout`, `/usr/bin/git`, …) are seen through;
  - `GIT_DIR`-like assignments or exports, `--git-dir`, `env -C`, `xargs`, `source`/`eval`, two-operand `cd`, `cd -`, bare `pushd`, `popd`, `CDPATH` and expansions make the affected push unfollowable (nothing added, source not judged);
  - `cd` is logical unless `-P`; `git -C` is physical;
  - `<<` and `<<-` are told apart; a backslash inside double quotes is kept unless bash drops it; `\x1f` is stripped.
- **Modified file:** `hooks/check-pre-pr.sh` (B): `resolve_push_target`, `_tokenize`, `_replay_element`, `_relocates`, `_chdir`, `_resolve_dir`, `_lexical`.

### S-R2-5 matching refspec — fixed
- **Action:** `:` and `+:` block, like `--all`. `--tags` / `--follow-tags` stay in the documented "not covered (unchanged)" list. That list is accurate again, now that the project directory is always gated.

### F-R2-4 subdirectory project — fixed
- **Action:** the project's path below its toplevel (`_project_prefix`) is carried to every gated tree, in hook mode and in run mode.

### F-R2-5 brace split — fixed; expansion sources — Accepted
- **Fixed:** `{` / `}` are no longer token separators, so `HEAD@{1}` and `other@{0}` resolve.
- **Anti-Deferral check:** acceptable risk.
  - **Worst case:** `git push origin "$BR"` sends a branch whose tree was not gated. The old hook had the same gap, and the project directory and start tree still run.
  - **Likelihood:** medium, because `"$(git branch --show-current)"` is a common agent spelling. Blocking every expansion source would refuse that ordinary form.
  - **Cost to fix:** evaluating the expansion means executing command text, which is out of bounds for this hook.
  - **Orchestrator sign-off:** listed under "Not covered (unchanged)" in the hook header.

### F-R2-6 / T-R2-4 run mode — fixed
- **Action:** a worktree without the project's script exits 2 with the reason. Tests pin run mode from a non-repo directory and from an unrelated repository (both run the project's gate, rc 1 for a failing script).

### F-R2-7 / F-R2-8 / T-R2-5 / T-R2-6 — fixed
- **Action:**
  - `cd --` is handled.
  - Options are read before refspecs (a trailing `--delete`).
  - The double-quote backslash is kept.
  - `cd ..` is resolved logically.
  - Tests added: bare `cd` → `$HOME`, `cd ~/x`, `gh pr create` after `cd`, `--branches`, trailing comment, `&>file`, `cd -P` (both ways), `cd -`.

### T-R2-2 / T-R2-3 / T-R2-7 — fixed
- **T-R2-2:** a deny test covers each prefix and wrapper (`rtk`, `command`, `nohup`, `GIT_TRACE=0`, `env`, `/usr/bin/git`, `nice -n 5`, `timeout 60`, `if … then`), plus `<<-` and `<<` heredoc tests.
- **T-R2-3:** two cache tests: a cached project pass does not skip a failing worktree, and a worktree's entry follows its own fingerprint.
- **T-R2-7:** `$PT-new` replaces `../ptwt-new`.

### S-R2-6 [Minor] alias / config-driven pushes — Accepted (pre-existing)
- **Anti-Deferral check:** pre-existing in unchanged behaviour. Both hooks allow these forms.
- **Justification:**
  - **Worst case:** a push through `git -c alias.p=push p` or a configured alias is not recognised as a push. The old hook had the same gap.
  - **Likelihood:** low for agent-written commands.
  - **Cost to fix:** high. Recognising aliases means reading git config per command, and any alias can wrap any subcommand.
- **Orchestrator sign-off:** accepted; the hook header lists it as not covered.

### F-R2-9 / F-R2-10 / T-R2-8 / T-R2-9 (A) portability gate — fixed
- **Action:**
  - The segmenter keeps a stack of open substitutions, so `$( … )` and backticks are scanned inside double quotes too, and the quote state is restored after them.
  - Logical lines are joined at backslash-newline.
  - `<( … )` counts as a paste operand.
  - grep's option scan stops at `--` and skips the values of `-e`/`-f`/`-A`/`-B`/`-C`/`-m`.
  - `paste` without `-s` is checked too (BSD needs an operand either way).
  - Path-qualified `grep`/`paste` are matched.
- **Tests:** the self-test grows from 22 to 46 cases.
- **Verification:**
  - Against main's tree it still flags the 4 original offenders.
  - Against the current tree: OK (53 scripts).
- **Modified files:** `scripts/checks/check-bsd-portability.mjs`, `scripts/__tests__/check-bsd-portability.test.mjs`, the wiring comment in `scripts/pre-pr.sh`.

### Mutation verification (round 2)
- **B:**
  - Ran 53 single-clause mutants of the new hook against the full suite.
  - 51 killed.
  - 2 equivalent on this host:
    - R52: dropping the early `return` after the missing-directory block still leaves `PUSH_BLOCK` set, and the missing dir is then skipped.
    - R53: removing the `\x01` strip; a forged marker does not reach the replay's `case` match under `/bin/bash` 3.2. The strip stays as defense-in-depth, and its test passes either way here.
- **A:**
  - 23 mutants: 22 killed.
  - The 23rd targeted the unquoted-`$(` branch, which was removed as redundant with `(`.

# Round 3

## Changes from Previous Round
Round 2's fixes (B `e80dcf3`, A `2ce2555ad`) were re-reviewed. S-R3-1 and T-R3-3 share a root cause (the hook's own `cd` under an inherited `CDPATH`) and are handled together. S-R3-2 and F-R3-4 are one finding.

## Functionality Findings (round 3)
- **F-R3-1 [Major]:** a red project checkout blocks a green worktree push, and the message does not say why the project ran at all.
- **F-R3-2 [Minor]:** N gated trees cost N pre-pr.sh runs within one hook timeout; this is undocumented.
- **F-R3-3 [Minor]:** run mode gates only the tree it runs in; this is undocumented.
- **F-R3-4 [Minor]:** a source that is HEAD of another same-repo worktree is refused instead of gated there.
- **F-R3-5 [Minor]:** a `cd` inside a case arm or a function body is replayed as if it ran.
- **F-R3-6 [Minor]:** inside double quotes the tokenizer does not open `$( … )`.
- **F-R3-7 [Minor]:** `push -n`/`--dry-run` is judged for its source.
- **F-R3-8 [Minor]:** a cd to a missing literal path blocks even when the command does not create it.
- **F-R3-9 [Minor]:** A resets quote state per line and scans heredoc bodies as commands.

## Security Findings (round 3)
- The invariant holds: the project directory and the start tree are gated for every command.
- **S-R3-1 [Minor]:** the hook's own `cd` honours an inherited `CDPATH`.
- **S-R3-2 [Minor]:** same as F-R3-4.

## Testing Findings (round 3)
- **T-R3-1 [Major]:** tokenizer clauses that drop a push from the replay are unpinned: escaped dq quote, quoted heredoc delimiter, mid-word `#`, subshell `git_stack` restore, tab, stray `)`.
- **T-R3-2 [Major]:** most reserved-word and wrapper alternatives are unpinned.
- **T-R3-3 [Major, escalated]:** an inherited `CDPATH=.` drops the start tree and the worktrees (`_git_common_dir`'s `cd .git` prints the path).
- **T-R3-4 [Minor]:** false-block mutants have no allow pair.
- **T-R3-5 [Minor]:** per-tree cache plumbing is unpinned.
- **T-R3-6 [Minor]:** run-mode `SKIP_PRE_PR_GATE`, the breadcrumb condition and the message text are unpinned.
- **T-R3-7 [Minor]:** the `.cwd` fallback is unpinned.
- **T-R3-8 [Minor]:** unfollowable-row tables are not self-validating, and `assert_blocked_not_run`'s status check is vacuous in a `||` context.
- **T-R3-9 [Minor]:**
  - R53 pins only on bash ≥ 4.
  - The fixture has no remote.
  - The git global config is not isolated.
- **T-R3-10 [Minor]:** in A,
  - tab, `\grep`, `-ex -P` and `paste … 2>/dev/null` are unpinned;
  - false-positive forms are unpinned;
  - `grep "$(…)" -P` is not detected.

## Recurring Issue Check (round 3)
- **R3:** T-R3-2.
- **R16:** T-R3-9.
- **R29:** R53 comment.
- **R33:** B has no CI.
- **R43:** T-R3-3.
- **R44:** N15.
- **R47:** T-R3-1, T-R3-10.
- **R48:** T-R3-3.
- **R49:** the "start tree ALWAYS gated" header (T-R3-3).
- **R52 / R53:** verified as in round 2.
- **RT2:** T-R3-6.
- **RT5:** T-R3-1/2/5.
- **RT7:** T-R3-1/2/4/10.
- **RT8:** T-R3-4/10.
- **RT10:** T-R3-9.
- **RT11:** T-R3-3, T-R3-9.
- **Others:** N/A or OK.

## Environment Verification Report (round 3)
N/A — no environment constraints declared in Phase 1. Local verification on macOS (`/bin/bash` 3.2.57): see Resolution Status.

## Resolution Status (round 3)

### S-R3-1 / T-R3-3 inherited CDPATH — fixed
- **Action:** the hook saves `CDPATH` as `INHERITED_CDPATH` and unsets it at start, so its own `cd`s (and the pre-pr.sh it runs) are plain. The replay's "bare relative cd is unfollowable" rule reads the saved value.
- **Tests:**
  - `CDPATH=.` with `.cwd` in a worktree, and `cd $wt &&` under `CDPATH=.:…`, both gate project + worktree.
  - `setup()` unsets `CDPATH`.

### F-R3-1 project dir as safety net — fixed
- **Action:** the project directory is gated last.
  - A failure in a tree the command pushes is reported first.
  - When the project directory fails after the other trees passed, the message names it as the safety net and says why it is always gated.
  - No narrower escape was added: the invariant is that no command is gated on fewer trees than the old hook.

### F-R3-4 / S-R3-2 source checked out elsewhere — fixed
- **Action:** a source whose commit is the HEAD of another worktree of the repository adds that worktree (at the project prefix) instead of refusing. The refusal message points to checking it out "in a separate command".
- **Tests:** three parse tests that relied on that refusal now discriminate by the trees a HEAD push gates. The symlinked-`..` test uses a third worktree, so the logical and physical readings gate different sets.

### F-R3-7 dry run — fixed
- **Action:** `-n` and `--dry-run` skip the source check, like `--delete`.

### F-R3-2 / F-R3-3 — fixed (documented)
- **Action:** the hook header states the per-tree cost, the project-last order, and run mode's single tree.

### F-R3-5 / F-R3-6 / F-R3-8 — Accepted
- **Anti-Deferral check:** acceptable risk.
- **Worst case:**
  - F-R3-5: a cd in a case arm or function body is taken as run. It can only point the replay at an existing tree whose HEAD it then judges. A source that tree holds is now also gated there through F-R3-4, so no source passes ungated.
  - F-R3-6: a push spelled inside `"$( … )"` is not recorded. The project directory and the start tree still run.
  - F-R3-8: a false block only.
- **Likelihood:** low for agent-written commands.
- **Cost to fix:**
  - F-R3-5: high. A sticky "cwd lost" state breaks the case-arm deny row: bash runs the arm and continues after `esac`.
  - F-R3-6: medium, for no effect on the invariant.
- **Orchestrator sign-off:** accepted. All three fail toward gating more or blocking, never fewer trees.

### T-R3-1 / T-R3-2 / T-R3-4 / T-R3-6 / T-R3-7 — fixed
- **Deny rows added**, each followed by a non-HEAD push:
  - `-m "a \"b\""`;
  - `<<'EOF'` and `<<"EOF"`;
  - `a#b`;
  - `(export GIT_DIR=x) ;`;
  - a tab-separated push;
  - `case … esac ;`;
  - every reserved word and wrapper alternative (`!`, `time`, `exec`, `{`, `do`, `else`, `elif`, `while`, `until`, `builtin`, `sudo -n`, `caffeinate`, `/usr/bin/env`, `stdbuf`, `chronic`, `flock`, `ionice`, `/usr/bin/nice`, `/usr/bin/timeout`);
  - a path-qualified `gh`;
  - a missing or relative `.cwd`.
- **Allow rows added**, each asserting the gated set:
  - `cd $wt 2>/dev/null`;
  - `sleep 0 & cd $wt`;
  - `builtin cd`;
  - `push -d`, `-n`, `--dry-run`;
  - `gh … -t -Hother`;
  - `declare -x GIT_DIR`, `GIT_NAMESPACE=`, `GIT_CONFIG_GLOBAL=`, `GIT_WORK_TREE=`, `eval true &&`, `--work-tree=`.
- **Message and breadcrumb tests:**
  - the source-block message (sha, `(<branch>)`, bypass);
  - run-mode `SKIP_PRE_PR_GATE`;
  - no breadcrumb for a project-only push.

### T-R3-5 cache — fixed
- **Action:** a worktree's pass is recorded in its own git dir, and a repeat push skips both cached trees.

### T-R3-8 — fixed
- **Action:** `assert_blocked_not_run` returns explicitly on each check, and the deny tables reset `RAN_IN` per row.
- The unfollowable tables' rows stay as they are: the R01 invariant ("project gated, no block") is what they pin.

### T-R3-9 — partly fixed; bash 5 run — Accepted
- **Fixed:**
  - `setup()` exports `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`.
  - `push_target_setup` creates `refs/remotes/origin/HEAD`, so a parser that took the repository for a source would refuse.
- **Accepted:** running the suite under bash 5 needs CI that B does not have. The R53 strip stays as defense-in-depth. Tracked with the 44 other bats files' vacuous `[[ ]]` follow-up.

### F-R3-9 / T-R3-10 (A) — fixed
- **Action:** the segmenter scans the whole file.
  - Quotes carry across lines.
  - A backslash-newline joins lines.
  - Unquoted newlines end segments.
  - Comments run to end of line.
  - Heredoc bodies (`<<`, `<<-` with tab-stripping, quoted delimiters) are skipped.
  - A here-string is not taken for a heredoc.
  - A `$( … )` or backtick substitution no longer ends the command it sits in, so `grep "$(cat p)" -P f` and `grep $(x) -P f` are caught.
- **Tests:** 64 cases (from 46).
  - Deny: tab, `\grep`, `-ex -P`, `paste … 2>/dev/null`, both substitution-argument forms, line numbers after a multi-line string and after heredocs.
  - Allow: the four false-positive forms, a here-string, heredoc bodies, a `paste -sd,` inside a multi-line string.
  - Scope: a `.sh` outside `scripts/` is not scanned.
- **Verification:** five of the new cases fail against round 2's implementation. The current tree passes (53 scripts).

### Mutation verification (round 3)
- **B:** 20 single-clause mutants of the round-3 changes and of the clauses T-R3-2/5/6/7 named, against the full suite: all killed.
- **A:** round 2's implementation fails five of the new cases (both substitution-argument forms, both heredoc bodies, the multi-line string).

# Round 4

## Changes from Previous Round
Round 3's fixes were reviewed: B `2fffb67`, A `038196715`. Several findings were raised by more than one expert and are handled together:
- F-R4-3 and S-R4-1: the negated dry run.
- F-R4-4 and S-R4-2: worktree list parsing.
- F-R4-1, S-R4-3 and T-R4-5(a): an arithmetic `<<` taken for a heredoc.
- F-R4-2 and S-R4-5: ANSI-C quoting.

## Functionality Findings (round 4)
- **F-R4-1 [Major]:** in A, an arithmetic `<<` (`$((1<<2))`, `(( n <<= 1 ))`) is read as a heredoc. The rest of the file then goes unscanned, which is a regression from round 2.
- **F-R4-2 [Minor]:** in A, `\'` inside `$'…'` closes the quote early, and the quote state flips for the rest of the file.
- **F-R4-3 [Minor]:** in B, `-n --no-dry-run` and `-d --no-delete` skip the source check (same as S-R4-1).
- **F-R4-4 [Minor]:** in B, a worktree whose path holds a newline is missed, so the push is falsely blocked.
- **F-R4-5 [Minor]:** in B, the project directory is called the safety net even when the command pushes from it.
- **F-R4-6 [Minor]:** in B, the header and the `resolve_push_target` doc are stale after F-R3-4.

## Security Findings (round 4)
- **S-R4-1 [Major]:** in B, git takes the last of `--dry-run`/`--no-dry-run` (and of `--delete`/`--no-delete`). A real push spelled `-n --no-dry-run` therefore skips the source check. The `-d` half was already open before round 3.
- **S-R4-2 [Major]:** in B, `_worktree_at_commit` trusts newline-separated porcelain output and stale entries. Either way a plain directory can vouch for a source that no checked-out tree holds:
  - a worktree path spelling `\nHEAD <sha>`;
  - a directory recreated at a removed worktree's path.
- **S-R4-3 [Minor]:** in A, the arithmetic `<<` is read as a heredoc (see F-R4-1). Separately, the scan should fail closed when it loses its place.
- **S-R4-4 [Minor]:** in A, an unquoted heredoc body runs its substitutions, but round 3 skipped the body entirely.
- **S-R4-5 [Minor]:** in A, the ANSI-C quoting problem (see F-R4-2).

## Testing Findings (round 4)
- **T-R4-1 [Major]:** in A, mutants of the `<<-` tab strip, the `<<\EOF` delimiter and the backtick-argument join all survive and fail open.
- **T-R4-2 [Minor]:** in A, a test's name says `<<-` but its input uses `<<`.
- **T-R4-3 [Minor]:** in A, line counting is pinned only for single-quoted strings and heredocs.
- **T-R4-4 [Minor]:** in A, the false-positive mutants (`<< EOF`, two heredocs on one line) are unpinned.
- **T-R4-5 [Minor]:** in A, the arithmetic `<<` (see F-R4-1). Also a false positive: `paste -sd$(printf ,) f` is flagged.
- **T-R4-6 [Minor]:** in B, the reorder guard is unpinned. Dropping it causes a wrong block.
- **T-R4-7 [Minor]:** in B, the `$prefix` on another worktree's tree is unpinned.
- **T-R4-8 [Minor]:** in B, the WHERE `-gt 1` condition is unpinned.
- **T-R4-9 [Minor]:** in B, three guidance-text fragments are unpinned.

## Recurring Issue Check (round 4)
- **R47 / RT7:** the parser disagrees with the real tool in three places (git's negatable options, porcelain without `-z`, shell arithmetic and ANSI-C quoting): F-R4-1..4, S-R4-1..5, T-R4-1/5.
- **R49:** the header doc (F-R4-6).
- **RT5 / RT8:** T-R4-2..4 and T-R4-6..9.
- The invariant "project + start tree always gated" held throughout. The rule "a source is refused or gated where it is checked out" was broken by S-R4-1 and S-R4-2, and both are now fixed.
- **Others:** OK or N/A.

## Environment Verification Report (round 4)
N/A — no environment constraints declared in Phase 1. Local verification ran on macOS (`/bin/bash` 3.2.57); see Resolution Status.

## Resolution Status (round 4)

### S-R4-1 / F-R4-3 negated dry run and deletion — fixed
- **Action:** `dry` and `del` are separate flags, and the last spelling of each wins: `-n`, `--dry-run` and its abbreviations set `dry`; `--no-dry-run` and its abbreviations clear it. `-d`/`--delete` works the same way. The source check is skipped only if a flag is still set at the end. A short cluster (`-nf`) is not read, so its sources are still judged.
- **Tests:** deny rows for:
  - `-n --no-dry-run` before the refspec;
  - `-n --no-dry-run` after the refspec;
  - `--dry-run --no-dry`;
  - `-d --no-delete`.

### S-R4-2 / F-R4-4 worktree lookup — fixed
- **Action:** `git worktree list --porcelain -z` is read NUL-separated, and `bare` and `prunable` entries are skipped. A candidate must pass three checks:
  - it is a worktree of the same repository;
  - it is at its own toplevel;
  - it has the sha at HEAD.
- **Tests:**
  - deny: the forged `\nHEAD <sha>` path;
  - deny: a directory recreated at a removed worktree's path;
  - allow: a real worktree whose path holds a newline, gated there.

### F-R4-5 safety-net wording — fixed
- **Action:** `PROJECT_PUSHED` records whether a followed segment runs in or sends from the project directory. The safety-net wording is used only when nothing does.
- **Test:** `<push> origin HEAD && cd $wt && <push> origin HEAD` with a failing project. The reason says `(in <project>)` and does not say "always gated too".

### F-R4-6 — fixed
- **Action:** the header and the `resolve_push_target` doc now describe sources that are gated in another worktree.

### T-R4-6..9 — fixed
- **Tests added:**
  - a project without the script still gates both non-project trees (reorder guard);
  - a subdirectory project gates a source's other worktree at the subdirectory;
  - a single-tree failure does not claim that other trees passed.
- **Fragments now asserted:** "in a separate command", "is gated in that worktree instead", "the other tree(s) passed", "cannot prove from the command text".

### F-R4-1 / F-R4-2 / S-R4-3..5 / T-R4-1..5 (A) — fixed
- **Arithmetic:** a frame opened by `$((` or `((`, and any frame nested in it, is arithmetic. `<<` inside it is not a heredoc.
- **`$'…'`:** an ANSI-C mode treats a backslash as escaping the next character.
- **Unquoted heredoc bodies:** they are scanned for what the shell runs in them. The body is scanned as a double-quoted string, with `"` and the non-escaping backslashes quoted literally. A quoted delimiter (`'EOF'`, `"EOF"`, `\EOF`) still skips its body.
- **Substitution placeholder:** a substitution's output stands in its word as a placeholder (`$`), so `-sd$(printf ,)` and ``-e`cat p` `` read as that option's value.
- **Fails closed:** a file whose scan ends inside a quote, a substitution or a heredoc body now fails as `SCAN_LOST`. The real tree passes (53 scripts).
- **Tests:** 90 cases, up from 64. They are T-R4-1..5's witnesses with the offender placed after each construct, plus line-pinned cases for double-quoted and backslash-newline strings and the three `SCAN_LOST` forms. The `<<`/`<<-` test name now matches its input.

### Mutation verification (round 4)
- **B:** 12 mutants of the round-4 changes, run against the full suite (161 tests); 8 killed.
  - The 4 survivors are the layered checks in `_worktree_at_commit`: the prunable skip, the same-repo recheck, the toplevel recheck and the HEAD recheck.
  - Each survives alone because the other layers already refuse the same inputs. Example: a directory recreated at a stale path is both `prunable` and outside the repository.
  - With all four removed, the stale-path deny test fails.
  - Accepted as deliberate redundancy, on the claim that no bats fixture can produce a candidate only one layer refuses. Round 5 refuted this for three of the four layers (T-R5-2); they are now pinned.
- **A:** 13 mutants of the new clauses; 12 killed. The survivor, the `quoted` flag for a `\EOF` delimiter, is now pinned by an allow case (a `$(grep -P)` in a `<<\EOF` body), and the suite passes (90).

# Round 5

## Changes from Previous Round
Round 5 reviewed the round-4 fixes: A `038196715..4b6cea0e1`, B `2fffb67..ecc0e1e`. The same three experts reviewed. Every reproduction was checked against git 2.56.0 and against bash (5 and `/bin/bash` 3.2.57).

## Functionality Findings (round 5)
- **F-R5-1 [Minor]:** in A, the double-quote re-encoding of a heredoc body pairs backslashes wrongly. A body line `C:\\"` or a body ending in `\\` fails as `SCAN_LOST` (fails closed).
- **F-R5-2 [Minor]:** in A, `$'` is detected by `cur.endsWith("$")`. That also matches the substitution placeholder, `"a$"` and `\$`, so `echo $(pwd)'\'` is read as ANSI-C and can hide the next line's offender (fails open).
- **F-R5-3 [Minor]:** in A, an unquoted `${v//(/x}` opens a subshell frame and fails as `SCAN_LOST` (fails closed).
- B: no findings.

## Security Findings (round 5)
- **S-R5-1 [Major]:** in B, an abbreviated value option (`--rep`, `--push-o`) was not given its value. In `<push> --rep -n origin feature`, git reads `-n` as the repository; the hook read it as a dry run and let an unverified branch go (fails open).
- **S-R5-2 [Major]:** in B, the hand-written abbreviation lists missed `--no-dry-`, so `<push> -n --no-dry- origin feature` was still read as a dry run (fails open).
- **S-R5-3 [Major]:** in A, the same `$'` misfire as F-R5-2, shown on one line: `echo $(true)'\' ; grep -P x f # '` printed OK.
- **S-R5-4 [Major]:** in A, the re-encoding can be closed by body text (`\\" ' $(grep -P x f) ' \\"`), and it escapes the quotes of a substitution in a body, so `$(echo "it's"; grep -P x f; echo "don't")` printed OK (fails open).

## Testing Findings (round 5)
- **T-R5-1 [Major]:** in B, 16 of the abbreviation spellings were unpinned; dropping any negated one fails open.
- **T-R5-2 [Major]:** in B, the round-4 "layered redundancy" claim is wrong for three of four layers. Real git state isolates each: a gitfile naming another repository (same-repo check), a symlink into a live worktree's subdirectory (toplevel check), and a copied gitfile of a worktree at another commit (HEAD check). The prunable/bare skips are genuinely redundant.
- **T-R5-3 [Minor]:** in B, the `skip=0` reset and the other-worktree `PROJECT_PUSHED` were unpinned.
- **T-R5-4 [Major]:** in A, a `$( )` or backticks inside arithmetic inherited the arithmetic flag, so a heredoc there was read as a shift and its body as code (fails open).
- **T-R5-5 [Major]:** in A, `$$'…'` and `\$'…'` entered ANSI-C mode (see F-R5-2).
- **T-R5-6 [Minor]:** in A, `qLine` was not restored after a substitution, so `SCAN_LOST` reported the wrong line.
- **T-R5-7 [Minor]:** in A, 11 round-4 mutants were unpinned (body lookahead, `$'` line counting, first loss wins, the innermost-frame loss line, the final heredoc branch reachable only without a trailing newline).

## Recurring Issue Check (round 5)
- **R47 / RT7:** recurs in both: git's abbreviation grammar for value and negated options (S-R5-1/2), and the shell's `$'` trigger, heredoc-body quoting and arithmetic nesting (F-R5-1..3, S-R5-3/4, T-R5-4..6). Both are now modelled on the real tool rather than on a list of spellings.
- **RT5 / RT8:** T-R5-1..3, T-R5-7.
- The invariant "project + start tree always gated" held throughout.

## Environment Verification Report (round 5)
N/A — no environment constraints declared in Phase 1. Local verification ran on macOS, B under both bash 5 and `/bin/bash` 3.2.57.

## Resolution Status (round 5)

### S-R5-1 / S-R5-2 / T-R5-1 option grammar — fixed
- **Action:** `_push_long_opt` resolves a long option the way git's parse-options does, against the long-option table of `git push -h` (git 2.56): an exact name or `no-`name, else a unique prefix of either. An ambiguous or unknown word (`--d`, `--no-d`) is read as neither, since git refuses it. Value options (`repo`, `push-option`, `receive-pack`, `exec`, `recurse-submodules`) take the next word unless negated or written `--opt=value`. Any spelling of `--all`, `--branches` or `--mirror` blocks.
- **Short clusters:** they are now read: `n` and `d` set their flags, and `o` takes the rest of the word or the next word (`-fo -n` is a value, `-nf` is a dry run).
- **Tests:** every set and negated spelling of dry-run and delete; one flag negated while the other stays; deny rows for `--rep -n`, `--push-o -d`, `--receive -n`, `--ex -n`, `--recurse-sub -n`, `-fo -n`, `-o-n` and `-n --no-dry-`; `--no-repo` and `--no-push-option` take no value; clusters and `--repo=x -n` allowed; `--al`, `--b`, `--branch`, `--m` and `--mir` blocked; ambiguous `--d` / `--no-d` read as neither.

### T-R5-2 / T-R5-3 — fixed
- **Tests added**, each refused only by the named layer: a gitfile naming a clone, a symlink into a live worktree's subdirectory, and a copied gitfile of a worktree at another commit. Also: a prunable entry does not hide a later live worktree (`skip=0`), and a project gated as a source's other worktree is not called the safety net. The prunable-skip pin (an admin gitdir pointing nowhere) is kept, although another layer also refuses it.

### F-R5-1..3 / S-R5-3 / S-R5-4 / T-R5-4..7 (A) — fixed
- **Heredoc bodies:** scanned in a body mode instead of being re-encoded as a double-quoted string. Quotes are text, only `\$`, `` \` `` and `\\` escape, and `$( )` / backticks open ordinary command frames, so the quotes inside them are shell quotes again.
- **`$` expansions:** a `bareDollar` index records an unquoted, unescaped `$` written by the plain-character branch (the second of `$$` clears it). Only that `$` makes a following `'` ANSI-C, `(` a command substitution, or `{` a parameter expansion. The placeholder, `"$"`, `\$` and `$$` no longer trigger.
- **Arithmetic:** only `$((`, `((` and a `(` inside arithmetic are arithmetic; a `$( )` or backticks inside one start a command frame.
- **`${ … }`:** an unquoted parameter expansion is a frame in which parentheses, `#`, blanks and operators are text; its text is not a command (`${paste}` is not a paste).
- **Lost place:** frames save and restore `qLine`; first-loss-wins, the innermost frame's opening line and the no-trailing-newline heredoc are pinned.
- **Tests:** 127 cases, up from 90. They cover the round-5 reproductions and the T-R5-7 witnesses, one of them a raw fixture with no trailing newline. 14 of the new cases fail on the round-4 scanner. The real tree passes (53 scripts).

### Mutation verification (round 5)
- **B:** 11 mutants of the new option resolver, run against the push-target tests; 10 killed. The survivor (accept the last candidate of an ambiguous abbreviation) is now pinned by the `--d` / `--no-d` test. A dead empty-word guard was removed. The full suite passes under bash 5 and 3.2 (175 tests).
- **A:** 22 mutants of the new code, plus the 24 round-4 mutants still applicable. All are killed except two equivalents. These are keeping the `$` of `${` in the word, and testing `cur.endsWith("$")` for `$(`. The two differ only on inputs bash rejects as syntax errors (`\$(`, `"$"(`). (Refuted in round 7: `$\<newline>(` is valid bash, see F-R6-1.) Two other survivors were simplified away: the `\newline` body escape and the `!q` guard on the `${ }` branch.

# Round 6

## Changes from Previous Round
Round 6 reviewed the round-5 fixes: A `4b6cea0e1..0d281cfa3`, B `ecc0e1e..709d518`. The security and testing experts reported. The functionality expert's report was still pending when these fixes were made, so its findings, if any, are carried into round 7.

## Security Findings (round 6)
- **S-R6-1 [Major]:** in B, `--end-of-options` is a parse-options builtin, so it is not in the `-h` table. The hook went on reading options after it, but git treats every later word as positional. With a dash-named remote (`git -c remote.-n.url=… <push> --end-of-options -n other:refs/heads/x`), git pushes `other` while the hook read a dry run (fails open; verified against a bare remote). The bug predates round 5.
- **S-R6-2 [Minor]:** in A, a `"` nested in a double-quoted `${ … }` (`echo "${x:-"'"}" ; grep -P a ; echo \'`) put the scan out of step with bash. bash runs the grep, and the scan printed OK. Pre-existing.

## Testing Findings (round 6)
- **T-R6-1 [Major]:** in B, the short-cluster letters other than `f`, and the `break` after `o`, were unpinned. Dropping `u` lets `-uo -n` read as a dry run (fails open).
- **T-R6-2 [Minor]:** in B, the `--no-all` guard was unpinned (fails closed).
- **T-R6-3 [Minor]:** in B, the round-5 allow loops did not prove the hook ran; a crash would pass them.
- **T-R6-4 [Minor]:** in B, a test name said "the next word" but held `-o-n` and `-n --no-dry-`.
- **T-R6-5 / T-R6-6 / T-R6-7 [Major]:** in A, these were unpinned and each fails open: the quote, backtick and backslash exclusions of the `${ }` text mode; the `bareDollar` trigger for `{` (`\${`, `$(true){`); and backticks in double quotes inside arithmetic.
- **T-R6-8 / T-R6-9 [Minor]:** in A, body-mode arithmetic, the body backslash set, a nested `${`, and `${ }` joining its word were unpinned.
- **T-R6-10:** the same as S-R6-2.
- The round-5 doc's mutation counts were for a narrower mutant set than the reviewer's. The reviewer's 32 B and 37 A mutants left the survivors above, now pinned.

## Recurring Issue Check (round 6)
- **R47 / RT7:** recurs: git's parse-options builtin outside the `-h` table (S-R6-1), and bash's nested quoting in a double-quoted `${ }` (S-R6-2).
- **RT5 / RT8:** T-R6-1..9.
- The invariant "project + start tree always gated" held.

## Environment Verification Report (round 6)
N/A — no environment constraints declared in Phase 1. B was verified under bash 5 and `/bin/bash` 3.2.57.

## Resolution Status (round 6)

### S-R6-1 / T-R6-1..4 (B) — fixed
- **Action:** `--end-of-options` ends option parsing like `--`. It is matched exactly, since git never abbreviates it.
- **Tests:**
  - deny: four `--end-of-options` spellings, including the dash-named remote;
  - deny: every short flag before `-o` (`-uo`, `-vo`, `-qo`, `-4o`, `-6o`, `-fo`) followed by `-n`, and `-on`;
  - allow: `--no-all` is not refused as a push of every branch;
  - every round-5 allow loop now also asserts that the project gate ran;
  - `-n --no-dry-` moved to the negation test, and the value-option test was renamed.
- Proved red: the `--end-of-options` test fails with the fix removed.
- 178 tests pass under bash 5 and 3.2.

### S-R6-2 / T-R6-5..10 (A) — fixed
- **`${ … }` inside double quotes:** it now opens the same parameter frame as the unquoted form. `open` saves the double-quote state, so a `"` inside it nests a new quote, and `}` returns to the string.
- **bash 5.3 `${ cmd; }` / `${| cmd; }`:** a reviewer noted, unverified on this host's bash 3.2, that these run commands the scan does not read. They now fail closed as `SCAN_LOST`.
- **Tests:** 142 cases (15 new):
  - deny: every T-R6 witness;
  - deny: both nested-quote reproductions;
  - SCAN_LOST: both 5.3 forms;
  - allow: three fail-closed witnesses.
- 4 of the new cases fail on the round-5 scanner; the rest pin round-5 code. The real tree passes (53 scripts).

# Round 7

## Changes from Previous Round
Round 7 takes in the round-6 functionality report, which arrived after the round-6 fixes were committed. It reviewed the round-5 diff (A `4b6cea0e1..0d281cfa3`, B `ecc0e1e..709d518`). Every repro was re-run against the round-6 scanner, and ten of its thirteen cases still failed open.

## Functionality Findings (round 6 report)
- **F-R6-1 [Major]:** in A, the `bareDollar` adjacency test missed a backslash-newline between `$` and the next character. bash deletes `\<newline>` before tokenizing, so `$\<newline>'`, `$\<newline>(` and `$\<newline>{` still open `$'…'`, `$( )` and `${ }`. The scan read a plain quote, a subshell or a word, and printed OK (fails open). This is a round-5 regression, and it refutes the round-5 note that the `cur.endsWith("$")` mutant is equivalent.
- **F-R6-2 [Major]:** in A, a process substitution inside an unquoted `${ }` (`${x:-<(grep -P a b)}`) was read as text. bash runs it (fails open; round-5 regression).
- **F-R6-3 [Minor]:** in A, `/bin/bash` 3.2 reads the `(( … ))` command raw up to `))`, so a `<<` in a `$( )` nested inside it is no heredoc there. bash 5 parses it as a heredoc, and so did the scan, which then hid the next lines as a body (fails open on 3.2).
- **F-R6-4 [Minor]:** in A, heredoc bodies ignored `\<newline>`: a body `$\<newline>(` was not scanned, and a body line ending in `\` did not join the next line before the delimiter was matched. Pre-existing.
- **F-R6-5 [Minor]:** in A, the same as S-R6-2 (fixed in round 6), plus `"$\<newline>(…)"` in double quotes (F-R6-1's form).
- **F-R6-6 [Minor]:** in B, the same as S-R6-1 (fixed in round 6).
- No false positives on valid scripts. In B, every prefix of every long option and its `no-` form, and 1,100 short clusters, matched git's own acceptance and dry-run/delete effect.

## Recurring Issue Check (round 7)
- **R47 / RT7:** recurs. The scan read text where bash first deletes `\<newline>`, and it took bash 5's parse of `(( ))` for bash 3.2's.

## Environment Verification Report (round 7)
N/A — no environment constraints declared in Phase 1. A's repros were run under `/bin/bash` 3.2.57, with a PATH grep shim that records whether bash ran `grep -P`. No bash 5 is on this host.

## Resolution Status (round 7)

### F-R6-1..5 (A) — fixed
- **Backslash-newline:** the scan's lookaheads now read past `\<newline>`, as bash does. This covers `$(`, `$((`, `$'`, `${`, `<(`, `>(`, `<<`, `<<-`, `<<<`, `((` and the `$$` pair, in unquoted text, double quotes, heredoc bodies and the `${ }` text mode. A helper finds the next character, and the jumps count the lines they skip.
- **`<(` / `>(` in `${ }`:** these leave the text mode unless the `${ }` sits in double quotes. bash 3.2 prints `<(echo hi)` for the quoted form.
- **`(( ))` heredoc:** a `<<` inside the `(( … ))` command, at any depth, fails closed as `SCAN_LOST`. `$(( … ))` is not affected, since bash 3.2 parses it the same way bash 5 does.
- **Heredoc delimiter:** with an unquoted delimiter, a line ending in an odd run of backslashes joins the next line before matching. `<<-` strips the leading tabs of the joined line; bash 3.2 does the same (`\` + `<tab>EOF` ends the body).
- **Tests:** 158 cases (16 new):
  - deny: every F-R6 repro, a `<<-` join onto a tabbed delimiter, and `${\<newline> cmd; }`;
  - SCAN_LOST: a heredoc in `(( ))`;
  - allow: a heredoc in a `$( )` inside `$(( ))`, including one inside a nested `(( ))`; a quoted `${x:-<(…)}`; a body joined past a would-be delimiter; a `<<-` join onto a tab and text; and a split `<(` as paste's operand.
- **Proved red:** 12 of the new cases fail on the round-6 scanner.
- **Mutation:** 10 mutants of the new code, all killed. A first-pass survivor, a whole-loop `\<newline>` splice, was equivalent to the existing escape handlers and was removed.
- **Verification:** every repro in the functionality report is now flagged, and the real tree passes (53 scripts).

# Round 8

## Changes from Previous Round
Round 8 reviewed the round-6 and round-7 fixes: A `0d281cfa3..589b57a49`, B `709d518..cdd4b28`. All three experts reported. Every A repro below was run under `/bin/bash` 3.2.57 with the grep shim: bash ran `grep -P` and the scan printed OK, unless the entry says otherwise. No bash 5 is on this host.

## Functionality Findings (round 8)
- **F-R8-1 [Minor]:** in A, a `${ }` nested in a double-quoted `${ }` let `<(` out of the text mode (`"${x:-${y:-<(…)}}"`), giving a false GREP_P. The quoted check looked only at the innermost frame. Round-7 regression.
- **F-R8-2 [Minor]:** in A, `${ cmd; }` in an unquoted heredoc body was not failed closed. bash 3.2 rejects it; bash 5.3 would run it (unverified).
- **F-R8-3 [Minor]:** in A, `readDelimiter` ignored backslash-newline (`cat <<\<newline>EOF`). It failed closed on a valid script and lost a line of numbering.
- B: nothing. `--end-of-options` matched git 2.56 as an option value, after `--`, and after positionals.

## Security Findings (round 8)
- **S-R8-1 [Major]:** in A, `#` right after a process substitution (`cat <(true)#x; grep -P …`) was read as a comment; in bash it is part of the word.
- **S-R8-2 [Major]:** in A, heredoc delimiters spelled with `$'…'`, `$"…"`, `$( )` or backticks were read differently from bash, so the body ended on the wrong line.
- **S-R8-3 [Major]:** in A, an escaped backtick inside backticks (`` `echo \`grep -P …\`` ``) was read as text; bash runs the nested command. This holds unquoted, in double quotes and in a heredoc body.
- **S-R8-4 [Major]:** in A, a heredoc still pending when a newline came inside a substitution opened after it (`cat <<EOF $(echo` + newline) took its body from inside the substitution. bash 3.2 does not.
- B: nothing.

## Testing Findings (round 8)
- **T-R8-1 [Minor]:** in A, 25 of 54 mutants of the round-6 and round-7 code survived. Thirteen were real gaps that fail open; the rest were equivalent, or only failed closed or shifted a reported line. Among the gaps: `>(` in `${ }`; `$\<newline>{` unquoted and quoted; `$\<newline>$`; `<\<newline><`; a quoted delimiter not joining; `<<-` stripping a continuation line's tabs; split `$((`/`((`; and a file that starts with `'`.
- **T-R8-2 [Minor]:** in B, `--end-of-options` counted as the repository survived. It only over-gates.
- No vacuous tests in either repo.

## Recurring Issue Check (round 8)
- **R47 / RT7:** recurs. These were shell forms whose meaning the text does not show: word continuation after `)`, delimiter quote removal, backslash re-reading inside backticks, and heredoc collection inside a raw-read substitution.
- **R43:** F-R8-1 was introduced by round 7's quoted-`${ }` check.

## Environment Verification Report (round 8)
N/A — no environment constraints declared in Phase 1. A was verified under `/bin/bash` 3.2.57, B under bash 5 and 3.2.57.

## Resolution Status (round 8)

### F-R8-1..3 / S-R8-1..4 / T-R8-1 (A) — fixed
- **Double quotes:** a `${ }` frame records whether it sits in double quotes, directly or through an outer `${ }`.
- **Process substitution:** text glued to it continues the word, so `#` there starts no comment. A `#` after a subshell's `)` still does, as in bash.
- **Fail closed:** these become `SCAN_LOST`:
  - a delimiter containing `$` or a backtick outside single quotes;
  - an escaped backtick inside a backtick substitution;
  - a newline inside a substitution while a heredoc opened outside it is pending;
  - `${ cmd; }` in a heredoc body.
  A top-level `` \` `` in a body or in double quotes is literal and is not affected.
- **Delimiters:** `readDelimiter` skips backslash-newline before and inside the word and counts those lines. The heredoc's opening line is taken before the skip.
- **Tests:** 203 cases (45 new):
  - every repro from all three reports;
  - a witness for each real mutation gap;
  - five allow cases (a comment after a subshell, the nested quoted `${ }`, a single-quoted `$` delimiter, a quoted `` \` `` outside backticks, and a heredoc begun inside its own `$( )`).
- **Proved red:** 17 of the first 21 new cases fail on the round-7 scanner. The added gap witnesses pin round-7 code, which is now under mutation.
- **Mutation:** 41 mutants (16 of the new code, 25 from the testing report's survivors), all killed. The equivalents the testing expert identified are accepted.
- **Verification:** the real tree passes (53 scripts).

### T-R8-2 (B) — fixed
- **Test:** `--end-of-options origin <branch>` is allowed, and the project gate runs.
- **Proved red:** it fails on the mutant that counts `--end-of-options` as the repository.
- **Verification:** 179 tests pass under bash 5 and 3.2.

# Round 9

## Changes from Previous Round
Round 9 reviewed the round-8 fixes: A `589b57a49..c1deb3c2c`, B `cdd4b28..5b03aad`. All three experts reported. The security expert's run partly overlapped the first fix below, so every repro was re-run against the final scanner. A's repros were run under `/bin/bash` 3.2.57 with the grep shim; no bash 5 is on this host.

## Functionality Findings (round 9)
- **F-R9-1 [Major]:** in A, round 8's process-substitution word change left an empty word after `<(`. When a redirection or `-d`/`--delimiters` consumed the `<(` marker, paste took the empty word as its operand. `paste -sd, < <(…)`, a common idiom, and four similar forms passed, although BSD paste prints its usage. Round-8 regression.
- **F-R9-2 [Minor]:** in B, the `opts_done` half of the `--end-of-options` arm is covered by the round-6 test, not the new one. The two tests cover each other (confirmed by the testing expert).
- No false positives from round 8's fail-closed rules, and no line drift.

## Security Findings (round 9)
- **S-R9-1 [High]:** in A, bash reads backticks raw to the next unescaped backtick, removes the backslash from `\$`, `` \` `` and `\\`, and only then parses the text. The scan parsed backticks with the normal rules, so three things went wrong:
  - a `#` inside them hid the closing backtick;
  - `\$(` in double quotes inside them did not open a substitution;
  - a quote inside them paired with one after them.
  In each case bash ran `grep -P` and the scan printed OK.
- **S-R9-2 [Minor, bash 5 only, unverified]:** a case arm without its leading `(` inside `$( )` closed the scan's frame early. bash 3.2 rejects this form.

## Testing Findings (round 9)
- **T-R9-1 [High]:** in A, a heredoc opened inside a `$( )` that closed on the same line was missed. The depth rule only checked one direction (fails open).
- **T-R9-2 [Medium]:** in A, a backslash in a double-quoted delimiter was kept. bash removes it (fails open; predates round 8).
- **T-R9-3:** in A, these were real gaps with fail-open witnesses: `\`` inside a `$( )` inside backticks, two pending heredocs at different depths, `$` in a double-quoted delimiter, a tab before the delimiter, and a body `$\<newline>{ cmd; }`. Others only failed closed or changed the reported line.
- **T-R9-4:** in A, a false positive: a heredoc still pending across a newline in a plain `( )` subshell failed closed. bash 3.2 parses that subshell normally.
- In B, nothing: the new test kills the mutants that count `--end-of-options` as the repository.

## Recurring Issue Check (round 9)
- **R47 / RT7:** recurs: bash's raw read of backticks, and the quoting of heredoc delimiters.
- **R43:** recurs: F-R9-1 came from round 8's process-substitution change.

## Environment Verification Report (round 9)
N/A — no environment constraints declared in Phase 1. A was verified under `/bin/bash` 3.2.57.

## Resolution Status (round 9)

### F-R9-1 / S-R9-1..2 / T-R9-1..4 (A) — fixed
- **Process substitution:** it is one word, `<(` or `>(`, and text glued to it joins that word. paste counts any word starting with `<(` or `>(` as an operand.
- **Backticks:** they are read the way bash reads them. The text runs raw to the next unescaped backtick. The backslash is removed from `\$`, `` \` ``, `\\`, and from `\"` in double quotes. The result is scanned recursively, so nested backticks are now scanned, not failed closed (round 8's `nestedBacktick` rule is gone).
  - A backtick that never closes fails closed, as does a newline inside backticks while a heredoc is pending.
  - bash 3.2 keeps the backslash of `\"` in backticks inside a quoted `${ }`, and bash 5 may not, so that form fails closed.
- **Heredoc depth:** depth counts only the frames bash 3.2 reads raw: substitutions, `${ }`, arithmetic and process substitutions, not a plain subshell. Any mismatch, in either direction, fails closed.
- **Delimiters:** in a double-quoted delimiter, `\` before `$`, `` ` ``, `"` or `\` is removed. The opening line is taken before any leading backslash-newline.
- **case:** a `)` that closes a `$( )` while a `case` inside it has no `esac` yet fails closed.
- **Tests:** 250 cases (40 new):
  - five round-8 nested-backtick tests now expect GREP_P, which is what bash 3.2 runs;
  - every repro from the three reports, the testing expert's witnesses, and a witness for each mutation survivor;
  - eight allow cases, among them: a heredoc across a subshell newline, a case arm with its `(` in `$( )`, a comment in backticks, and paste given `>(…)`.
- **Proved red:** 30 cases fail on the round-8 scanner.
- **Mutation:** 30 mutants of the new code, run until all non-equivalent ones were killed. The equivalents are the bare `<(` marker (an empty word also reads as paste's operand) and the case counter on a `${ }` frame (no segment ends inside one).
- **Verification:** the real tree passes (53 scripts).

### F-R9-2 (B) — no change
The round-6 and round-7 tests together kill every `--end-of-options` mutant run.

# Round 10

## Changes from Previous Round
Round 10 reviewed the round-9 fixes in A, `c1deb3c2c..5cd6804ed`. B has not changed since round 8 reviewed it. All three experts reported. Repros were run under `/bin/bash` 3.2.57 with the grep shim, and paste cases against BSD `/usr/bin/paste`. No bash 5 is on this host.

## Functionality Findings (round 10)
- **F-R10-1 [Minor, bash 5 only, unverified]:** the case-arm rule counted only a segment starting with `case`. A `case` after `then`, `do`, `!` or `{`, or one inside `<( )` or a nested `( )`, slipped past it. bash 3.2 rejects all of these.
- No false positives from round 9 on ordinary backtick, heredoc, `case (pat)` or process-substitution usage, and no line drift.

## Security Findings (round 10)
- **S-R10-1 [High]:** a `#` starting a word inside `(( ))` or `$(( ))` was read as a comment. bash reads arithmetic raw, so `#` there is only an error token and the line goes on. `(( x = 1 # )); cat <<E …; grep -P a f` ran grep while the scan printed OK.
- **S-R10-2 [Medium]:** a process substitution glued to a paste option (`paste -sd,<(true)`) counted as an operand. bash makes it part of the delimiter word, so BSD paste has no file operand and prints its usage.

## Testing Findings (round 10)
- **T-R10-1 [High]:** the heredoc depth rule compared counts. A heredoc opened in a `$( )` that closed on its line went unnoticed while a different `$( )` was open at the next newline (fails open).
- **T-R10-2 [Medium]:** `\"` in backticks inside a double quote nested in a quoted `${ }` had its backslash removed; bash 3.2 keeps it (fails open).
- **T-R10-3, T-R10-4:** the same as F-R10-1 and S-R10-2.
- **T-R10-5:** eleven test gaps, each with a witness:
  - `\"` in unquoted backticks, in body backticks, and in an unquoted `${ }`;
  - a heredoc with single-line backticks;
  - the first-loss guard;
  - a backtick that starts a line;
  - quoted backticks as paste's `-d` value;
  - `\x` and `` \` `` in a double-quoted delimiter;
  - a process substitution with text glued after it;
  - a `<(` inside a paste option.
- No vacuous or mislabelled tests.

## Recurring Issue Check (round 10)
- **R47 / RT7:** recurs: arithmetic read raw, and a process substitution glued into a word.
- **R43:** recurs. T-R10-1 survived round 9's count-based depth rule. The round-9 single-word procsub left S-R10-2 open.

## Environment Verification Report (round 10)
N/A — no environment constraints declared in Phase 1. A was verified under `/bin/bash` 3.2.57 and BSD paste.

## Resolution Status (round 10)

### F-R10-1 / S-R10-1..2 / T-R10-1..5 (A) — fixed
- **Arithmetic:** a `#` there is text, not a comment.
- **Process substitution:** it joins the text before it, so `-sd,<(` stays one option word and paste finds no operand. Text after it joins too.
- **Heredoc frames:** each heredoc records the raw-read frames it was opened in, by identity. A newline with any other set fails closed.
- **Nested double quotes:** a double quote nested in a `${ }` also fails closed on `\"` in backticks.
- **case:** a `case` counts after leading reserved words (`! { if then else elif while until do time`). An unclosed case fails closed when any frame closes, except a top-level plain `( )` subshell, which both shells parse the same and which returns to unquoted text.
- **Tests:** 293 cases (43 new):
  - every repro from the three reports;
  - every witness for the testing expert's gaps;
  - allow cases for comments after `(( ))`/`$(( ))`, `case (pat)` after `then`, and a file glued before or after a process substitution.
- **Proved red:** 21 cases fail on the round-9 scanner.
- **Mutation:** 12 mutants of the new code and the testing expert's 19 survivors, re-run. Everything is killed except equivalents:
  - `j < len` for a trailing backslash;
  - `go(j)` after an unclosed backtick;
  - the unquoted `${ }` call site's dq flag, where `\"` already fails closed;
  - excluding `${ }` frames from the raw set, since a heredoc cannot open directly in one;
  - `cases > 0` vs truthy;
  - the procsub marker's character.
- **Verification:** the real tree passes (53 scripts).

