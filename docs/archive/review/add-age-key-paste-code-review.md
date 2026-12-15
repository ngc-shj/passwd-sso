# Code Review: add-age-key-paste

Date: 2026-12-14
Review rounds: 13 (round 6 replaced the key-ownership model with main's rule; full re-review of all deliverables on Opus; plan, plan review and Phase-2 orchestration had run on a weaker model). Rounds 2 to 13 are recorded at the end.

## Changes from Previous Round

Initial review. The review target was the uncommitted working tree (`git diff main` plus untracked files), because nothing had been committed yet. Ollama seeds were skipped: `git diff main...HEAD` was empty, so the seed generator had no input. All three experts did a full-diff review.

## Functionality Findings

- **F1 Major**: a failed parse wiped the stored `publicKey`, `keyType`, `keySize` and `fingerprint` of entries whose private key does not auto-parse. Examples are imported RSA, PKCS#8 and PuTTY keys, and hand-typed public keys. The wipe happened on opening the edit form, and a save persisted it (`personal-ssh-key-form.tsx`, `resetDerivedFields`). It also contradicted F2 ("behaves exactly as before").
- **F2 Major**: the shared `SshKeyForm` strings `privateKeyFormatWarning` and `privateKeyPlaceholder` now advertised age support in the team SSH form, which has none (SC1).
- **F3 Minor**: `applyParsedPrivateKey` had no sequencing. A slow OpenSSH parse could overwrite a later age paste or an empty-input clear.
- **F4 Minor**: a comment auto-filled from an earlier OpenSSH paste carried over to an age entry.
- **F5 Minor**: deviation D10 falsely claimed component-level CSV coverage, and the plan's CSV acceptance case was untested.
- **F6 Minor**: the personal export test did not assert the excluded count that its name promised.
- **F7 Minor**: missing acceptance tests:
  - a formatter-level age entry in the passwd-sso profile;
  - an age edit/save round trip;
  - a C4 prove-red that is not reproducible from the docs.
- **F8 Minor**: the plan and review docs disagreed with the code:
  - stale `src/lib/format` paths;
  - the CLI literal;
  - an unimplemented "guard test pins the CLI literal";
  - a wrong D8 rationale;
  - the R48 claim;
  - saturation declared over unverified Majors.
- **F9 Minor**: there were three divergent "is this age?" adjudicators (form, export, CLI), so the export count understates.
- **F10 Minor**: compatible export silently dropped SSH private keys and passphrases, and the profile description was not updated.
- **F11 Minor [Adjacent]**: `@noble/hashes` was now a runtime transitive dependency, but the manifest called it test-only, and the caret root pin made dedupe fragile.

## Security Findings

- **Verified sound**:
  - The fixture's derivation matches `age-keygen -y`.
  - 300 random `-pq=false` keys gave 0 mismatches.
  - bech32 (not bech32m) is correct, and so is the length.
  - Padding is strict.
  - The CLI guard placement is right, and `detectKeyType` refuses x25519.
  - Compatible JSON and CSV carry no SSH secrets.
  - The audit count equals the entries written.
  - There is no log or toast leak.
  - Pins and lockfile integrity match the registry.
  - `npm audit --omit=dev` is clean.
  - gitleaks found nothing.
- **S1 Minor**: passwd-sso JSON export now emits plaintext SSH `privateKey`/`passphrase` (previously always null). This widening was not recorded.
- **S2 Minor**: `@scure/base` was in `excluded` even though it decodes the raw age secret.
- **S3 Minor**: the `@noble/curves` category `kdf` is wrong, D6's "enum" claim is false, and the `@noble/hashes` reason is stale.
- **S4 Minor**: plan security claims were inaccurate:
  - N1 omitted the passwd-sso export, CLI `export` and `agent --decrypt` JSON;
  - the C6 invariant held for the web export only;
  - "the only barrier" understated the defence (`loadKey` also refuses);
  - SC5 overstated the residual.
- **S5 Minor**: the guard test could pass vacuously:
  - the `sshKeyBlock` extract was empty after a reformat;
  - the secret regex missed PQ and lowercase forms;
  - the allowlist was over-broad.
- **SA1 Major [Adjacent]**: `age-keygen` v1.4.0 generates post-quantum keys (`AGE-SECRET-KEY-PQ-1…`) by default, and the parser rejected them. Verified locally with `age-keygen --help` and a generated key of 77 characters.
- **SA2 Minor [Adjacent]**: async parse results could land out of order (same issue as F3).
- **SA3 Minor [Adjacent]**: the HRP and 32-byte checks are unreachable by the existing test inputs, so the tests named after them were vacuous (same issue as T6).

## Testing Findings

Prove-red was run in a scratch git worktree; the main tree was never touched.

- **T1 Major**: the CLI guard's `keyType === "age"` disjunct was unpinned. Deleting it left every test green.
- **T2 Major**: the `fingerprint`/`keySize` resets and the `.catch` reset in the form were unpinned.
- **T3 Minor**: the personal export toast count was not asserted (same issue as F6).
- **T4 Minor**: the compatible CSV age exclusion had no test (same issue as F5).
- **T5 Minor**: passwd-sso output `keyType: "age"` was not asserted.
- **T6 Minor**: the parser bound tests passed because of the checksum, prefix or library, not because of the checks they named.
- **T7 Minor**: the console-spy test never reached the catch path.
- **T8 Minor**: a C4 regression failed by a 5 s timeout and leaked the lock-poll interval.
- **T9 Minor**: the `password-row` `hasFingerprint` wiring was untested.
- **T10 Minor**: the multi-line test name claimed a routing assertion the test did not make.
- **T11 Minor**: guard rules could pass vacuously when their file or block disappeared (same issue as S5).
- **T12 Minor**: the second-barrier `loadKey` test used a garbage string.

## Adjacent Findings

- F11 (dependency manifest): routed to security and resolved with S2/S3.
- SA1 (PQ keys): routed to functionality and decided by the user (see Resolution).
- SA2: same as F3. SA3: same as T6.

## Quality Warnings

None. Every finding cited a file and line, and the testing findings cited mutation runs.

## Recurring Issue Check

### Functionality expert

- R1 OK; R2 Minor (literal duplicated without a pin, F8); R3/R8/R17 F2; R23/R38 F3; R25 OK; R29 F8, F5; R34 F1; R37 OK; R40 OK; R41 F2; R42 OK (card, row, detail, share and emergency surfaces enumerated); R48 F9; R49 OK; R52 OK; RT7 partial (F7); RT10 OK. Other rules N/A.

### Security expert

- R3 OK; R29 finding (S3, S4); R34 OK; R40 OK; R42 OK (the only loader/signer is `loadSshKeys`); R43 finding (S1); R47 OK; R48 noted, not fail-open; R49 finding (S4); R52 OK; RS1 N/A; RS2 N/A; RS3 OK; RS4 OK; RS5 N/A; RS6 N/A; RT7 finding (S5). Other rules N/A.

### Testing expert

- R21 triggered (Phase-2 prove-red claims missed T1, T2, T3, T6, T9; D9); R29 finding (T4); RT1 OK; RT2 OK; RT3 Minor (duplicated fixtures, acceptable); RT4 N/A; RT5 OK; RT6 OK; RT7 violated (T1, T2, T6, T9); RT8 OK (T8 covers the failure mode); RT9 low risk (literal twin, since pinned); RT10 keyType disjunct lacked an independent case (T1); RT11 T8. Other rules N/A.

## Environment Verification Report

- VE1 (`age-keygen` is not run in CI; fixtures are committed literals): verified-local. Classic fixture: `age-keygen -y` matches. Post-quantum fixture: generated with `age-keygen` v1.4.0; the parser validates its bech32 encoding and 32-byte length.
- VE2: N/A — `@noble/curves` has no runtime gap.

## Resolution Status

### SA1 Major — post-quantum age keys rejected

- Decision (user, Phase 3): accept them as `keyType: "age"` without deriving a public key. Option weighed: derive `age1pq1…` with `@noble/post-quantum`, which needs `@noble/curves` and `@noble/hashes` 2.5.0 and so widens the dependency change.
- Action:
  - `parseAgeSecretKey` handles both forms through a variant table (prefix, HRP, length). It returns `{ publicKey: null }` for post-quantum keys.
  - `isAgeSecretKeyText` routes both forms.
  - The warning text names both prefixes.
- Modified: `src/lib/crypto/age-key.ts`, `age-key.test.ts`, `personal-ssh-key-form.tsx` (`publicKey ?? ""`), plus form tests. Deviation D11; plan SC10 records that "copy public key" reports `copyEmpty` for post-quantum entries.

### F1 Major — failed parse wiped stored key fields

- Action:
  - `derivedFieldsRef`: a failure resets the four fields only when the form derived them, so values from `initialData` or hand-typed values survive.
  - New test: edit mode with an RSA PEM keeps the stored fields and saves them.
- Modified: `personal-ssh-key-form.tsx` (`applyParsedPrivateKey`), `personal-ssh-key-form.test.tsx`. D12.

### F2 Major — shared i18n strings advertised age in the team form

- Action:
  - The shared keys are restored to their `main` text.
  - New `privateKeyPlaceholderWithAge` and `privateKeyFormatWarningWithAge` keys (en/ja) are used only by the personal form.
  - The team form tests already pin `privateKeyFormatWarning` (`src/components/team/forms/team-ssh-key-form.test.tsx:202`).
- Modified: `messages/{en,ja}/SshKeyForm.json`, `personal-ssh-key-form.tsx`, `personal-ssh-key-form.test.tsx`. D13.

### T1 Major — keyType disjunct of the CLI guard unpinned

- Action: new test "does not load an entry with keyType age even when its privateKey has no age marker". Mutation m5 (removing the disjunct) now fails it.
- Modified: `cli/src/__tests__/unit/agent.test.ts`.

### T2 Major — fingerprint/keySize/catch resets unpinned

- Action: new tests:
  - OpenSSH followed by a broken key asserts all four fields plus the comment are null in the saved blob;
  - OpenSSH followed by a rejected parse asserts the same.
- Mutation m4 now goes red.
- Modified: `personal-ssh-key-form.test.tsx`.

### F3 / SA2 Minor — out-of-order parse results

- Action:
  - `parseSeqRef`: each parse captures a sequence number, stale results are dropped, and an empty-input clear bumps the counter.
  - New test: a deferred OpenSSH parse settling after an age paste is ignored.
- Mutations m1 and m13 now fail it.

### F4 Minor — auto-filled comment carried over

- Action: `autoCommentRef`. A key without a comment, or a failed parse, releases the auto-filled comment unless the user edited it. New test covers it. Mutation m3 now fails it.

### F5 / T4 Minor — CSV age exclusion untested; D10 wrong

- Action: compatible-CSV runs added in `password-export.test.tsx` and `team-export.test.tsx`. D10 rewritten.

### F6 / T3 Minor — toast count not asserted

- Action:
  - The `useTranslations` mock echoes params.
  - The test asserts `exportAgeExcluded:{"count":"1"}`.
  - The skipped-toast test now asserts the exact set of warning keys.
- Mutation m9 now fails it.

### F7 / T5 Minor — acceptance gaps

- Action:
  - Formatter tests added for an age entry in passwd-sso JSON and CSV (`export-format-common.test.ts`).
  - The team passwd-sso test asserts `sshKey.keyType` and `privateKey`.
- The age edit/save round trip: new test "round-trips an age entry through edit and save, keeping its comment".
- The C4 prove-red was reproduced in Phase 3 (mutations m5 and m8).

### F8 / S4 Minor — docs disagree with code

- Action:
  - Plan updated: crypto paths, both identity forms, the CLI marker, the literal pin, the C2 reset semantics, C5 keys, N1/N4, the C6 invariant scope, SC5 rewritten, SC9/SC10 added, and the file list.
  - Deviation log rewritten (D4, D6, D8, D10 corrected; D11–D15 added).
  - Plan review record annotated with the Phase 3 corrections.
  - Guard test: new "keeps the CLI guard's marker a prefix of every age identity form the parser accepts". Mutation m8 now fails it.

### F9 Minor — three adjudicators

- Action: recorded as plan SC9 (the count covers `keyType: "age"` only). There is no secret exposure, because compatible output nulls SSH secrets for every entry.
- Anti-Deferral check:
  - Worst case: the toast understates how many age-like entries were exported with null secrets.
  - Likelihood: low; it needs age text without `keyType`.
  - Cost to fix: share one content predicate across the web export and the CLI, which crosses the package boundary.
  - Accepted.

### F10 Minor — compatible export silently drops SSH secrets

- Action: `profileCompatibleDesc` (en/ja) names SSH private keys, passphrases and age entries among the omitted fields. D15.

### F11 / S2 / S3 Minor — dependency manifest

- Action:
  - `@noble/curves` is now category `key-agreement`.
  - `@scure/base` moved to `packages` (security owner, `key-encoding`).
  - The `@noble/hashes` reason was updated.
  - The root `@noble/hashes` devDependency is pinned exactly at `2.4.0`; `npm ls` shows a single copy.
- Modified: `scripts/checks/crypto-auth-deps-manifest.json`, `package.json`, `package-lock.json`. D4, D6.

### S1 Minor — passwd-sso JSON now carries SSH private keys

- Action: recorded as D14 and in the C6 invariant. No code change: this matches the passwd-sso CSV and every other secret in that profile, and password protection is the existing control.

### S5 / T11 Minor — vacuous guard rules

- Action:
  - `sshKeyBlock` throws when the block is missing, and matches `sshKey:\s*\{`.
  - Every rule must select at least one file.
  - The hardcoded-secret regex is now `/age-secret-key-(pq-)?1[a-z0-9]{10,}/i`.
  - The form file is dropped from the allowlist.
  - The `eval` rule filters comment lines instead of exempting `csp-builder.ts`.
- New prove-red tests cover each.

### T6 / SA3 Minor — parser tests named after unreachable checks

- Action: the tests are rebuilt on checksum-valid crafted inputs (33-byte, 31-byte, and HRP `age-secret-key-1q`), each named for what it exercises. Plan C1 notes that the HRP check is backed up by the 32-byte check. Mutation m10 (removing the HRP check) stays green by construction: with a fixed prefix and length, any HRP mismatch also changes the payload length. Round 2 (TR2-6) found the same holds for the length, whitespace and 32-byte checks (mutations X12, X5, X6 stay green): the checksum, the length check, the 32-byte check and `x25519` back each other up, so no single one is reachable on its own. The tests are named for the input, not the check, so their names stay true; these checks are kept as defence in depth.

### T7 Minor — console spy missed the catch path

- Action: the spy test now also parses a broken-checksum key and a bad-padding key, which fail inside the library.

### T8 Minor — CLI regressions fail by timeout

- Action: `expectNothingLoaded` makes `startAgent` throw and stubs `setInterval`. Mutation m5 now fails immediately.

### T9 Minor — row wiring untested

- Action: two `password-row.test.tsx` cases (fingerprint null vs set). Mutation m6 now fails.

### T10 Minor — routing assertion missing

- Action: the multi-line test asserts `mockParseSshPrivateKey` was called once.

### T12 Minor — second-barrier test used garbage

- Action: it uses the genuine classic and post-quantum fixtures, with test names that do not print the key.

### Verification (Round 1 fixes)

- `npm run lint`: no issues.
- `tsc --noEmit` (root and cli): clean.
- `npx next build`: exit 0.
- `cd cli && npx vitest run`: 39 files, 538 tests passed in the main working tree. (TR2-7: in the round-2 reviewer's scratch worktree the same suite reported 37 passed + 2 skipped files and 530 passed + 8 skipped tests; the skips depend on the environment, and nothing failed in either.)
- Root `npx vitest run`: 28584 passed, 19 failed. All 19 are in `scripts/__tests__`, and the same 19 fail on a clean `main` worktree. Causes are environmental (macOS `/private` vs `/var` tmp paths, no `pg_restore`, output-proxy-wrapped stdout); none touches this change.
- Citation gate (`verify-references.sh --strict`): 6/6 OK.
- Mutation runs m1–m13 were done in a scratch worktree, removed afterwards:
  - all red except m10 (HRP check backed up by the 32-byte check, by construction);
  - m12 is a reformat the extractor now tolerates, so the rule still scans.

## Round 2

Three Opus experts re-reviewed the Round 1 fixes against the whole diff.

### Findings

- **F-R2-1 Major**: opening a post-quantum entry in edit mode re-parsed the key and set `publicKey` to `""`, so a stored or hand-typed `age1pq1…` recipient was wiped and a save persisted the loss.
- **F-R2-2 Major**: the fingerprint quick-copy button in `entry-actions-menu.tsx` was not gated by `hasFingerprint`; only the overflow-menu item was. An age entry still offered to copy an empty fingerprint. The card and row tests checked only the menu.
- **F-R2-3 Minor**: a public key the user edited by hand after a successful parse was still treated as derived, so a later failed parse wiped it.
- **F-R2-4 Minor** (also TR2-A1): clearing the private key did not release the auto-filled comment.
- **F-R2-5 / S6 Minor**: plan text still said every age key shows a derived `age1…` key (F1, the C1 invariant) and that the root pins `^2.4.0`.
- **F-R2 Adjacent (accepted)**: a lowercase age key is routed to the OpenSSH parser and warns. It is still saved as typed; the CLI guard uppercases before matching and export classifies by `keyType`, so nothing unsafe follows. age itself emits uppercase keys.
- **TR2-1 Major**: the stale-result check on the failure path and the sequence bump on clear had no test (mutations X1, X2 green).
- **TR2-2 Minor**: no test showed the comment was auto-filled, and none pinned that a user-edited comment survives (X3, X4 green).
- **TR2-3 Minor**: the `exportAgeExcluded` count assertion passed with a hard-coded count (one age fixture).
- **TR2-4 Minor**: nothing pinned the post-quantum prefix in the warning text.
- **TR2-5 Minor**: the passwd-sso CSV age test did not assert `keyType`.
- **TR2-6 Minor**: see the T6 resolution above.
- **TR2-7 Minor**: see the Verification note above.

### Resolution

- F-R2-1, F-R2-3, F-R2-4: `personal-ssh-key-form.tsx` tracks the public key with its own `derivedPublicKeyRef`. The age parser's `null` is kept; a successful parse with `publicKey: null` clears the public key only if it was derived. `onPublicKeyChange` marks a hand edit as not derived. The clear branch releases the auto-filled comment. Plan C2 and deviation D16 updated.
- F-R2-2: `{isSshKey && hasFingerprint && <CopyButton …/>}`. Card and row tests assert the quick-copy button is absent without a fingerprint and present with one; the card test checks before opening the menu, because an open menu hides the rest of the page from role queries. Plan C2 and D2 updated.
- F-R2-5 / S6: plan F1, C1 invariant and dependency line updated.
- TR2-1: tests for a stale failing parse after an age paste and a stale success after the field is cleared.
- TR2-2: the `SshKeyFields` mock renders the comment and public-key inputs; tests assert the auto-filled comment, keep a user-edited comment, and release it on clear.
- TR2-3: personal and team tests with two age entries assert `"count":"2"`.
- TR2-4: the ja test asserts both `AGE-SECRET-KEY-1` and `AGE-SECRET-KEY-PQ-1`.
- TR2-5: the CSV test parses the `passwd_sso` column and asserts `keyType: "age"` and `privateKey`.
- New form tests: an OpenSSH public key is cleared by a following post-quantum key; a hand-typed recipient survives a post-quantum paste; an edited public key survives a failed parse; a stored post-quantum recipient survives edit and save.

### Prove-red (Round 2 fixes)

Each mutation was applied to the working file, run, and reverted (file restored and checked):

| ID | Mutation | Result |
|---|---|---|
| X1 | drop the failure-path stale check | red |
| X2 | drop the clear-path sequence bump | red |
| X3 | drop `setComment(parsed.comment)` | red (3) |
| X4 | ignore a user-edited comment | red |
| F1 | age parser `publicKey ?? ""` (old behaviour) | red (2) |
| F3 | `onPublicKeyChange={setPublicKey}` | red |
| F4 | no comment release on clear | red |
| F5 | never clear a derived public key on a post-quantum parse | red |
| QC | ungate the quick-copy button | red (card and row) |
| m9 | hard-coded count `"1"` (personal / team) | red / red |
| I2 | drop the post-quantum prefix from the ja warning | red |
| E-csv | drop `keyType` from the passwd-sso payload | red |

### Verification (Round 2 fixes)

- `npx eslint . --max-warnings 0`: exit 0.
- `tsc --noEmit` (root and cli): clean.
- `npx next build`: exit 0.
- `cd cli && npx vitest run`: 39 files, 538 tests passed.
- Root `npx vitest run`: 28596 passed, 4 skipped, 19 failed. The 19 are the same pre-existing environmental failures in `scripts/__tests__` noted in Round 1.
- Citation gate (`verify-references.sh --strict` over plan and deviation log): 6/6 OK.

### Termination (corrected)

An earlier version of this record ended the review here, saying no Round 3 was needed because no security boundary was touched. That misapplied the tightening-only skip: F-R2-1 and F-R2-2 were Major, behaviour-changing fixes, not inline minors, so Round 3 was required. Round 3 ran below. The gates Step 3-6 lists that the Round 2 verification skipped were then run: migration check, the citation gate with `--base main` over all review files, and the pre-PR aggregate.

## Round 3

Three Opus experts reviewed the Round 2 fixes (commit 72bb528d7).

### Findings

- **F-R3-1 Major** (also S8 Minor, security): the Round 2 fix kept any non-derived public key across a successful post-quantum parse, including one that belonged to a different key. Rotating a post-quantum key saved the old key's `age1pq1…` recipient; replacing an unparseable stored RSA key with a post-quantum key saved `keyType: "age"` with an `ssh-rsa` public key.
- **F-R3-2 Minor**: pasting the stored unparseable key back after an interim parse cleared its stored metadata instead of restoring it.
- **F-R3-3 Minor**: plan intro, C3 and SC10 still said a post-quantum entry never stores a public key.
- **F-R3-4 Minor**: the Round 2 termination note said no Round 3 would run.
- **S7 Minor**: the public key field was never checked for private-key text. Typing is now the only way to record a post-quantum recipient, and `age-keygen` prints it beside the secret, so a mis-paste would put the secret in the overview blob and behind "copy public key", outside `requireReprompt`.
- **Q1 Minor**: nothing pinned that clearing the private key keeps a user-edited comment.
- **Q2 Minor**: nothing pinned that a successful parse clears the warning from an earlier failure.
- **Q3 Minor**: the age round-trip test's wait passed before the mount-time parse settled.
- **Q4 Minor**: the `SshKeyFields` mock's prop types were hand-written.
- Security found no path for secret material into `publicKey`, the overview, logs, the DOM or exports, and no way a mismatched public key misleads the CLI guard or sign-authorize.

### Resolution

- F-R3-1 / S8: `publicKeyOwnerRef` records the private key a non-derived public key belongs to (the stored key on load; the key in the field when typed; a recipient typed before any key belongs to the first key pasted). A post-quantum parse keeps the public key only when it is not derived and its owner is this key. Plan C2/C3/SC10 and deviation D16 updated.
- F-R3-2: a failed parse of the stored key's text restores the stored public key, key type, key size, fingerprint and comment where they had been replaced by derived values.
- F-R3-3, F-R3-4: plan and this record updated.
- S7: `containsAgeSecretKeyText` in `src/lib/crypto/age-key.ts` (the guard test pins its marker to the CLI's). The personal form shows `publicKeyHoldsSecretWarning` through a new optional `SshKeyFields` prop and blocks save while the public key holds an age identity or `PRIVATE KEY`. Deviation D17.
- Q1–Q3: tests added or fixed. Q4: the mock is typed as `Pick<ComponentProps<typeof SshKeyFields>, …>`.

### Prove-red (Round 3 fixes)

Each mutation was applied to the working file, run and reverted:

| ID | Mutation | Result |
|---|---|---|
| R1 | post-quantum parse ignores the owner | red (4) |
| R2 | hand edit does not take the current key as owner | red |
| R3 | no restore of stored fields | red |
| R4 | no submit block / no `PRIVATE KEY` check | red (2) / red |
| R5 | a recipient typed before any key is not adopted | red (2) |
| R6 | the owner is not updated after a post-quantum parse | red |
| R7 | restore drops the stored comment | red |
| M1 | the marker becomes `AGE-SECRET-KEY-1` | red (3) |
| M2 | `containsAgeSecretKeyText` case-sensitive | red |
| Q1 | clear sets `comment` to `""` | red |
| Q2 | success keeps the warning | red (2) |
| Q3 | no mount-time parse | red (6) |

## Round 4

Three Opus experts reviewed the Round 3 fixes (commit 6b2eec703).

### Findings

- **F-R4-1 Major** (also QA4-6): pasting the stored key back did not restore a public key that an interim post-quantum parse had cleared. A stored `age1pq1…` recipient was lost on PQ1 → PQ2 → PQ1, and a stored RSA public key on RSA → PQ → RSA; a stored comment was not restored on the success path either. Plan C2's restore bullet over-claimed.
- **F-R4-2 Minor**: Save stayed enabled while the public key held a secret; a click did nothing.
- **F-R4-3 Minor**: `/PRIVATE KEY/i` refused a legitimate `ssh-*` line whose comment mentions a private key.
- **F-R4-4 Minor**: a public key stored without a private key was adopted by the first post-quantum key.
- **S9 Minor**: a PuTTY `.ppk` file in the public key was not refused.
- **A1 / A2 Adjacent (accepted, SC11)**: import, the team form, REST v1 and the CLI write `publicKey` unchecked, and earlier entries keep whatever their `publicKey` holds; under E2E encryption the server cannot find or clean them.
- **QA4-1 Major**: the owner reassignment in `handleFailure` had no test that could fail.
- **QA4-2 Major**: restore was untested when the public key or comment had been edited after the interim parse.
- **QA4-3 Minor**: the `trim()` in the owner initialiser and in the stored-key match was untested.
- **QA4-4 Minor**: the case-insensitive flag on `/PRIVATE KEY/i` was untested.
- **QA4-5 Minor**: no test showed the warning clearing and save proceeding once the secret was removed.

### Resolution

- F-R4-1, F-R4-4, QA4-1: the owner flag (`publicKeyOwnerRef`) is replaced by `manualPublicKeyRef`, which keeps the latest non-derived public key together with its owner (`""` = adopt-first, `null` = stored without a private key). One rule covers rotation and restore: when a parse leaves no derived public key, the field shows the remembered public key only if it belongs to the key now in the field. The success path also restores the stored comment through `releaseAutoComment(stored.comment)`. Plan C2 and D16 rewritten.
- F-R4-2: `submitDisabled: publicKeyHoldsSecret` goes to the action bar; the submit handler still refuses.
- F-R4-3, S9, QA4-4: the check matches `-----BEGIN … PRIVATE KEY-----` armor and `PuTTY-User-Key-File-`, case-sensitive, so the phrase in an `ssh-*` comment is not refused. QA4-4 no longer applies: the case-insensitive flag was removed on purpose, because real armor lines are upper-case.
- A1 / A2: recorded as plan SC11, a follow-up.
- QA4-2, QA4-3, QA4-5: tests added (edits after an interim parse kept on restore; trailing whitespace on the stored key at mount and on paste-back; the warning clears and save proceeds once the secret is removed).

### Prove-red (Round 4 fixes)

| ID | Mutation | Result |
|---|---|---|
| V1 | failure ignores the remembered public key | red (2) |
| V2 | post-quantum success ignores the remembered public key | red (5) |
| V3 | a failure adopts a recipient typed before any key | red |
| V4 | no adoption of a recipient typed before any key | red (2) |
| V5 | the remembered public key returns for any key | red (8) |
| V6 | a public key stored without a private key is adoptable | red |
| V7 | clearing the key keeps a recipient typed before any key | red |
| V8 | the success path does not restore the stored comment | red |
| V9 | no `submitDisabled` | red (4) |
| V10 | no submit-handler refusal | red |
| V11 | the old phrase regex `/PRIVATE KEY/i` | red |
| V12 | no PuTTY header | red |
| V13 | a hand edit is not owned by the current key | red |
| W1 | owner initialiser without `trim()` | red |
| W2 | stored-key match without `trim()` | red |
| W3 | restore overwrites a hand-edited public key | red (2) |
| W4 | restore overwrites a hand-edited comment | red |

## Round 5

Three Opus experts reviewed the Round 4 fixes (commit d156207c6).

### Findings

- **F-R5-1 Major**: a public key typed before any key was not taken by an OpenSSH or classic age key, and resurfaced on a later post-quantum key. The sequence was: type K's public key, paste K, replace it with PQ1. PQ1 was then saved with K's public key.
- **F-R5-2 Major**: pasting an unparseable stored key back after a clear, or after a failed parse, restored its public key but not its key type, size, fingerprint or comment.
- **F-R5-3 Minor**: plan C2 and D16 over-claimed the restore.
- **S10 Minor**: the Round 4 regex no longer refused a paste that kept only the END armor line.
- **S11 Minor**: the Round 4 regex no longer refused a PGP `PRIVATE KEY BLOCK` or an SSH2 `---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----`.
- **QA5-1 to QA5-5**: mutants of the flag-based code survived:
  - a different key taking the stored comment;
  - the derived-flag resets;
  - a clear forgetting the stored public key;
  - the hand-edit `trim()`.
- **QA5-6 Minor**: the lowercase comment fixture could not tell the armor regex from a phrase regex.
- **QA5-7 Minor**: the `submitDisabled` passthrough in `buildPersonalFormSectionsProps` was untested; the form test mocks both the helper and the action bar.

### R42 escalation and resolution

The class "a key shows another key's public key or metadata, or the stored key does not bring its fields back" had now grown in Rounds 2, 3, 4 and 5. Each round's flag added cases that the next round broke. Per Step 3-8 that class needs a mutation-verified guard, not another patch.

- **Redesign (D16)**: the fields are now computed from the key in the field on every settled parse or clear. Typed public keys are kept per private key. The comment has a single form-owned or user-owned marker. `derivedFieldsRef`, `derivedPublicKeyRef`, `manualPublicKeyRef` and `autoCommentRef` are gone, so QA5-2 to QA5-4 have no code left to apply to.
- **Guard**: "key field invariants over every short action sequence" in `personal-ssh-key-form.test.tsx`.
  - Inputs: three mounts (create, stored unparseable RSA, stored post-quantum key) × every sequence of three actions out of nine. The actions are pasting OpenSSH, classic age, PQ1, PQ2, a broken key or the RSA key; clearing; typing a public key; typing a comment. That is 2187 sequences, about 20 s.
  - Per key, it asserts that the public key is one allowed for that key: empty, derived, typed beside it, stored with it, or typed before any key while it fails to parse. With nothing typed, the public key must be exactly the key's own.
  - Key type and fingerprint must be the key's own.
  - The comment must match an ownership model.
  - Mutation-verified: it goes red when each earlier bug is re-injected:
    - G1: a post-quantum key wipes the stored public key (Round 2);
    - G2: a post-quantum key keeps the current public key (Round 3);
    - G3: a derived key does not take a value typed before any key (Round 5);
    - G4: no stored metadata on a failed parse (Round 5);
    - G5: stored comment lost; G6: auto-filled comment carried over; G7: user comment overwritten;
    - G9: typed values not kept per key;
    - QA5-1: a different key takes the stored comment.
  - Two mutations need sequences longer than three actions or a slow parse: G8 (a clear keeps a value typed before any key) and G10 (no stale-parse guard). Example tests kill both.
  - It runs in the regular `npx vitest run`, so CI and the pre-PR `Test` step both run it.
- F-R5-3: plan C2 and D16 rewritten to the new rules. One behaviour change is recorded: a failed parse of a key other than the stored key shows no public key or metadata. The values come back with their own key.
- S10 / S11: the check now matches `(?:BEGIN|END) [A-Z0-9 ]*PRIVATE KEY` (case-sensitive) or `PuTTY-User-Key-File-`. New cases cover an END-only paste, a PGP block and SSH2; mutations S10 (BEGIN only) and S11 (the Round 4 regex) go red.
- QA5-5: example test with a key pasted with surrounding whitespace.
- QA5-6: an upper-case comment case was added; the phrase-regex mutation X8 goes red.
- QA5-7: a passthrough test in `personal-form-sections-props.test.ts`; deleting the passthrough goes red.
- Two Round 4 example tests pinned the old "keep a non-derived public key across a failed parse of another key" behaviour. They were rewritten to the new rule: an edited public key comes back with its own key, and a stored key shows its stored public key rather than one typed beside an interim key.

R42 class `key-field pairing/restore`: member-set expanded 4× (Rounds 2–5). Closed by the mutation-verified invariant test in `src/components/passwords/personal/personal-ssh-key-form.test.tsx`. It was red-proven by G1–G7, G9 and QA5-1, and it runs in the root vitest suite (CI and the pre-PR `Test` step).

## Round 6

Functionality and security reviews ran on the Round 5 state; the testing review was stopped once the decision below made its target moot.

- **F-R6-1 Major**: a public key typed and then blanked beside a key hid that key's derived public key when it was pasted again.
- **F-R6-2 Minor**: a public key typed before any key overrode the public key a later key derives.
- **F-R6-3 Minor**: an entry stored with a public key and no private key lost its fields after a failed paste and a clear.
- **F-R6-4 Minor**: plan C2 still described the Round 4 failed-parse rule.
- **S12 / F-R6-A1 Minor**: the per-key map of typed public keys held pasted private-key texts as keys for the life of the form.
- **S13 Minor**: the private-key check missed an OpenSSH key body pasted without armor and the private section of a PuTTY file.
- **S14 (adjacent, pre-existing)**: the comment field is not checked for private-key text; recorded with SC11 as a follow-up.

### Decision: drop the key-ownership model

F-R6-1 to F-R6-3 and S12 are all members of the Round 5 R42 class, found in the redesign meant to close it. The model of which key owns which public key and comment was the source of the class, and it held secrets in memory (S12). The user decided to replace it with a simple rule rather than patch it again: this feature stores and shows age keys, it does not need to model key ownership.

- The form now follows `main`'s rule (D16, plan C2): a parsed key sets the fields it determines (`publicKey` only when it derives one), a failed parse changes nothing, a clear empties the four key fields. The stale-parse counter stays.
- `typedPublicKeysRef`, `formCommentRef`, `showFieldsFor` and the stored-key comparison are removed, so F-R6-1 to F-R6-3 and S12 have no code left to apply to.
- The invariant test of Round 5 and the 28 example tests that pinned ownership behaviour are removed: they specified the model that was dropped. Four example tests pin the new rule.
- S13: `Private-Lines:` and `b3BlbnNzaC1rZXktdjE` were added to the check, each with a case.
- F-R6-4: plan C2, scenarios 3 and 5, D12 (superseded) and D16 rewritten.

Prove-red (in-place mutation, restored by `diff`):

| Mutation | Red |
|---|---|
| a post-quantum key empties the public key | 3 tests (PQ keeps the field, typed recipient, stored recipient) |
| no stale-parse guard | 3 out-of-order tests |
| a clear does not bump the parse counter | parse settling after a clear |
| a failed parse clears fields | failed parse keeps fields; stored RSA entry |
| drop either S13 marker | its own case |

R42 class `key-field pairing/restore`: closed by removing the mechanism, not by a guard. No form code remains that pairs fields with keys.

## Round 7

All three reviews ran on the simplified form (861b10efb). Functionality found no code bug.

- **F-R7-1 / F-R7-2 Minor**: plan C2 acceptance and C3 still described the dropped model (a broken key clearing the fields; the post-quantum public key "typed for that key"). Rewritten to D16.
- **S-R7-1 Minor**: the public key check missed lower-case armor and key bodies pasted without armor other than OpenSSH. The armor match is now case-insensitive but must follow its dashes (so "send my private key" in an ssh comment is not refused), and the bodies of PKCS#1 RSA, PKCS#8 and Ed25519 PKCS#8 keys are matched. SPKI public keys (PEM and Ed25519 body) and SSH2 public keys are pinned as not refused.
- **T-R7-1 Major**: deleting `setKeySize(0)` from the clear survived; the clear test now saves and asserts the four key fields are null.
- **T-R7-2…6 Minor**: surviving mutations killed with new cases: warning cleared by a clear, a rejected OpenSSH parse, a stored whitespace-only key not parsed, and fixtures that each carry one marker (END-only body, PuTTY header alone).
- **T-R7-7…9 Minor**: test header, describe split ("key paste and key fields", nested "public key holding a secret") and one test name corrected.

Prove-red: each of T1–T6 and the four check mutations (no `/i`, no DER marker, no Ed25519 marker, no dash anchor) turns exactly its new test red; the form was restored and checked with `diff`.

## Round 8

Reviews of the Round 7 delta (bd53af0bc). Functionality found no false positive on 120+ generated public keys.

- **S-R8-1 Low**: `-{4,}` backtracked quadratically on long runs of dashes (200k dashes: 32 s on every render). Now `-{4}`, which still finds `-----BEGIN` and `---- BEGIN` (200k dashes: 2 ms).
- **S-R8-2 / F-R8-1 Minor**: EC private key bodies (SEC1 and PKCS#8, short and one-byte lengths) passed, and the docs claimed more than the check caught. The DER branch now covers every length encoding of a SEQUENCE that opens with a version INTEGER; the separate Ed25519 marker became redundant and was removed, and `{1,2}` became `{2}` (the one-character branch could not match a real key). A script over 216 generated private keys caught every body; their public keys and 20,000 random base64 bodies were never refused. Plan C2 and D17 now call the check best-effort and name what it covers; encrypted PKCS#8 is out of scope.
- **T-R8-1…3 Minor**: surviving mutations killed: fixtures for all four length residues before `IBA` plus a near miss, EC SEC1/PKCS#8 fixtures and EC SPKI non-matches, and a comment with a single dash before "end" (kills `-{4}` → `-`). T-R8-4 indentation fixed.

Prove-red: `[AQgw]`→`[Qw]`, `[AQgw]`→`.`, `-{4}`→`-`, dropping the one-byte or short-form alternative each turn their new tests red; the form was restored and checked with `diff`.

Scope stop: the check now covers the unencrypted formats `ssh-keygen` and `openssl` produce. Further formats would be denylist growth without a matching risk (the user has to mis-paste, and the data stays E2E-encrypted), so no further markers are planned.

## Round 9

Reviews of the Round 8 delta (cd85e1b7f). Functionality and security found no issue: 2,359 generated public keys (ssh-keygen, openssl, node, gpg, age) were never refused, every unencrypted private key from `ssh-keygen` and node was refused whole, as a bare body, joined onto one line and as its first line, and both regexes stay linear (1 MB adversarial inputs: at most 9.3 ms).

- **T-R9-1…4 Minor**: surviving mutations killed with new cases: an Ed448 PKCS#8 body (`MEcCAQA`), the near misses `MIIxAIBA`, `MIFxAgEA`, `MIGHAgEC`, `MZcCAQA` and `MHcCAQI`, and two comments with dashes but no armor ("a--begin private key note", "----- private key notes").

Prove-red: `M[A-H]`→`M[CH]`, `{2}`→`{1,2}`, `MI[GH]`→`MI[A-Z]`, `AgE[AB]`→`AgE[A-Z]`, `M[A-H]`→`M[A-Z]`, `CAQ[AE]`→`CAQ[A-Z]`, `-{4}`→`-{2}` and an optional `(BEGIN|END)` each turn their new test red; the form was restored and checked with `diff`.

Test-only changes; no behaviour changed.

## Round 10

Manual testing on gx10 found that pasting the whole file `age-keygen -o` writes (`# created:` and `# public key:` comments, then the key) only showed the format warning. 601b46a4e made the age path skip blank and `#` lines and parse the one line left (D18); the comment is never read. All three reviews ran on that commit.

- Security: no findings. The widened predicate (R43) was checked consequence by consequence: comment lines reach no overview field (the age branch returns `comment: ""` and derives `publicKey` from the secret), the pasted text lands only in `privateKey`, the CLI content guard and the `keyType === "age"` export exclusion still hold (and now also catch whole-file pastes, which used to keep a stale `keyType`), and no PEM, OpenSSH or PuTTY text can be routed to the age path. 10 MB inputs split in at most 0.3 s, linear, in the user's own tab.
- **F10-1 Minor**: plan user scenario 4 still said a full file shows the warning. Rewritten.
- **F10-2 Minor (functionality note, test F1 adjacent)**: D18 said the rule is age's own and the stored text "stays a usable identity file", but lines are trimmed before the `#` check, which is more lenient than age (age rejects spaces or a BOM before `#`), and a file with two keys is refused although age accepts it. D18 and the code comment now say so.
- **T-R10-1 Minor**: moving the `#` check before the trim survived. Two tests now pin an indented comment line (`isAgeSecretKeyText` and `parseAgeSecretKey`); the mutation turns both red. The other surviving mutations (`\r?\n` → `\n`, `startsWith` → `includes` for `#`, `lines[0]` → last line, dropping the null guard) are equivalent.

Prove-red: dropping the `#` filter, dropping the blank-line filter, `=== 1` → `>= 1` (orchestrator) and checking `#` before the trim each turn their tests red; the file was restored and checked with `diff`.

The fixes are tests and prose only, inside the Round 10 change, and touch no boundary, so the loop ends here (tightening-only skip).

## Round 11

Manual testing on gx10 showed an empty public key for the usual key: age-keygen v1.4.0 makes post-quantum keys by default. The user chose to derive the post-quantum recipient (D19). 875daae00 derives it with `@noble/post-quantum` 0.7.1 (0.8.0 would add a second `@noble/hashes`, D4) and the form now sets the public key from every parsed key. All three reviews ran on that commit.

- Functionality: the derived recipient matched `age-keygen` on new keys and round-tripped through `age -e -r` / `age -d -i`; the 1959-character recipient fits `PUBLIC_KEY_MAX` and wraps in the detail and share views; the CLI still skips age entries (now at the age guard rather than the empty public key check). R43: the old "post-quantum leaves the field" rule kept only a typed or stale value, which is either the derived one or wrong, so nothing is lost.
- Security: the lock integrity matches the registry tarball, which carries npm provenance from the maintainer's repository; no install scripts; no advisory; the 0.7.1 → 0.8.0 changes do not touch the derivation. The recipient carries no seed bytes, and 20,000 generated recipients never tripped the D17 check (bech32 is lower case and has no `-`). About 0.4 ms per parse, reached only by a checksum-valid seed.
- **S11-1 Minor**: `keygen(seed)` returned an unwiped copy of the seed as `secretKey`. Now `getPublicKey(seed)` (same bytes, wipes its copy), and the decoded seed is zeroed after use. Not observable by a test; the derivation tests still pass.
- **F11-1 Minor**: D16 still described `publicKey` as set only when derived. Reworded, and its consequence marked as holding until D19.
- **T11-1 Minor**: no test pinned that an existing `age1pq1…` value is replaced; keeping a prior `age1pq…` value on paste or on edit-mode load survived. The hand-typed test now runs for both key kinds, and an edit-mode test starts from a stored `age1pq1…` recipient; the keep-`age1pq` mutation turns all three red.

Prove-red (orchestrator and testing review): PQ HRP `age`, X25519 for PQ, a random keygen, the encode limit below 1959, the form skipping the age public key, and keeping a prior `age1pq…` value each turn tests red. Equivalent survivors: limit exactly 1959, an upper-case HRP (bech32 lowercases it), the old `!== null` guard.

S11-1 changes how key material is handled, so a Round 12 reviews the fix.

## Round 12

All three reviews ran on the Round 11 fix (9767dbd01).

- Functionality: no findings. `getPublicKey` is `keygen` plus a wipe of its seed copy in 0.7.1, so the bytes are the same; it matched `age-keygen -y` for new classic and post-quantum keys, and `secret.fill(0)` clobbers nothing still in use (both libraries copy or only read the seed).
- Testing: no findings. Both Round 11 survivors are killed; moving the wipe before the derivation turns 20 tests red. Removing the wipe or going back to `keygen` is not observable without asserting library internals, so it stays untested.
- Security: S11-1 resolved (the library's seed copy is now wiped; checked in the source and by hooking `fill`). **S12-1 Minor**: the bech32 word array (`decoded.words`) holds the same secret and was not wiped. First recorded as accepted (the same secret also sits in immutable strings no code can wipe); the user asked to fix it, so `decoded.words.fill(0)` now runs right after `fromWords`. Wiping it before `fromWords` turns 8 tests red, so the placement is pinned; its presence is not observable without asserting internals. Library-internal residue (ML-KEM noise buffers, the clamped X25519 scalar) is upstream and unchanged.

The S12-1 fix touches key material, so a Round 13 reviews it.

## Round 13

All three reviews ran on the S12-1 fix (67222975d).

- Functionality: no findings. In `@scure/base` 2.5.1 `fromWords` copies the words into new buffers and returns a fresh array, and `decodeUnsafe` builds a new `words` array on every call (no caching, not frozen), so the wipe cannot change `secret` or a later parse. New classic and post-quantum keys parsed repeatedly still matched `age-keygen -y`.
- Security: no findings.
- Testing: no findings. Wiping the words before `fromWords` turns 28 tests red (8 unit, 20 form); removing the wipe is not observable without asserting library internals, so it stays untested.
- Adjacent note (functionality, testing): when `fromWords` throws (checksum-valid text with non-zero padding, not a key) the words are not wiped, nor are the library's own intermediate buffers. Not acted on: such text is not a valid key, and the same text stays in immutable strings anyway; this is the residue Round 12 already accepted.

No findings remain, so the review ends here.
