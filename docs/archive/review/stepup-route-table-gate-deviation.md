# Coding Deviation Log: stepup-route-table-gate

- **Implementation not delegated.** The gate, its list and its test were written by the orchestrator, not by
  sub-agents: one script and one list whose reasons had to be read from the handlers together.
- **Files beyond the checklist.** `scripts/checks/stepup-delete-exempt.txt` and
  `scripts/checks/lib/reasoned-allowlist.mjs` got header comments naming the new gate. An exempt entry now
  also classifies every mutating method of its file, which someone adding one has to know. No entry or code changed.
- **Classification after the plan.** Code review moved three more methods to Deferred (12 to 15 rows, 116 to 113 list
  entries); C4 is updated.
- **Mechanical hooks, kept as is.** `check-hardcoded-reuse` matches `"withRequestLog"` with a constant private to a
  test file, which a gate cannot import. `check-markdown-autolinks` flags issue numbers that are meant to link.

## Self-check of the recurring rules (Step 2-5)

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| F11 | Minor (R29) | `POST /api/vault/unlock` reason named the passphrase; the hash comes from the vault secret key | Reworded |
| F12, S9 | Minor (R29) | The `emergency-access/[id]/revoke` row misstated the non-permanent case | Reworded |
| S10 | Minor (R3) | The list header lacked conditions of the C4 rule | Rule restated in full |
| S11 | Minor (R29) | Two shared headers did not name the new gate | Added |
| RC-T1 | Minor (RT7) | Withholding `UNCLASSIFIED_MUTATION` was untested | Test added |
| RC-T2 | Minor (RT7) | Multi-method rows, the route-file filter and sorting were untested | Tests added |

Each new test was shown to fail with the behaviour it names removed, on a scratch copy.
