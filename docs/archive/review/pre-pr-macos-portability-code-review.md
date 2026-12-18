# Code Review: pre-pr-macos-portability
Date: 2026-12-19
Review round: 1 (code)

Two branches were reviewed together, because the second exists to make the first pushable:

- **A** — passwd-sso `fix/pre-pr-macos-portability` (commit `eba9d5e36` + round-1 fixes): `scripts/pre-pr.sh` and its self-tests failed on macOS (BSD `paste`, no `grep -P`, bash 3.2, APFS case-insensitivity, `/var` → `/private/var`), so the Claude push hook blocked every push from a Mac.
- **B** — claude-code-config `fix/pre-pr-push-target` (`hooks/check-pre-pr.sh`, `tests/check-pre-pr.bats`): the push hook gated `$CLAUDE_PROJECT_DIR`'s tree whatever was pushed, so a push from another worktree, or of a branch other than HEAD, was verified against the wrong tree.

## Changes from Previous Round
Initial review. Three expert sub-agents (functionality, security, testing) reviewed both branches; seed pre-screening was unavailable.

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
