# Plan Review: service-account-entry-grants
Date: 2026-12-17
Review round: 1

## Changes from Previous Round
Initial review. Local LLM pre-screen findings (writer completeness, primitive reuse, AAD registry, CLI derivation parity, audit labels, E2 window) were applied before the expert round. The Ollama merge step was not run; findings were deduplicated manually from the three expert reports.

## Functionality Findings

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| F-01 | Major | design R29/R40 | `validateV1Auth` returns no `serviceAccountId` / token id; helper and status codes unspecified | C6: extend `validateV1Auth` SA result, refuse non-SA actor, status table, limiter key `tokenId` |
| F-02 | Major | design R1/R17/R40 | `deriveTeamWrappingKey` is private with a fixed info; canonical fingerprint ≠ `recipientKeyFingerprint` | Technical approach + C2: export `deriveEcdhAesKey(…, info)`; `saPublicKeyFingerprint` separate |
| F-03 | Major | design R40/R42 | CLI lacks ECDH, item-key HKDF, "OV" builder; strict aadVersion unspecified | C2: CLI file list, strict `aadVersion 1` / `itemKeyVersion >= 1`, zeroise ItemKey |
| F-04 | Major | design R42/R38 | History restore revives a stale grant | Merged with S6. FR5 + C1 I4: persistent invalidation by triggers; only refresh clears it |
| F-05 | Major | design R12/R3 | C9 deferred its file list | C9 enumerates registration points, coverage tests, i18n, CLAUDE.md tables |
| F-06 | Minor | prose R29 | Rotation never writes `item_key_id` | Technical approach + scenario 2 + C7 rotation dialog |
| F-07 | Minor | prose R29/R41 | SA-acceptance claim imprecise; SC3 pending | SC3 reworded; decision raised to the user |
| F-08 | Minor | design R1/R48 | Use `itemKeyIdsMatch`; return `serviceAccountId` to the CLI | C4 helper, C6 shape + CLI check |

## Security Findings

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| S1 | Major | design R49/R43 | Fingerprint recompute is circular; bulk refresh re-wraps to a swapped key | Typed fingerprint suffix from the host on grant and on `sa_key_changed` refresh; bulk refresh limited to `item_key_changed`; control class restated as tripwire |
| S2 | Major | design R3/R43 | SA `teamId` unvalidated on create; trigger lacks tenant arm; no team-scoped SA read | C3 fixes create validation; I3 `team_tenant` arm; C4 team SA route |
| S3 | Major | design R47/RS6 | `security -i` stdin injection via service and secret | C8: service regex, constant account, hex-encoded secret, negative tests |
| S4 | Major | design R9/R49 | Access audit best-effort while key material served | C6: `enqueueAuditInTx`, fail closed |
| S5 | Minor | prose R29/R49 | Keychain per-binary ACL claim wrong | C8 control class restated: no same-uid isolation |
| S6 | Minor | design R38/R43 | Stale grants revive silently | Merged with F-04 (persistent invalidation). Trash and SA deactivation kept transient by design, stated in UI copy |
| S7 | Minor | design | Grants survive rotation; revoke soft; CLI persistence | C7 rotation/member-removal count and revoke copy; NFR1 no plaintext on disk |
| S8 | Minor | design R51/RS2 | Auth helper / in-route enforcement order | Merged with F-01; C6 order auth → IP → limiter → lookup, route tests assert each |
| S9 | Minor | design RS3/RS5 | No input bounds | C3 1 KiB JWK; C5 Zod bounds and `wrapVersion` allowlist |
| S10 | Minor | prose | `O_NOFOLLOW`, parent-dir checks | C8 secret-store file rules |

## Testing Findings

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| T1 | Major | design RT9/RT2 | Shared vector fixture location/loader/CI filter | C2 shared vectors paragraph |
| T2 | Major | design R12/R18/RT7 | "SG" not tied to aad-scope manifest, crypto-domain ledger, golden vectors | C2 gates |
| T3 | Major | design R14/R16/RT5/RT8/RT10 | C1 DB gates and guard convention | C1 gates list; `SA_ENTRY_GRANT_GUARD:<arm>` tokens; deny + allow + post-state per arm, INSERT and UPDATE |
| T4 | Major | design RT4/RT5 | No race test for C5 `FOR UPDATE` | Testing strategy: two-connection race test with positive control and red-proof |
| T5 | Major | design RT5/R42/RT7 | Staleness via production writers; no guard for new writers | I4 triggers make new writers covered by the schema; C1 acceptance drives each writer's production path |
| T6 | Major | design RT8/RT10/R18 | Route gates unnamed; denial tests vacuous | C6 gates list; testing strategy absence assertions and allow pairs |
| T7 | Minor | prose R12 | Coverage tests unnamed | C9 |
| T8 | Minor | design RT5/RT1/RT11 | CLI tests: spawn count, web-built vectors, cli-shell-safety cases, cleanup | C8 forbidden patterns as gate cases; testing strategy CLI bullet |
| T9 | Minor | prose R35 | E2E happy path only | E2E covers rekey → invalidated → refresh |
| T10 | Minor | design R48/RT10 | `classifySaGrant` precedence untested | C4 precedence; unit multi-reason cases |
| T11 | Minor | adjacent | Real Keychain protocol only via fake | E1 manual check on z1mn |

## Adjacent Findings
- T11 (Testing → Functionality): real `security -i` protocol only exercised by a fake executable — handled as E1 manual verification.

## Quality Warnings
None flagged; every finding carried file/symbol evidence.

## Recurring Issue Check
Preserved per expert from their reports (summarised to the finding they map to; N/A/Checked lines as filed).

### Functionality expert
R1 F-02,F-08 · R2 ok · R3 F-05 · R4 N/A · R5 ok · R6 N/A · R7 N/A · R8 ok · R9 ok · R10 ok · R11 F-05 · R12 F-05 · R13 N/A · R14 ok · R15 ok · R16 N/A · R17 F-02,F-08 · R18 N/A · R19 N/A · R20 N/A · R21 N/A · R22 ok · R23 N/A · R24 ok · R25 ok · R26 N/A · R27 N/A · R28 N/A · R29 F-01,F-06,F-07 · R30 N/A · R31 N/A · R32 N/A · R33 N/A · R34 N/A · R35 ok · R36 N/A · R37 ok · R38 F-04 · R39 ok (CLI zeroise, folded into F-03) · R40 F-02,F-03 · R41 F-07 · R42 F-03,F-04,F-06 · R43 N/A · R44–R47 N/A · R48 ok · R49 ok · R50–R56 N/A · R57 ok (ORDER BY added)

### Security expert
R1 ok · R2 ok · R3 S2 · R4 N/A · R5 ok · R6 ok · R7 N/A · R8 N/A · R9 S4 · R10 N/A · R11 N/A · R12 pre-screened · R13 N/A · R14 ok · R15 N/A · R16 N/A · R17 ok · R18 S8 · R19 N/A · R20 N/A · R21 N/A · R22 ok · R23 N/A · R24 ok · R25 S7 · R26–R28 N/A · R29 S5,S8 · R30 N/A · R31 ok · R32 N/A · R33 N/A · R34 SC3 · R35 ok · R36 N/A · R37 N/A · R38 S6 · R39 S7 · R40 N/A · R41 SC3 · R42 pre-screened · R43 S1,S2,S6 · R44–R46 N/A · R47 S3 · R48 ok (trigger noted as second adjudicator) · R49 S1,S4,S5 · R50 E1/E2 · R51 S8,S10 · R52 S2 · R53–R57 N/A · RS1 ok · RS2 S8 · RS3 S9 · RS4 ok · RS5 S9 · RS6 S3

### Testing expert
R1 N/A · R2 RT3 · R3 T5 · R4 T6 · R5 T4 · R6 ok · R7 T6,T9 · R8 N/A · R9 ok · R10 N/A · R11 T7 · R12 T7 · R13 N/A · R14 T3 · R15 N/A · R16 T3 · R17 T10 · R18 T3,T6 · R19 route mocks need new exports · R20 N/A · R21 N/A · R22 T10 · R23 N/A · R24 ok · R25–R28 N/A · R29 N/A · R30 N/A · R31 ok · R32 T8 · R33 T1 · R34 N/A · R35 T9 · R36 N/A · R37 ok · R38 N/A · R39 out of scope · R40 T1 · R41 SC3 · R42 T5,T7 · R43 N/A · R44 ok · R45 N/A · R46 N/A · R47 ok · R48 T10 · R49 T8 · R50 T8 · R51 T8 · R52 N/A · R53 N/A · R54 fold into T3 · R55–R57 N/A · RT1 T8,T6 · RT2 ok · RT3 fold into T7 · RT4 T4,T8 · RT5 T3,T4,T5,T8 · RT6 ok · RT7 T4,T5,T6 · RT8 T3,T6 · RT9 T1,T2,T8 · RT10 T3,T5,T6,T10 · RT11 T8

---

# Round 2
Date: 2026-12-17

## Changes from Previous Round
Plan rewritten for Round 1: persistent schema-enforced invalidation (I4 triggers), typed fingerprint confirmation, SA team-binding validation, in-tx access audit, CLI crypto and secret-store detail, gate lists. SC3 decided by the user: stop issuing unbacked SA scopes in this PR (new C10).

## Findings and resolutions

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| F2-01 | Major | design R42/R43/R38 | SA-side race: SA read without lock, I4 trigger misses uncommitted grant | Lock order entry → SA (`FOR SHARE`) → grant in C5 and I3; second race test |
| F2-02 | Minor | design R29/R3 | Trigger RLS/role assumptions unstated | Merged with N3 |
| F2-03 | Minor | prose R29 | FR1 vs same-key re-register | FR1 reworded; triggers `WHEN OLD IS DISTINCT FROM NEW` |
| F2-04 | Minor | design R12 | No entry/team index | C1 indexes |
| F2-A1 | Minor | adjacent | Paused grants on rekey | C1 acceptance case |
| N1 | Major | design R49/R43 | 8-hex suffix grindable; overclaims vs malicious server | Full 64-hex paste, expected value hidden; control class restated (not against a malicious server) |
| N2 | Major | design R43/R48 | Bulk refresh re-wraps after rekey-then-key-swap | SA-key reason overwrites ITEM_KEY_CHANGED; bulk selector also requires grant fingerprint = SA fingerprint; scenario 5 |
| N3 | Major | design R54/R51 | I4 trigger privilege/bypass unspecified → silent 0-row update | INVOKER + scoped bypass + restore, allowlisted purpose; cross-context integration case |
| N4 | Minor | design RS5 | No `no-store` on C6 | C6 header + test |
| N5 | Minor | design R3/R52 | Team SA route tenant filter; legacy cross-tenant teamId; createdByName | Tenant filter; migration nulls cross-tenant teamId; field dropped |
| N6 | Minor | design R48 | I3 exemption under-specified | Exemption = only invalidated_*/updated_at changed and no non-null→null |
| N7 | Minor | design R9/R49 | Audit gaps | invalidatedGrantCount in key audit; limiter per SA; teamId on grant audit rows; reactivation shows paused count |
| N8 | Minor | prose R29/R47 | `-w` pattern vs stdin line | `-X <hex>` on stdin; pattern scoped to argv; self-test for stdin form; line length checked on z1mn |
| Q2-1 | Major | design RT5/RT7 | Refactor guarded only by round trips | Team-wrap KAT committed before refactor, red-proved |
| Q2-2 | Major | design RT1/RT4 | No seam for fake `security` | `createSecretStore({ platform, securityBin, spawn })`; positive control + zero-spawn refusals |
| Q2-3 | Major | design RT8/RT10/RT7 | Fingerprint control untested | Component tests (deny/allow/hidden expected value/bulk selector), E2E wrong-fingerprint case, red-proofs |
| Q2-4 | Minor | design RT5/RT10 | I4 acceptance gaps | Same-key, paused, rotation-only, cross-context, trigger-dropped red-proof cases |
| Q2-5 | Minor | design RT9/R33 | Fixture CI-filter pin | `sa-grant-vectors-ci-filter.test.mjs`; fixture re-derivation test |
| Q2-6 | Minor | design R19/RT10 | Unlisted test updates | C3 create tests, v1-auth shape, behavioural single-adjudicator matrix |
| Q2-7 | Minor | design RT4/R9 | Audit failure only mocked; REFUSED failure unspecified | REFUSED failure → 5xx; real-DB outbox failure test with positive control |

No Critical findings; no escalation.

## Recurring Issue Check
Per-expert lists as filed in the Round 2 reports: Functionality — R12 F2-04, R29 F2-02/F2-03, R38/R42/R43 F2-01, rest ok/N/A. Security — R3/R52 N5, R9 N7, R29 N8, R43 N1/N2, R48 N2/N6, R49 N1, R51/R54 N3, RS5 N4, rest ok/N/A. Testing — R7/R35/RT8 Q2-3, R9/RT4 Q2-7, R19 Q2-6/Q2-7, R32/RT1 Q2-2, R33/RT9 Q2-5, R42/RT5 Q2-1/Q2-4, RT7 Q2-1/3/4/6, RT10 Q2-3/4/6, rest ok/N/A.

---

# Round 3
Date: 2026-12-17

## Changes from Previous Round
Round 2 fixes applied: lock order entry → SA (FOR SHARE) → grant; SA-key invalidation reason dominates; full-fingerprint paste; trigger bypass pattern; `no-store`; tenant-filtered team SA route + migration repair; I3 exemption rule; audit counts; `-X` Keychain write; team-wrap KAT; secret-store seam; UI tests; C10 added from the user's SC3 decision.

## Findings and resolutions

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| T12 | Major | design RT5/R14 | No test for the migration data repair | C1 acceptance: repair integration test with three seeds, count, red-proof |
| T13 | Minor | design RT4/RT7 | Second race not deterministic | Testing strategy: held-lock interleaving, mirror order, red-proof |
| T14 | Minor | design RT4/R9 | Outbox-failure mechanism unnamed; REFUSED arm untested | `withFailingAudit` helper, both actions |
| T15 | Minor | design RT7/R19 | `invalidatedGrantCount` not proven against the real trigger | Count definition fixed; integration cell |
| T16 | Minor | design R48/RT10 | Single-adjudicator matrix ill-defined for C5 | Matrix over C4/C6; separate C5 table; C4 text corrected |
| F3-01 / S3-04 | Minor | design R42/R43 | JIT approval still issues dropped scopes via full-set parser | C10 member set includes approve route; intersect with issuable set; acceptance case |
| F3-02 | Minor | prose R29 | Same-key re-register and `registeredAt` | C3: no-op, existing `registeredAt` returned |
| S3-01 | Minor | design R14/R18 | Bypass gate is `rls-cross-tenant-verify.sql` `[E-RLS-BYPASS-ROUTINE]` | Technical approach + C1 gates corrected, exact table lists |
| S3-02 | Minor | prose R29/R49 | C7 stale "suffix" wording; refresh dialog shows new fingerprint | C7 reworded; only old fingerprint shown |
| S3-03 | Minor | design R25/R40 | Keychain hex write vs read-back | Stored format base64url text; `-X` hex of it; round-trip test |

No Critical. One Major (T12, design) → saturation cannot fire this round; Round 4 required.

## Recurring Issue Check
Functionality — R29 F3-02, R42 F3-01, rest ok/N/A (lock-order analysis: no cycle). Security — R3/R34/R43 S3-04, R14/R16/R18 S3-01, R25/R40 S3-03, R29/R49 S3-02, R54 ok, RS1–RS6 ok/N/A. Testing — R9 T14/T15, R14 T12, R19 T15, R48 T16, RT4 T13/T14, RT5 T12, RT7 T13/T15, RT10 T16, rest ok/N/A.

---

# Round 4
Date: 2026-12-17

## Changes from Previous Round
Round 3 fixes applied (migration-repair test, deterministic SA-key race, `withFailingAudit` cells, count definition, C5 table, approve-route intersect, bypass gate name, refresh dialog, Keychain format).

## Findings and resolutions

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| Q4-1 | Minor | design RT5/R35 | Repair test could run a pasted SQL copy | Test reads the migration file; red-proof on a scratch copy of the file |
| S4-01 | Minor | design R25/R40 | `security -i` write failure may exit 0 | stderr = failure + read-back verification before keygen prints; failing-write test; E1 case |
| S4-02 / F4-02 | Minor | prose R29/R40 · design R40 | Approval narrows scopes silently | Approve response + audit metadata carry issued and dropped scopes; UI shows issued set |
| F4-01 | Minor | prose R29 | `security -i` line length estimate low | ~650 chars with derivation |

No Critical or Major. Three Minors labelled `design` by their experts (Q4-1, S4-01, F4-02) → saturation condition 3 not met; Round 5 required.

Note: in this round the Testing and Security experts did not read `common-rules.md` row by row (tool refusal / not opened); their Recurring Issue Check lines are mapped from earlier rounds' references and are recorded as such.

---

# Round 5
Date: 2026-12-17

## Changes from Previous Round
Round 4 fixes applied (repair test reads the migration file; Keychain write verification; issued/dropped scopes on approval; line-length estimate).

## Findings and resolutions

| ID | Sev | Label | Finding | Resolution |
|----|-----|-------|---------|------------|
| F5-01 | Minor | design R25/R38 | Keychain keygen `-U` silently replaces the SA private key | keygen refuses an existing key on both backends; `--replace` for deliberate rotation; `-U` for tokens only; paired tests |
| T5-1 | Minor | design RT7/RT10 | Read-back arm has no own failing test | Silently-dropped-write case; each arm red-proved; moved into the CLI test bullet |
| T5-2 | Minor | design RT8/R40 | No approve-route acceptance cells for C10 narrowing | issuable-only / mixed / unbacked-only cells, per-clause mutations, UI component test |
| T5-3 | Minor | prose RT5/R29 | Spawn count contradiction; repair count unreadable | write + read-back spawns; repair as `UPDATE … RETURNING`, `redProofOverride` hook |

Security: No findings.

No Critical or Major. Three Minors labelled `design` (F5-01 a genuine defect in the original C8 design; T5-1/T5-2 acceptance detail on Round 4 additions). Saturation condition 3 not met as filed; exit decision taken to the user.

Note: the Security expert read `common-rules.md` partially (lines 1–240, 370–380, 480–716); statuses for R13–R31 and RS1–RS4 rest on the template wording.

## Exit decision
Saturation call: not met as filed (three `design`-labelled Minors in Round 5: F5-01, T5-1, T5-2; T5-3 prose). All four resolved in the plan. Remaining-finding severities: all Minor; no Critical/Major open in any category. Surfaced to the user, who chose to exit planning after Round 5 rather than run Round 6. The three design Minors are recorded under `## Carried-Forward Plan Findings` in the plan with Anti-Deferral entries.
