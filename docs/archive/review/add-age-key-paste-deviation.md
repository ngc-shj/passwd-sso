# Deviation Log: add-age-key-paste

Deviations of the implementation from the finalized plan (`add-age-key-paste-plan.md`). D1–D10 were found when Phase 2 ended. D11–D17 come from the Phase 3 code review. The plan text was updated to match the shipped behaviour where noted.

## D1. Parser lives in `src/lib/crypto/age-key.ts`, not `src/lib/format/age-key.ts`

- Plan (Phase 1): `src/lib/format/age-key.ts` (+ `.test.ts`, `.guard.test.ts`).
- Actual: `src/lib/crypto/age-key.ts`, `age-key.test.ts`, `age-key.guard.test.ts`.
- Why: `src/__tests__/checks/crypto-auth-deps-manifest.test.ts` requires that every static import of a manifest-listed crypto package (`@noble/curves`) come from a CODE_ROOT (`src/lib/crypto`, `src/lib/auth`, ...). `src/lib/format` is not one of them.

## D2. Fingerprint copy hidden in `entry-actions-menu.tsx`

- Plan: hide the fingerprint copy action in `password-card.tsx`.
- Actual: both fingerprint copy actions live in `entry-actions-menu.tsx`: the overflow-menu item and the inline quick-copy button. The component gained an optional `hasFingerprint` prop (default `true`) that gates both; `password-card.tsx` and `password-row.tsx` pass `Boolean(fingerprint)`. (Phase 3 round 2: the quick-copy button was ungated at first.)
- Why: the shared menu renders the action for both the card and the row.

## D3. `privateKey` stored as pasted (not trimmed)

- Plan C3 (Phase 1): blob `privateKey` = trimmed `AGE-SECRET-KEY-1…`.
- Actual: the form stores the textarea value unchanged, the same as the OpenSSH path. Parsing trims internally.
- Why: the form keeps one `privateKey` state for both paths. Trimming only for age would make the save path depend on the format.

## D4. `@noble/curves` pinned at 2.4.0; root `@noble/hashes` pinned exactly

- Actual: `@noble/curves` is pinned at 2.4.0. Version 2.5.0 depends on `@noble/hashes@2.5.0`, which put a second `@noble/hashes` copy beside the root's 2.4.0. Version 2.4.0 depends on exactly 2.4.0, so there is a single copy (`npm ls @noble/hashes`).
- Phase 3: the root `@noble/hashes` devDependency changed from `^2.4.0` to exactly `2.4.0`. A lock refresh can no longer lift the root copy to 2.5 while `@noble/curves` stays on 2.4.0.

## D5. CLI guard marker is `AGE-SECRET-KEY-` (not `AGE-SECRET-KEY-1`)

- Plan C4 (Phase 1): `includes("AGE-SECRET-KEY-1")`.
- Actual: `includes("AGE-SECRET-KEY-")`, so the post-quantum `AGE-SECRET-KEY-PQ-1…` form is also skipped.
- Phase 3: the guard test asserts that this literal is a prefix of every identity prefix the parser accepts.

## D6. Crypto dependency manifest entries

- Phase 2 did the following, none of which was in the plan:
  - registered `@noble/curves` with category `kdf`;
  - put `@scure/base` in `excluded`;
  - claimed that the category "enum" had no closer value.
- That was wrong on three counts:
  - `category` is a free string; the test only checks that it is set.
  - X25519 is key agreement, not a KDF.
  - `@scure/base` decodes the raw age secret.
- Phase 3 changes:
  - `@noble/curves` now has category `key-agreement`.
  - `@scure/base` moved to `packages` (security-owned, category `key-encoding`).
  - The `@noble/hashes` exclusion reason now says it is a runtime transitive dependency of otpauth and `@noble/curves`.

## D7. Compatible JSON `passphrase` is `null`

- This is in the plan (C6). It is recorded here because it changes behaviour for existing OpenSSH entries in compatible JSON, which previously exported `e.sshPassphrase`. See also D15.

## D8. Guard-test scoping

- The `e.password` forbidden pattern is scoped to the `sshKey` block of `export-format-common.ts`, because other entry types legitimately read `e.password`.
  - Phase 3: the block extractor throws when the block is missing, and every rule must select at least one file. A reformat can therefore no longer make a rule pass by scanning nothing.
- Phase 2 exempted `src/lib/security/csp-builder.ts` from the `eval(` / `new Function(` pattern, citing "string literals in CSP directives". The only match in that file is a comment (line 117).
  - Phase 3 replaced the whole-file exemption with a comment-line filter that applies to every file.
- Phase 3 also widened the hardcoded-secret pattern to `/age-secret-key-(pq-)?1[a-z0-9]{10,}/i`, and dropped `personal-ssh-key-form.tsx` from the `AGE-SECRET-KEY` allowlist (that file never contained the literal).

## D9. Prove-red for C6 done by mutating production code in place (process deviation)

- A Phase-2 implementation sub-agent proved the export tests red by editing `src/lib/format/export-format-common.ts` in place and then restoring it. The final diff was checked and the file was restored, but the instruction was to prove red in a scratch copy.
- The Phase 3 testing review redid all prove-red work in a scratch git worktree.

## D10. CSV age exclusion is tested at component level

- The age exclusion happens in the export components before the formatter runs, so it is tested there.
- Phase 2 claimed the CSV case was asserted at component level, but no test exported CSV.
- Phase 3 added compatible-CSV runs to `password-export.test.tsx` and `team-export.test.tsx`.

## D11. Post-quantum age keys accepted without a public key (user decision, Phase 3)

- Plan (Phase 1): only the classic `AGE-SECRET-KEY-1…` form; the post-quantum form was rejected.
- Found in Phase 3: `age-keygen` v1.4.0 generates `AGE-SECRET-KEY-PQ-1…` (77 characters) by default, so its default output triggered the format warning.
- Decision (user):
  - Accept the post-quantum form as `keyType: "age"` after bech32, HRP and 32-byte validation.
  - Store no public key.
  - Reason: deriving the `age1pq1…` recipient would need `@noble/post-quantum`, which depends on `@noble/curves` and `@noble/hashes` 2.5.0 and would widen the dependency change.
- The consequence is recorded as plan SC10.

## D12. A failed parse clears only form-derived fields (Phase 3)

- Plan C2 (Phase 1) reset `publicKey`, `keyType`, `keySize` and `fingerprint` on every failed parse.
- This caused data loss for entries whose key does not auto-parse (for example imported RSA or PKCS#8 PEMs):
  - opening the edit form wiped their stored or hand-typed values;
  - a later save persisted the loss.
- Actual:
  - Only values the form derived from an earlier successful parse are reset.
  - A parse sequence counter drops stale results.
  - An auto-filled comment is released when the key changes to one without a comment.
- Plan C2 was updated.

## D13. Separate i18n keys for the personal form (Phase 3)

- Plan C5 (Phase 1) changed the text of the shared `privateKeyFormatWarning` and `privateKeyPlaceholder` keys.
- The team SSH form renders those keys too, so it advertised age support it does not have (SC1).
- Actual:
  - The personal form uses new `privateKeyFormatWarningWithAge` and `privateKeyPlaceholderWithAge` keys.
  - The shared keys keep their `main` text.

## D14. `passwd-sso` JSON export now carries SSH private keys

- The plan called this a bug fix (F5) and did not record the exposure.
- Before this change:
  - The `passwd-sso` JSON `sshKey.privateKey` read `e.password`. SSH entries have no `password`, so the value was always `null`.
  - The `passwd-sso` CSV already carried `privateKey`.
- Now JSON matches CSV, so an unprotected `passwd-sso` JSON file holds the SSH private key. This is consistent with the other secrets that profile exports (login passwords, card numbers). Password protection remains the user's control.
- Accepted as the profile's purpose (lossless restore).

## D15. Compatible profile description updated (Phase 3)

- `profileCompatibleDesc` (en/ja) now names SSH private keys, their passphrases and age key entries among the omitted fields, so the D7 change is visible before export.

## D16. The public key is tracked apart from the other derived fields

- Plan C2 (before Phase 3 round 2): one "derived" flag covered `publicKey`, `keyType`, `keySize` and `fingerprint`, and a post-quantum parse set `publicKey` to `""`.
- Actual: `derivedPublicKeyRef` tracks the public key on its own. `manualPublicKeyRef` remembers the latest non-derived public key (stored, or typed by hand) and the private key it belongs to (the stored key; the key in the field when typed; `""` when typed before any key, adopted by the first key that parses; `null` when stored without a private key, adopted by none). When a parse leaves no derived public key (post-quantum, or failure), the field shows the remembered public key only if it belongs to the key now in the field; otherwise a post-quantum parse clears it and a failure leaves a non-derived value alone. Clearing the private key releases the auto-filled comment and forgets a recipient typed before any key. Pasting the stored key back restores the stored public key, key type, key size, fingerprint and comment.
- Why: Round 2 found that opening and saving a post-quantum entry wiped a stored or hand-typed `age1pq1…` recipient, and that a failed parse wiped a public key the user had edited. Round 3 found that the Round 2 fix kept the old key's recipient when the key was replaced, and that re-pasting an unparseable stored key lost its metadata. Round 4 found that the Round 3 owner flag lost the stored public key and comment when the stored key came back after an interim post-quantum paste, and let a post-quantum key adopt a public key stored without a private key. Remembering the value with its owner, instead of only the owner, covers all of these with one rule.

## D17. The public key field refuses private-key text

- Plan: no check on the public key field.
- Actual: the personal form shows `publicKeyHoldsSecretWarning` under the public key and disables save (`submitDisabled`, with the submit handler refusing too) when the field contains an age identity (`containsAgeSecretKeyText` in `src/lib/crypto/age-key.ts`, same marker as the CLI guard), a `-----BEGIN … PRIVATE KEY-----` armor line or a `PuTTY-User-Key-File-` header. It matches armor and file headers, not the phrase, so an `ssh-*` line whose comment mentions a private key is not refused. `SshKeyFields` gained an optional `publicKeyWarning` prop. The team form and other write paths are unchanged (SC1, SC11).
- Why: a post-quantum recipient can only be recorded by typing it, and `age-keygen` prints it next to the secret line, so a mis-paste would put the secret into the overview blob and behind "copy public key", outside `requireReprompt`.
