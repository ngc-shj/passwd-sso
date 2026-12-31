# Coding Deviation Log: stepup-deferred-decisions

No deviation from the locked contracts.

Evidence that the tests can fail (run on a copy of the tree outside the repository, one
change at a time, after a green run of the unchanged copy): removing the step-up call
from each of the seven handlers, the step-up branch from each of the seven clients, the
unmount guard from `useInlineReauth`, and its latest-render lookup each fail at least one
of the tests added for them.

Added after the Phase 2 self-check (all three reviewers; no Critical):

- `grant-card.tsx` accept wipes the plaintext private key after encrypting it, as the
  token-based accept already did. The omission predates the branch, but a stale session
  would now leave two such buffers.
- The vault-setup E2E test asserts the New Item button: the form also goes away for an
  expired session and for a locked vault.
- The doc no longer says every refusal is replayed; a user without a passkey repeats it.
- The delegation row of `auth-surface-matrix.md` names symbols; its line numbers were
  already stale.
