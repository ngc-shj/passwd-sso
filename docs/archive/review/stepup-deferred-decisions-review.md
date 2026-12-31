# Plan Review: stepup-deferred-decisions

Date: 2027-01-01. Rounds: 2. Reviewers: functionality (F), security (S), testing (T).
Local LLM pre-screen: 3 notes on wording, all clarified before round 1.

## Round 1

| ID | Severity | Finding | Disposition |
|---|---|---|---|
| F1, T1 | Major | C2 named `isStepUpRequired`, which the client gate does not accept as a branch; "the body is read once" was false | Fixed: `handleStepUpError` / `throwIfStepUp` |
| F2, S1 | Major | The delegation route was left ungated as "metadata only", but a delegation session authorizes decryption | Fixed: gated |
| S2 | Major | The team invitation POST meets the plan's own rule; its Deferred reason is out of date | Fixed: gated, objective extended |
| T2 | Major | Two component tests mock `api-error-codes` without `API_ERROR` | Fixed in the testing strategy |
| T3 | Major | The vault-setup E2E test passes when setup is refused | Fixed: waits for the form to go away |
| T4 | Major | No test could fail if the replay used a stale handler | Fixed: ceremony-pending cases |
| T5 | Major | Gate positions not pinned; other 403s could satisfy the reject tests | Fixed: per-route table |
| F3 | Minor | A doc table of ungated routes fails the route-table gate | Fixed: bullets |
| F4 | Minor | The rule contradicted revocations that stay gated | Fixed: scope paragraph |
| F5, T6 | Minor | No dry-run or force control exists in the UI | Fixed: scenario and reason |
| F6 | Minor | A ref alone does not see a vault lock | Fixed, see F7 |
| S3, S4 | Minor | Two recorded reasons understated the residual | Fixed: stated |

## Round 2

| ID | Severity | Finding | Disposition |
|---|---|---|---|
| F7, S5, T7 | Major | A delegation could be replayed after the lock that revokes delegations; only `grant-card` was protected | Fixed in `useInlineReauth`, so every caller is covered |
| S6 | Minor | The forward rule missed permanent revoke and JIT denial | Fixed |
| T8 | Minor | Dialog stubs missing from the mock list | Fixed |

The F7 fix was applied after round 2 and was not re-reviewed at plan level. Its two
properties (nothing after unmount, latest handler otherwise) are pinned by tests and
reviewed as code in phase 3.

## Recurring Issue Check

All three experts reported R1-R58 (plus RS1-RS7 and RT1-RT11 for security and testing).
Rules that fired: R3 (S2, F7), R7 (T3), R17 (F1), R18 (F3), R19 (T2, T8), R29 (F2, F4, F5,
S1, S3, S4, S6, T4), R34 (S2), R38 (S3), R42 (S2), R49 (S1), RT7 (T3, T4, T7), RT8 (T5),
RT10 (T4, T5). The rest were clean or not applicable.
