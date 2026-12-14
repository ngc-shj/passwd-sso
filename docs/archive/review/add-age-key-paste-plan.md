# Plan: add-age-key-paste

Branch: `feature/add-age-key-paste`

## Project context

- Type: web app (Next.js) + CLI (`cli/`) sharing the vault blob format
- Test infrastructure: unit + integration + CI/CD. Root vitest; `cli/` has its own vitest (`cd cli && npx vitest run`) and `tsc --noEmit`.
- Verification environment constraints:
  - VE1: CI does not run `age-keygen`. Fixtures are committed as literals (throwaway test keys, never used for real data), with a comment giving the generation command.
  - VE2: X25519 via Web Crypto has browser gaps. Resolved by `@noble/curves` (no runtime gap). No manual-only paths.

## Objective

Let a user paste an age secret key into the personal SSH-key entry form: the classic X25519 form (`AGE-SECRET-KEY-1…`, `age-keygen -pq=false`) or the post-quantum form (`AGE-SECRET-KEY-PQ-1…`, the `age-keygen` default as of age v1.4.0). The form detects the format and stores the entry as an `SSH_KEY` entry with `keyType: "age"`. For a classic key it derives and stores the age public recipient (`age1…`); for a post-quantum key it derives no public key (decision recorded in Phase 3: the hybrid ML-KEM-768 + X25519 recipient is not derived; see D11); a recipient the user types for that key is stored. The entry can be saved and viewed. Nothing decrypts with it, and the CLI SSH agent never loads it.

Decision recorded (user, this review): the compatible JSON export no longer carries SSH key material. Its `privateKey` and `passphrase` are `null` (the passphrase is the same class of secret and sits on the same line). The `passwd-sso` profile carries both. The pre-existing `e.password` read is replaced: compatible writes `null`, `passwd-sso` writes `e.privateKey`. Because compatible output never carries the secret, no containment check is needed on the export side.

## Requirements

Functional:

- F1. Pasting a single-line age secret key into the personal SSH-key form auto-detects it, shows the `AGE` key type and, for a classic key, the derived `age1…` public key, and enables save. A post-quantum key derives no public key.
- F2. Pasting an OpenSSH key behaves exactly as before.
- F3. Any other pasted text (malformed age, multi-line `age-keygen` file, lowercase) shows a format warning and clears derived fields; saving is still allowed (same as OpenSSH today). The raw text is stored in `privateKey`. The CLI guard (C4) is the only place that inspects `privateKey` content.
- F4. The entry detail view shows the key type and public key for age entries. The list view shows the key type only, as it does for OpenSSH entries today.
- F5. In the `passwd-sso` profile JSON, the SSH_KEY `privateKey` is written from `e.privateKey` (the current read of `e.password` always yields `null`). This also applies to the team export, which feeds the same formatter.

Non-functional:

- N1. The age secret key is never logged and never placed in an error message. Outside the encrypted blob it is persisted only by user-initiated actions that carry every secret of the entry: share copies (SC7), the `passwd-sso` profile export (web JSON and CSV), and the CLI's `export` command and `agent --decrypt` JSON output (both dump the decrypted blob, as for every entry type).
- N2. No Prisma schema change; no new server route; no server-side change.
- N3. The CLI SSH agent never loads an age entry. The server does not check key type (it cannot: `keyType` is inside the encrypted blob).
- N4. The team SSH-key form is unchanged (SC1): it keeps the OpenSSH-only `privateKeyPlaceholder` / `privateKeyFormatWarning` strings. The personal form uses separate keys (`privateKeyPlaceholderWithAge`, `privateKeyFormatWarningWithAge`) so the shared namespace does not advertise age support in the team form.

## Technical approach

- Parsing: new `src/lib/crypto/age-key.ts` exports `parseAgeSecretKey(text)` (C1) and `isAgeSecretKeyText(text)` (routing predicate: trimmed text starts with `AGE-SECRET-KEY-1` or `AGE-SECRET-KEY-PQ-1` case-sensitively and contains no newline). Decode bech32 with `@scure/base` (`bech32`, BIP-173); for a classic key derive the X25519 public key with `@noble/curves` (`x25519.getPublicKey`) and encode with HRP `age`. Both are new dependencies pinned to exact versions.
- Form: `personal-ssh-key-form.tsx` branches once, inside `applyParsedPrivateKey`, which both the change handler and the initial-load effect already call. Single-line age secret input goes to the age parser; everything else goes to the existing OpenSSH path (which warns for non-OpenSSH text).
- CLI: `cli/src/commands/agent.ts` `loadSshKeys` skips an entry when `blob.keyType === "age"` or when `blob.privateKey` contains `AGE-SECRET-KEY-` after `toUpperCase()` (covers both identity forms). The CLI package cannot import `age-key.ts`; the literal is duplicated, and the guard test asserts it is a prefix of every identity prefix the parser accepts. This is the barrier the plan relies on; `loadKey` also refuses age text structurally (no OpenSSH/PEM parse; `detectKeyType` rejects x25519), as defence in depth.
- Export: in `password-export.tsx` and `team-export.tsx`, the list passed to the formatter is `const written = exportProfile === "compatible" ? entries.filter((e) => !(e.entryType === ENTRY_TYPE.SSH_KEY && e.keyType === "age")) : entries;` (age entries excluded from compatible for importer safety; the `passwd-sso` profile keeps every entry). `written` is passed to `formatExportContentShared`, and `written.length` is the audit `entryCount`. The excluded count is `entries.length - written.length` (zero for `passwd-sso`).
- Formatter: `formatExportJson` SSH_KEY branch sets `privateKey: profile === "passwd-sso" ? e.privateKey : null` and `passphrase: profile === "passwd-sso" ? e.sshPassphrase : null`.

## Contracts

- **C1** `parseAgeSecretKey(text: string): Promise<{ publicKey: string | null } | null>` in `src/lib/crypto/age-key.ts`. `publicKey` is the `age1…` recipient for a classic key and `null` for a post-quantum key.
  - Input bounds: trim outer whitespace only. Reject if the trimmed length is not exactly 74 characters for the classic form (`AGE-SECRET-KEY-` 15 + `1` separator + 52 data characters for 32 bytes + 6 checksum) or 77 for the post-quantum form (`AGE-SECRET-KEY-PQ-` 18 + 1 + 52 + 6), or if it contains any internal whitespace. Do not strip internal whitespace.
  - Catch-all: every failure path returns `null`. The cause is never logged, never rethrown, and never included in a message.
  - Checks: uppercase prefix (`AGE-SECRET-KEY-1` or `AGE-SECRET-KEY-PQ-1`); bech32 checksum (`@scure/base`); decoded HRP equals the prefix's HRP; decoded payload exactly 32 bytes. Given the fixed length and prefix, the HRP and 32-byte checks are reachable only through checksum-valid crafted strings and largely back each other up; the tests name what each input actually exercises. The test pins that `@scure/base` rejects non-zero padding (strict `fromWords`); the test builds that input with `bech32.encode`.
  - Control class: input validator (fail-closed: `null` → warning, no derived fields stored).
  - Adjudication authority: the bech32 checksum from `@scure/base` for encoding; the 32-byte length check for the scalar.
  - Invariant: output `publicKey` starts with `age1` for a classic key and is `null` for a post-quantum key; the secret never appears in the return value or any log.
  - Forbidden patterns, checked by `src/lib/crypto/age-key.guard.test.ts`. The scanner is a pure function `findForbiddenMatches(source: string, pattern: RegExp): string[]` defined in that test file. The real-file test enumerates `src/**/*.{ts,tsx}` and `cli/src/**/*.ts` (excluding `*.test.*`, and excluding the allowlisted files listed below) and asserts zero matches. The prove-red test feeds a planted line in memory and asserts a match.
    - pattern: `console\.` in `src/lib/crypto/age-key.ts` and `src/components/passwords/personal/personal-ssh-key-form.tsx` — reason: no logging on the age path
    - pattern: `(localStorage|sessionStorage|indexedDB)` in the same two files — reason: no secret persistence outside the encrypted blob
    - pattern: `AGE-SECRET-KEY` in `src/**` and `cli/src/**` — allowlist: `age-key.ts`, `cli/src/commands/agent.ts`, and `*.test.*`. Reason: the secret prefix belongs to the parser and the CLI guard
    - pattern: `/age-secret-key-(pq-)?1[a-z0-9]{10,}/i` in non-test source — reason: no hardcoded secrets
    - every rule must select at least one file, and the `sshKey` block extractor throws when the block is missing, so no rule can pass by scanning nothing
  - Acceptance (one test each):
    - `age-keygen` fixture: `age-keygen -y` public key equals parser output
    - post-quantum fixture (`age-keygen` default) → `{ publicKey: null }`
    - wrong checksum (classic and post-quantum) → `null`
    - lowercase prefix → `null`
    - mixed case → `null`
    - truncated input → `null`
    - checksum-valid 33-byte and 31-byte payloads → `null`
    - checksum-valid string whose HRP is not `age-secret-key-` → `null`
    - internal space → `null`
    - non-zero padding → `null`
    - a spy on `console.*` during malformed parses, including ones that fail inside the library (checksum, padding), records no calls
    - the return value of a malformed-key parse does not contain the input secret

- **C2** Format routing and state in `personal-ssh-key-form.tsx`.
  - `applyParsedPrivateKey` branches once: `isAgeSecretKeyText(pem)` → `parseAgeSecretKey`; otherwise the existing `parseSshPrivateKey` path. Multi-line input is not routed to the age path (it fails the predicate) and shows the warning (F3). The change handler and the initial-load effect already call this function, so neither changes.
  - On a failed parse (either path), the warning is set and `privateKey` keeps the pasted text (F3). `publicKey`, `keyType`, `keySize` and `fingerprint` are reset to `""`/`0` only when they hold values this form derived from an earlier successful parse; values loaded from the stored entry are kept (as on `main`), and so is a public key typed by hand (the public key is tracked separately from the other three because the user can edit it), so opening an entry whose key does not auto-parse (e.g. an imported RSA PEM) does not wipe its stored public key. A comment that a parse filled in is cleared when the key is replaced by one without a comment (or fails), unless the user edited it.
  - The key fields are a function of the private key now in the field (D16):
    - `publicKey`: a value typed by hand beside this key, else the one derived from it, else the stored one if this is the stored key, else (failed parse only) a value typed before any key, else empty. A value typed before any key goes to the next key that parses; clearing the private key drops it.
    - `keyType`, `keySize`, `fingerprint`: derived from this key, else the stored values if this is the stored key, else empty.
    - `comment`: the user's (stored or typed) until a key brings its own comment; from then on it follows the key in the field: that key's comment, the stored comment for the stored key, or none.
  - So a key never shows another key's public key or metadata, and pasting the stored key back after any interim paste, clear or failed parse restores what was stored. These rules are checked over every sequence of up to three actions by the invariant test in `personal-ssh-key-form.test.tsx`.
  - A public key field that contains private-key text (`containsAgeSecretKeyText` from the parser module, an upper-case `BEGIN … PRIVATE KEY` or `END … PRIVATE KEY` armor line in PEM, PGP or SSH2 style, or a `PuTTY-User-Key-File-` header) shows a warning and disables save (the submit handler refuses too), since the public key lands in the overview blob and behind "copy public key", outside the reprompt that guards `privateKey` (D17).
  - Clearing the private key clears the four fields and releases the auto-filled comment (unless the user edited it).
  - Only the latest parse may write state (a sequence counter drops results that settle after a newer paste or a clear).
  - Both fingerprint copy actions of the entry card and row are hidden when the stored `fingerprint` is null: the overflow-menu item and the inline quick-copy button (`entry-actions-menu.tsx`, `hasFingerprint`), so an age entry does not offer to copy nothing.
  - On unmount, state is not persisted; the secret is only in component state (accepted, see Considerations).
  - Acceptance:
    - age paste → `keyType` `"age"`, `publicKey` `age1…`, `fingerprint` `""` in state
    - OpenSSH paste after age → age-derived fields cleared, OpenSSH values set
    - truncated age paste → warning shown, `publicKey` `""`, save still enabled
    - OpenSSH paste then broken key (null result and rejected parse) → all four derived fields and the auto-filled comment cleared
    - edit mode, unparseable stored key with stored `publicKey`/`keyType`/`keySize`/`fingerprint`/`comment` → all kept and saved
    - an OpenSSH parse that settles after a later age paste → ignored
    - post-quantum paste → `keyType` `"age"`, `publicKey` empty, no warning
    - multi-line `age-keygen` file paste → warning shown, no `publicKey`, save still enabled
    - leading whitespace and CRLF on a single line → accepted after trim
    - lowercase `age-secret-key-1` → not routed to the age path; warning shown
    - edit mode: `initialData.privateKey` with age text is re-parsed
    - `password-card.test.tsx` and `password-row.test.tsx`: age entry (fingerprint null) → no fingerprint copy action

- **C3** `SSH_KEY` blob and overview shape for age entries, as the form serialises it today (`||` → `null`).
  - Blob: `privateKey` = the text as pasted (D3); `publicKey` = `age1…` (classic) or, for post-quantum, the recipient typed for that key or `null`; `keyType` = `"age"`; `keySize` = `null`; `fingerprint` = `null`; `passphrase` = `null`; `comment` = entered value or `null`.
  - Overview blob: `keyType`, `fingerprint` = `null`, `publicKey`, `comment` (form lines ~225-231).
  - No schema or migration change (blob is encrypted JSON; `keyType` is a free string in `src/lib/validations/share.ts`).
  - Consumer-flow walkthrough:
    - Detail `src/components/passwords/detail/sections/ssh-key-section.tsx` reads `keyType`, `publicKey`, `fingerprint`; `fingerprint` null is guarded by truthy checks.
    - Share view `src/components/share/share-entry-view.tsx:351-352` reads `keyType`, `keySize`; `keySize` null shows `keyType` alone.
    - List view `src/lib/vault/personal-vault-list-adapter.ts:92-93` reads `keyType` and `fingerprint` from the overview only. It does not read `publicKey`, and that stays unchanged.
    - CLI `cli/src/commands/agent.ts` `loadSshKeys` reads `keyType`, `privateKey`, `publicKey`, `comment`, `title`, `passphrase`, `requireReprompt` (covered by C4).
    - Sign authorize `src/app/api/vault/ssh/sign-authorize/route.ts` reads only `keyId` and looks up by `id`, `userId`, `entryType`. It does not read `keyType`.
    - Export reads `keyType` (exclusion) and `privateKey` (passwd-sso profile only) (covered by C6).
  - Acceptance: the personal form test captures the submitted payload and asserts each field above, including `null` literals, and the overview blob fields.

- **C4** CLI guard in `loadSshKeys`: skip when `blob.keyType === "age"` or `blob.privateKey.toUpperCase().includes("AGE-SECRET-KEY-")`. Placed after the existing null check (`cli/src/commands/agent.ts:120`, `if (!blob.privateKey || !blob.publicKey) continue;`) and before `parsePublicKeyBlob`, so `blob.privateKey` is non-null at the guard.
  - Control class: fail-closed verification gate (skip = deny).
  - This is the only barrier the plan relies on for age entries. Two further rejections exist in the code (`parsePublicKeyBlob` rejects a bare `age1…` with one token; `loadKey` rejects `AGE-SECRET-KEY-1…` text), but the plan does not count on them.
  - Adjudication authority: the decrypted blob's `keyType`, and `toUpperCase()` containment on `privateKey`. Over-matching (for example `ſ` → `S`) is fail-closed and pinned by a test.
  - Acceptance:
    - test in `cli/src/__tests__/unit/agent.test.ts` (mocks `loadKey`, reaches `loadSshKeys` through `agentCommand({})`): an entry whose `publicKey` contains a second whitespace-separated base64 token (`age1… AAAA`), so `parsePublicKeyBlob` would succeed and the guard is the only barrier; asserts the mocked `loadKey` is not called
    - second variant: `keyType` null, `privateKey` a full multi-line age-keygen file → not loaded
    - third variant: lowercase `age-secret-key-1` text in `privateKey` → not loaded
    - fourth variant: `ſ`-containing text that upper-cases to the marker → not loaded (pins the `toUpperCase` choice)
    - fifth variant: `keyType: "age"` with a `privateKey` that has no marker → not loaded (pins the keyType disjunct on its own)
    - post-quantum `privateKey` → not loaded
    - a regression fails at once: the deny tests make `startAgent` throw, so a loaded key does not hang the foreground loop
    - prove-red: delete the guard line, the first test fails
    - an OpenSSH entry in the same run still loads (asserted in `agent.test.ts`)
    - an age-only vault: `loadSshKeys` reports "No valid SSH keys could be loaded." and exits 1 (asserted with `rejects`)
    - second-barrier test in `cli/src/__tests__/unit/ssh-key-agent.test.ts` (real `loadKey`): the genuine classic and post-quantum fixtures are rejected

- **C5** i18n: `messages/en/SshKeyForm.json` and `messages/ja/SshKeyForm.json`. Add `privateKeyFormatWarningWithAge` and `privateKeyPlaceholderWithAge` for the personal form; leave `privateKeyFormatWarning` and `privateKeyPlaceholder` (OpenSSH-only, used by the team form) unchanged (N4).
  - Acceptance: the existing `personal-ssh-key-form.test.tsx` keeps its own per-file `vi.mock("next-intl")` key-echo mock (it is not global), and its assertion for the warning is updated to the new `en` text key. The `ja` rendered warning is asserted in a separate test file, `personal-ssh-key-form.ja.test.tsx` (`// @vitest-environment jsdom`). It loads the `ja` bundles through `loadNamespaces("ja", <group>)` from `@/i18n/messages`, using a group from `src/i18n/namespace-groups.ts` that contains all four namespaces the form uses (`SshKeyForm`, `PasswordForm`, `Common`, `TravelMode`), and wraps the form in `NextIntlClientProvider` with `locale="ja"`. It mocks the same non-translation hooks the en test mocks (personal-ssh-key-form.test.tsx lines 28-119). The repo precedent is `src/app/[locale]/vault-reset/page.messages.test.tsx`. Key parity is covered by the existing `src/i18n/messages-consistency.test.ts`.

- **C6** Export of `SSH_KEY` entries.
  - Formatter: JSON `sshkey` branch in `export-format-common.ts` sets `privateKey` and `passphrase` as in Technical approach. The `e.password` read is removed.
  - Invariant: in the web export, `passwd-sso` is the only profile that carries SSH key material (`privateKey`, `passphrase`) in JSON or CSV. (The CLI `export` command is a separate path that dumps decrypted blobs; see N1.) Before this change `passwd-sso` JSON never carried the SSH private key (it read `e.password`, which SSH entries do not have) while `passwd-sso` CSV did; JSON now matches CSV. Recorded as D14. Compatible output is safe without relying on the age exclusion, because those fields are `null` there regardless of `keyType`.
  - Fixtures: every C6 fixture is new. The existing `export-format-common.test.ts`, `password-export.test.tsx` and `team-export.test.tsx` have no `SSH_KEY` cases.
  - Exclusion (`password-export.tsx` and `team-export.tsx`, compatible profile only): `written` excludes SSH_KEY entries with `keyType === "age"` (see Technical approach). The `passwd-sso` profile keeps them.
  - Count: `ageExcludedCount = entries.length - written.length`, with a new message key `exportAgeExcluded` in `messages/{en,ja}/Export.json`. It does not reuse `skippedCount` or `exportSkipped` (those mean decrypt/parse failure). Shown as `toast.warning` when non-zero.
  - Audit: `entryCount` is `written.length`. The excluded count is in the toast only.
  - CSV: the compatible CSV has no private-key column and is unchanged. The `passwd-sso` CSV already writes `entry.privateKey` and is unchanged.
  - Acceptance (one test each):
    - compatible JSON, OpenSSH entry: `privateKey` is `null`
    - `passwd-sso` JSON, OpenSSH entry: `privateKey` equals the stored value
    - team export, `passwd-sso` JSON: `privateKey` equals the stored value
    - compatible JSON, team export: `privateKey` is `null`
    - compatible CSV, OpenSSH entry: present, no private-key column added
    - compatible JSON and CSV, valid age entry (`keyType` set): absent (component level, personal and team)
    - compatible export with an age entry: `ageExcludedCount` equals the excluded count, and the `exportAgeExcluded` toast is shown
    - compatible export with only age entries excluded: `skippedCount` toast is not shown
    - compatible JSON, OpenSSH entry: `passphrase` is `null`; `passwd-sso` JSON: `passphrase` equals the stored value
    - team export, compatible JSON with an age entry: the age entry is absent, `ageExcludedCount` is 1, and the `exportAgeExcluded` toast is shown (`team-export.test.tsx`)
    - `passwd-sso` export with an age entry: `ageExcludedCount` is 0 and the entry is present (`password-export.test.tsx` and `team-export.test.tsx`)
    - `passwd-sso` profile, age entry: present with `keyType: "age"` and its `privateKey` (formatter JSON and CSV; team export output)
    - `audit entryCount` equals `written.length` in `password-export` and in `team-export`

## Forbidden patterns (plan-wide)

Enforced by the same scanner in `age-key.guard.test.ts` (the real-file test), not only by review:

- pattern: `keyType\s*(===|!==|==)\s*["']age["']` outside `cli/src/commands/agent.ts`, `age-key.ts`, `password-export.tsx`, and `team-export.tsx` — reason: the age check lives in the places that enforce or detect it
- pattern: `e\.password` in `src/lib/format/export-format-common.ts` — reason: the SSH private key comes from `privateKey`
- pattern: `eval\(|new Function\(` in `src/**` and `cli/src/**` — reason: general

## Go/No-Go Gate

| ID | Subject | Status |
| --- | --- | --- |
| C1 | `parseAgeSecretKey` parser, input bounds, source-scan guard | implemented; Phase 3 reviewed |
| C2 | Form routing, state reset, fingerprint copy | implemented; Phase 3 reviewed |
| C3 | Blob and overview shape for age | implemented; Phase 3 reviewed |
| C4 | CLI agent guard (keyType or content; sole enforcing barrier) | implemented; Phase 3 reviewed |
| C5 | i18n warning text and `ja` rendering test | implemented; Phase 3 reviewed |
| C6 | Export: compatible JSON drops SSH private key; `passwd-sso` carries it; age excluded from compatible; separate counter | implemented; Phase 3 reviewed |

## Files to change

- `src/lib/crypto/age-key.ts` (new), `age-key.test.ts` (new), `age-key.guard.test.ts` (new)
- `src/components/passwords/personal/personal-ssh-key-form.tsx` and `personal-ssh-key-form.test.tsx` (existing; `en` assertion updated)
- `src/components/passwords/personal/personal-ssh-key-form.ja.test.tsx` (new): `ja` rendered warning
- `src/components/passwords/detail/entry-actions-menu.tsx` (`hasFingerprint` prop), `password-card.tsx`, `password-row.tsx`, `password-card.test.tsx`, `password-row.test.tsx` (fingerprint copy hidden when null; D2)
- `src/components/passwords/detail/sections/ssh-key-section.test.tsx` (existing): `keyType` and `publicKey` render for an age entry (the section itself needs no change)
- `src/lib/format/export-format-common.ts` and `export-format-common.test.ts`
- `src/components/passwords/export/password-export.tsx` and `password-export.test.tsx` (existing)
- `src/components/team/management/team-export.tsx` and `team-export.test.tsx` (existing)
- `messages/en/Export.json`, `messages/ja/Export.json` (`exportAgeExcluded`; `profileCompatibleDesc` names the omitted SSH key material)
- `cli/src/commands/agent.ts`, `cli/src/__tests__/unit/agent.test.ts`, `cli/src/__tests__/unit/ssh-key-agent.test.ts`
- `messages/en/SshKeyForm.json`, `messages/ja/SshKeyForm.json`
- `package.json`, `package-lock.json` (new exact-pinned deps; root `@noble/hashes` pinned exactly to keep one copy, D4)
- `scripts/checks/crypto-auth-deps-manifest.json` (`@noble/curves` and `@scure/base` registered as security-owned packages; D6)

## Testing strategy

- Unit: `age-key.test.ts` — fixtures from `age-keygen` (comment with the generation command); one test per C1 invalid case, named individually; console spy; return-value check
- Source-scan guard: `age-key.guard.test.ts` — pure scanner; real-file test over the enumerated set; prove-red on an in-memory planted line
- Component: `personal-ssh-key-form.test.tsx` — every C2 acceptance case (including multi-line), C3 payload and overview assertions, `en` warning
- Component (ja): `personal-ssh-key-form.ja.test.tsx` — `ja` warning, with `loadNamespaces("ja", <group>)` and the hook mocks described in C5
- Card: `password-card.test.tsx` — C2 fingerprint copy hidden for null fingerprint
- Detail: `ssh-key-section.test.tsx` — `keyType` and `publicKey` render for an age entry
- CLI unit: C4 four variants with prove-red; OpenSSH still loads; age-only vault message; second-barrier `loadKey` rejection test
- Export: C6 cases in `export-format-common.test.ts`, `password-export.test.tsx`, `team-export.test.tsx`
- Mandatory, all of them: root `npx vitest run`; `cd cli && npx vitest run`; `cd cli && npx tsc --noEmit`; `npx next build`; `npm run lint`
- Phase 2 dependency gate: `npm ls @noble/hashes` shows one copy; advisory check for both new packages

## Considerations & constraints

- Scope contract:
  - SC1: team SSH-key form (`team-ssh-key-form.tsx`) age paste. Deferred to a follow-up PR. Current behaviour: age text fails the OpenSSH parser, shows the warning, and is saved with `privateKey` set and `keyType` empty. The CLI does not load it (C4 content check), and no private key reaches compatible output (C6).
  - SC2: iOS and browser-extension paste and decode of `keyType: "age"`. Deferred to the iOS / extension parity follow-up. iOS decodes `keyType` as a string; to be verified there.
  - SC3: decryption with age keys (CLI, ssh-agent, `age` interop). Out of scope by decision.
  - SC4: CSV/JSON import of age entries (`src/components/passwords/import/password-import-payload.ts:160`). Deferred to a follow-up. Imported age text is stored in `privateKey`; the CLI does not load it (C4); compatible output does not carry it (C6).
  - SC5: server-side handling of age entries in sign-authorize. The server cannot read `keyType` (encrypted blob; no plaintext column), so it cannot refuse them. The CLI never calls sign-authorize for an age entry, because it never loads one (C4). The residual is a direct call with an `ssh:sign`-capable token naming an age entry's ID: it can return `authorized: true` and write an audit row, as it can for any SSH_KEY entry ID today. No signature is produced. Changing this needs a schema change, which is out of scope.
  - SC6: list-view public key. Not shown; the list shows `keyType` only.
  - SC7: sharing. A share link of an age entry carries `privateKey` to the recipient (`src/components/share/share-dialog.tsx:154`, rendered at `src/components/share/share-entry-view.tsx:354`). The share copy is encrypted server-side and created by a user action. This is the same behaviour as an OpenSSH entry today. Not excluded.
  - SC8: non-SSH_KEY entries. Age text typed into a LOGIN `password` field or a secure note is not an SSH entry. It is not excluded from any export, as today. Out of scope; the user placed that text there deliberately.
  - SC9: "is this age?" is decided three ways. The form routes by `isAgeSecretKeyText`; the web export excludes by `keyType === "age"`; the CLI skips by `keyType` or content. Entries with age text but no `keyType` (team form, import, multi-line files, malformed pastes) are skipped by the CLI but included in compatible export, where their secret fields are `null` anyway (C6). The only effect is that the `exportAgeExcluded` count covers `keyType: "age"` entries only. Accepted.
  - SC11: the private-key-text check on the public key covers the personal form only. Import, the team form, REST API v1 and the CLI write `publicKey` unchecked, and entries saved earlier keep whatever their `publicKey` holds until edited; the server cannot inspect E2E-encrypted blobs, so it cannot find or clean them. Follow-up: share the check across those write paths.
  - SC10: a post-quantum age entry without a typed recipient has no stored public key, so the entry's "copy public key" action reports an empty field (`copyEmpty` toast) instead of being hidden. Hiding it would need the overview `publicKey` plumbed into the list adapters. Accepted for this PR.
- Accepted risk: the age secret lives in React state and the DOM input until save or unmount, and JS strings cannot be zeroed. Same as the existing OpenSSH path.
- Dependencies: `@scure/base` and `@noble/curves`, exact versions. `@noble/curves` depends on `@noble/hashes`; the lock file must keep a single `@noble/hashes` copy (root pins exactly `2.4.0`).

## User operation scenarios

1. Paste a single-line age key with a trailing newline and leading whitespace → trimmed, `age1…` shown.
1a. Paste a post-quantum age key (`age-keygen` default) → accepted as `age`, no public key shown.
2. Paste a single-line age key with a CRLF line ending → accepted.
3. Paste a truncated age key → warning; save still allowed; no derived public key stored; not loaded by the CLI.
4. Paste a full `age-keygen` output file → warning; saved raw; not loaded by the CLI.
5. Paste an OpenSSH key after an age key → age fields cleared; OpenSSH path runs.
6. Edit an existing age entry → form loads, `initialData.privateKey` re-parsed via the age path.
7. Run the CLI agent with an age entry and an OpenSSH entry → only OpenSSH loaded; age entry skipped silently.
8. Run the CLI agent with an age-only vault → "No valid SSH keys could be loaded.", exit 1.
9. Export in the default compatible profile → age entries excluded, count shown in the `exportAgeExcluded` toast; OpenSSH entries included with `privateKey` null (JSON) and unchanged CSV.
10. Export in the `passwd-sso` profile → age entries included; OpenSSH entries included with `privateKey`.

## Carried-Forward Plan Findings

None open at Critical or Major. Minor items were resolved in the plan or recorded as scope (SC1–SC8). No item is routed to Phase 2 without an entry here.
