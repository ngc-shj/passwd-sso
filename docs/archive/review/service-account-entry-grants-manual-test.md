# Manual Test Plan: service-account-entry-grants

Tier-2 (auth / crypto): service-account tokens, ECDH-wrapped ItemKeys, macOS Keychain storage.

## Pre-conditions

- Dev server on `:3001` built from this branch (`npm run dev`), migrations applied (`npm run db:migrate`). Do not use the live `:3000` instance; it shares the dev DB (E3).
- A throwaway tenant admin who is OWNER of a throwaway team with an unlocked team vault.
- One team login entry created on this branch (ItemKey v1).
- macOS host z1mn reachable over ssh, with the CLI built from this branch (`cd cli && npm run build`) and `PSSO_PASSPHRASE` **unset**.
- A throwaway service account bound to the team, with a token holding `grants:read`.

## Steps

### E1 — Keychain backend and an unattended run (z1mn)

1. `passwd-sso sa keygen --key keychain:psso-e1` → prints the public JWK and fingerprint.
2. Paste the JWK into Settings → Developer → Service accounts → the SA → Public key; confirm the fingerprint matches step 1.
3. On the entry, Machine access → Grant: pick the SA, paste the fingerprint from step 1 (try one wrong character first).
4. `passwd-sso sa token set --token-ref keychain:psso-e1-token` and paste the `sa_` token.
5. Write a secrets config with `serviceAccount: { id, keyRef: keychain:psso-e1, tokenRef: keychain:psso-e1-token }` mapping one env var to the entry's password; run `passwd-sso run -- printenv <VAR>` from the logged-in session (Terminal, or a one-shot LaunchAgent), then once from a plain ssh session.
6. `passwd-sso sa keygen --key keychain:psso-e1` again (no `--replace`).
7. Force a failing write: `passwd-sso sa keygen --key keychain:psso-e1-locked` with the login keychain locked (`security lock-keychain`).

### E2 — launchd, no TTY (z1mn)

1. Install a LaunchAgent with `StartCalendarInterval` a few minutes ahead running the step-5 command, stdout/stderr to a log file. Keep the config's `file:` refs relative (or use `keychain:` refs): launchd starts the job at `/`, and relative refs resolve against the config file's directory.
2. After the first run, make the grant not live without deleting it: re-key the entry from the team's key-rotation page (or register a different SA key). Let the job fire twice more.
3. Revoke the grant in the web UI; let the job fire once more.

## Expected result

- E1-1: one Keychain item `psso-e1` / account `passwd-sso`; the private key never printed.
- E1-3: the wrong fingerprint sends no POST (network tab) and shows a mismatch; the right one creates a live grant.
- E1-5: from the logged-in session the variable's value is printed, `SA_ENTRY_GRANT_ACCESS` appears in the team audit log and `PSSO_SA_TOKEN` is absent from the child env. From a plain ssh session the login keychain answers errSecInteractionNotAllowed: the run exits non-zero naming that the keychain cannot be used from this session and what to do instead.
- E1-6: refused with a non-zero exit, Keychain item unchanged.
- E1-7: non-zero exit, no public key printed, nothing stored. Note the `security -i` line length observed (~650 chars expected) works for a real key.
- E2-1: exit 0 in the agent log, one `SA_ENTRY_GRANT_ACCESS` row.
- E2-2: each firing exits non-zero with the "is not live (item_key_changed)" (or `sa_key_changed`) message from the 409 `SA_GRANT_NOT_LIVE`, and writes exactly one `SA_ENTRY_GRANT_ACCESS_REFUSED` row (group `machineAccess`) — two firings, two rows, and no more between firings (no crash loop).
- E2-3: non-zero exit with the "No grant for entry" message (404); no new audit row.

## Rollback

- `launchctl unload` and delete the LaunchAgent plist.
- `security delete-generic-password -s psso-e1 -a passwd-sso` (and `psso-e1-token`).
- Revoke the grant, clear the SA public key, delete the throwaway SA, entry and team.

## Adversarial scenarios

- **Cross-tenant:** an SA token from tenant B requests tenant A's entry id via `/api/v1/sa/grants/<id>` → 404, no audit row in tenant A.
- **Token replay after deactivation:** deactivate the SA, reuse the token → 401; reactivate → the confirmation shows the paused-grant count, and the run works again.
- **Key substitution:** register a different public key for the SA → existing grants show `sa_key_changed`; the CLI with the old key gets 409 `SA_GRANT_NOT_LIVE`; refresh needs the new fingerprint pasted.
- **ItemKey rotation:** re-key the entry → grant invalidated (`item_key_changed`); restoring a history version does not revive it.
- **Scope:** an SA token without `grants:read` → 403; a JIT request for `passwords:read` is approved with `droppedScopes` listing it.
- **Redirect:** point the CLI base URL at a host that 302s to another host → the CLI refuses the redirect and the token is not sent onward.

## Results (2026-12-17, z1mn — macOS 26.6.2, arm64)

Server: this branch's dev server on the Linux host (`:3002`, e2e database), reached from z1mn through `ssh -R 127.0.0.1:3002:127.0.0.1:3002`; the web-side steps were driven by a scratch Playwright script as the seeded team owner. CLI built from this branch in a scratch directory on z1mn with its own `XDG_CONFIG_HOME` / `XDG_DATA_HOME`. Keychain steps ran in the user's GUI session through one-shot LaunchAgents (`launchctl bootstrap gui/<uid>`).

| Step | Result |
|---|---|
| E1-1 | Pass — public JWK and fingerprint printed, one item `psso-e1` / `passwd-sso`, no private key printed. The real `security -i` line (~650 chars) worked. |
| E1-2 | Pass — the fingerprint shown for the pasted JWK equals the host's; after registration the panel shows `0237bb10…ffde91ca` (shortened, S4). |
| E1-3 | Pass — one wrong character: confirm disabled, "一致しません。", 0 POSTs; the right paste: 1 POST, the grant lists as live. |
| E1-4 | Pass — `Token stored at keychain:psso-e1-token.` |
| E1-5 | Pass from the GUI session — value matched, 0 `PSSO_*` variables in the child, one `SA_ENTRY_GRANT_ACCESS` row. From plain ssh: refused; before the fix below the message was only "security find-generic-password failed (exit 36)". |
| E1-6 | Pass — refused with exit 1, the item's modification date unchanged. |
| E1-7 | Pass, run as the ssh-session write instead of locking the login keychain (same errSecInteractionNotAllowed path, without locking the owner's real keychain): exit 1, no public key printed, nothing stored. |
| E2-1 | Pass — the agent started in `/`; exit 0; access rows 1 → 2. |
| E2-2 | Pass — SA key changed through `PUT …/public-key` (the grant became `invalidated` / `sa_key_changed`); two firings, each exit 1 with "is not live (sa_key_changed)", refusal rows 0 → 2, nothing between firings. |
| E2-3 | Pass — revoke 204; the next firing exits 1 with "No grant for entry …"; no new access or refusal row. |
