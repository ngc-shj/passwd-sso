# Plan Review: team-admin-service-accounts
Date: 2026-12-19
Review round: 1

## Changes from Previous Round
Initial review.

## Functionality Findings
- **F1 [Major, design]** The I1 "every call takes `saWhere`" rule contradicts C5's tenant-wide cap count, and one helper cannot produce both the SA and the token `where` shapes (the token one is a relation filter, and SA writes need `WhereUniqueInput`).
- **F2 [Major, design]** The I1 member set leaves out the raw-SQL `lockAccount` (`FROM service_accounts … FOR UPDATE`) on the public-key path.
- **F3 [Major, design]** `lockTeamFootholdWriter` is weaker than the `lockFootholdWriter` it claims to mirror:
  - it takes no credential lock and does not re-read the session row;
  - `activeTeamRole` is a plain read, not `FOR SHARE`;
  - it has no `actorDepartedSinceAdmission` leftover check;
  - the lock order against the team-member writers is not stated.
- **F4 [Major, design]** The caps can be bypassed through reactivation (PUT `isActive: true`), on both paths.
- **F5 [Major, design]** The token lists' `creatorAuthorized` and the validator decide creator authority by different rules (R48).
- **F6 [Major, design]** Moving the tenant routes into a shared service drifts their per-operation behaviour unless it is enumerated: 404-before-step-up, pre-reads, audit timing (`logAuditAsync` vs `logAuditInTx`), when the foothold lock is taken, response envelopes, and the new tenant create step-up.
- **F7 [Major, design]** `ServiceAccountCard` cannot serve team mode as specified:
  - it always calls `useTenantTeamOptions` (tenant-only);
  - the public-key panel has hardcoded tenant paths;
  - the step-up client markers are one per call site;
  - tenant create needs client step-up handling;
  - the `[saId]` GET must return `resumableGrantCount`.
- **F8 [Minor, prose]** C2 misdescribes the existing team GET's response (every bound SA, with key fields) and leaves out its limiter.
- **F9 [Minor, design]** `?view=manage` is under-specified: envelope, limiter, unknown values, manifests keyed by path.
- **F10 [Minor, design]** A TEAM token revives when its creator is re-admitted to the team (see S3).
- **F11 [Minor, design]** A NULL creator also covers a deleted creator, because the FK is `SetNull` (see S10, T15).
- **F12 [Minor, design]** The team create limiter key and the team advisory key are unspecified (see S8).
- **F13 [Minor, design]** Putting SA lifecycle actions in `MACHINE_ACCESS` couples them with per-run grant access events. Use a team `SERVICE_ACCOUNT` group instead.
- **F14 [Minor, design]** Dead tokens still use up token slots; with the policy off, a team admin cannot revoke what they issued; the new error code is unlisted.

## Security Findings
- **S1 [Major, design, R43]** Team-surface reactivation revives tenant-issued tokens (`access-request:create`, JIT) and undoes containment. A team-surface DELETE cascades away tenant-owned `AccessRequest` evidence.
- **S2 [Major, design]** Same as F3: C3 must compose `lockFootholdWriter`, plus `activeTeamAdmission` with the departure check, plus a policy read `FOR SHARE`.
- **S3 [Major, design, R38]** The TEAM validity rule revives a token on re-admission and passes a missing tenant row. It must also require `holdsTenantAuthority`, `!departedSince(createdAt)` and admission ≤ token `createdAt`.
- **S4 [Major, design, R48]** Same as F5: one issuer-aware verdict function must serve the validator and both token lists.
- **S5 [Major, design, R42]** I1 misses the token-id predicate (an IDOR across teams) and route-layer calls. Add `saTokenWhere` and widen the guard's scan set.
- **S6 [Major, design]** Where `scope.tenantId` comes from is undefined. For cross-tenant team admins, the home tenant's row and policy would be used. Derive the tenant from the team row.
- **S7 [Major, design, R43]** A team admin without the team key can swap an SA's key, issue it a token, and wait for a key-holding admin to refresh the grants.
- **S8 [Major, design, RS2]** Team route limiter keys are unspecified. A shared tenant create key lets one team admin exhaust the tenant's budget.
- **S9 [Minor, design]** With the policy off, team-side containment is gone, and there is no `issued_via` view for tenant admins.
- **S10 [Minor, design, R55]** NULL `createdById` means both "legacy" and "creator deleted".
- **S11 [Minor, prose, R29]** FR4's rationale is inaccurate (JIT approval re-validates against the SA-issuable scopes), and C4's caller list leaves out `access-requests/route.ts`.
- **S12 [Minor, design]** The manage view exposes creator name and email.
- **S13 [Minor, design, RS3]** Team schemas should be `.strict()`, the token scope should be an enum, and `view` should be validated as an enum. Policy-off ordering does not leak (verified).

## Testing Findings
- **T1 [Major, design]** `foothold-member-set.test.ts` keys every writer per call site and accepts one `GATE` name. The move and the new lock break it, and the cheapest fix (exemptions) would silently declassify the writers.
- **T2 [Major, design]** The I1 cross-team 404 is tested only against a mocked tx. Real-DB tests across two teams are needed, red-proved on the `teamId` leg, since FORCE RLS masks the tenant leg.
- **T3 [Major, design]** The C2 guard needs a committed self-test, defined spellings (refuse spreads and aliases), the route tree in its scan set, and wiring into pre-pr and CI.
- **T4 [Major, design]** The C4 tenant-departure cell is masked by `endCreatorFootholdsInTx` revocation. Seed the departure row directly and assert `revoked_at` stays NULL.
- **T5 [Major, design]** The team cap's advisory lock is not pinned. The count-then-create gate is per file.
- **T6 [Major, design]** The C3 race tests need a deterministic interleaving: an uncommitted change on a second connection, plus a `pg_locks` wait assertion.
- **T7 [Major, design]** C4 is missing axis cells:
  - tenant authority standing in for team authority, and the reverse;
  - departure before versus after the token;
  - policy off keeps TEAM tokens working;
  - unbinding through the real `SetNull` path;
  - no `lastUsedAt` and no audit row on deny;
  - one cell through `authOrToken` and one through `v1-auth`.
- **T8 [Major, design]** The existing mocked validator fixtures lack `createdById` and `issuedVia`, so they silently run only the legacy branch. Type them against the select, and update every parallel tree.
- **T9 [Major, design]** C7 audit is untested: team scope inside the transaction, rollback, and tenant scope unchanged.
- **T10 [Major, prose]** "Tenant tests pass unchanged" contradicts the new create step-up. Name the real-DB regression guards for the move.
- **T11 [Major, design]** The card's `scope` prop and the team page have no unit tests.
- **T12 [Major, design]** The E2E persona is a tenant ADMIN, which does not prove delegation. The policy must be restored in `afterAll`. Use a unique-match nav selector.
- **T13 [Minor, design]** FR4 and FR5 route deny and allow cells.
- **T14 [Minor, prose]** `api-path.test` and the fail-closed test gate are unlisted.
- **T15 [Minor, design, Adjacent]** SetNull creator versus legacy NULL (same as F11 and S10).

## Adjacent Findings
- F3 and S2 converge (lock weakness): severity floor Major, flagged by two experts.
- F5 and S4 converge (parallel adjudicators).
- F10 and S3 converge (re-admission revival): Major per Security.
- F11, S10 and T15 converge (NULL creator).
- F12 and S8 converge (limiter keys).

## Quality Warnings
None.

## Recurring Issue Check
Each expert's full R1-R58 / RS1-RS6 / RT1-RT11 lists are in their round-1 reports. The rules that fired:
- **Functionality:** R11 (F13), R17, R42 (F1, F2), R22, R49, R58 (F3), R29 (F8, F3), R34 (F4), R40 (F8, F9), R48 (F5), R55 (F11).
- **Security:** R1, R17 (S2), R3 (S5, S6), R6, R31 (S1), R29 (S11), R34 (SC3 deferral without an Anti-Deferral entry), R38 (S3), R42 (S5, S11), R43 (S1, S7), R48 (S4), R49 (S2, S3), R55 (S10), RS2 (S8), RS3 (S13).
- **Testing:** R3, R36 (T1), R5 (T9), R7 (T11, T12), R14, R16 (T12), R19 (T8, T10, T11), R22 (T7), R33 (T3), R46, R47 (T3), R49 (T2), R50 (T4, T6), R52 (T1), R55 (T15), RT1 (T2, T8), RT4 (T5, T6), RT5 (T2, T7), RT7 (T3, T4, T5), RT8 (T7), RT10 (T7, T13), RT11 (T12).

## Owner decisions requested (before the plan is revised)
1. Team-surface reactivation and deletion of SAs a tenant admin created (S1).
2. Whether a team-surface key PUT requires the actor to hold the team key (S7).
3. Whether cross-tenant team admins are admitted (S6).
4. Which containment actions stay allowed on the team surface while the policy is off (S9, F14b).
5. How a NULL creator is treated (F11, S10, T15).

## Owner answers (2026-12-19)
- D1: team-surface reactivate/delete only for SAs with no tenant-issued token and no access request; deactivate always.
- D2: team-surface key PUT/DELETE requires the current team key.
- D3: cross-tenant team admins are not admitted; the team's tenant policy only.
- D4: containment (deactivate, token revoke) stays on the team surface while the policy is off; a NULL creator is refused except for tokens that predate creator recording.

## Resolution (plan revision for round 2)
| Finding | Where in the plan |
|---|---|
| F1, S5, T3 (predicate helpers, guard reach, self-test) | C2 |
| F2 (raw SQL `lockAccount`) | C2 `lockServiceAccount`, guard |
| F3, S2, T1, T6 (lock strength, gate, races) | C3, Testing |
| F4 (reactivation cap bypass) | C5, C8 |
| F5, S4 (one adjudicator) | C4 |
| F6, T10 (per-operation behaviour) | C8 |
| F7, T11 (card team mode, step-up markers) | Technical approach, C6 |
| F8, F9, S12 (GET shape, `manage` path, creator identity) | C2, C6 |
| F10, S3 (re-admission, missing tenant row) | C4 |
| F11, S10, T15 (NULL creator) | C4 `creator_unrecorded`, D4 |
| F12, S8 (limits, advisory keys) | C5 |
| F13 (audit group) | C7 |
| F14 (slots, policy-off revoke, error codes) | C4, FR6, C6 |
| S1 (reactivate and delete reach) | D1, FR2, C6, C8 |
| S6 (scope tenant) | D3, C2 |
| S7 (key swap) | D2, C3 |
| S9 (policy-off containment, `issuedVia` view) | D4, FR6, FR9 |
| S11 (FR4 rationale, caller list) | FR4, C4 |
| S13 (strict schemas) | C2 I2, C5 |
| T2, T4, T5, T7, T8, T9, T12, T13, T14 | Testing strategy |
| SC3 Anti-Deferral entry | Scope contract |

---

# Round 2
Date: 2026-12-20

## Findings (summary; the full expert reports are in the session)
- **Functionality:**
  - **N1 [Critical]** C3's credential lock was taken before the `team_members` read, which deadlocks with the member DELETE route.
  - **Major:**
    - N2: edit, deactivate and reactivate were classified by request fields, but the card always sends `isActive`.
    - N3: the `creator_unrecorded` backfill also marked deleted-creator tokens as legacy.
    - N4: the guard refused needed counts and the existing team sites; the token lookup had no `WhereUnique` form.
    - N5: three C8 cells contradicted the tenant code.
    - N6: demote then re-promote revived tokens.
  - **Minor:** N7–N10.
- **Security:**
  - **Major:**
    - N1: the team-key check was mis-cited; it needs `keyDistributed` under the rotation lock.
    - N4: team reactivation undid a tenant or containment deactivation.
    - N5: same as functionality N6.
  - **Minor:**
    - N2: the policy lock is on a different row than C3 said.
    - N3: the D1 delete raced a token mint.
    - N6: the backfill over-marked deleted-creator tokens, and the flag could be written later.
    - N7: the slot exclusion could exceed the cap.
    - N8: the policy-off containment reach was undocumented.
- **Testing:**
  - **Major:**
    - N1: the foothold gate cannot accept a route-lock / service-write split.
    - N2: the guard's scan hits existing sites.
    - N3: the backfill was untested.
    - N5: D2 and D3 had no real-DB cells.
    - N6: D1 footprint and D4 mixed-body cells were missing.
    - N7: token slots and the JIT writer were untested.
    - N11: C8 cells were not enumerated.
  - **Minor:** N4, N8, N9, N10, N12.

## Owner answers (2026-12-20)
- D5: record who deactivated an SA; the team surface reactivates only team-deactivated SAs.
- D6: revoke tokens durably when the creator loses the issuing authority; re-promotion does not revive them.

## Resolution (plan revision for round 3)
| Finding | Where in the plan |
|---|---|
| F-N1, S-N1, S-N2, T-N10 (lock order, rotation lock, row naming, no-deadlock tests) | C3 (row locks before credentials; `lockFootholdWriter` split; rotation lock; `key_distributed`), Testing |
| F-N2 (transition classification) | C5, C8, Testing |
| F-N3, S-N6, T-N3, T-N4 (backfill boundary, flag guard, backfill test, seeders) | C4, Testing |
| F-N4, T-N2 (helpers, existing members migrated, relation filters) | C2 |
| F-N5, T-N11 (C8 correctness, matrix tests) | C8, Testing |
| F-N6, S-N5 (revival on re-promotion) | D6, C9, Scenario 2 |
| S-N3, F-N10 (footprint under the row lock, definition, `[saId]` GET shape, copy) | C5, C6, C8 |
| S-N4 (deactivation source) | D5, C5 |
| S-N7, F-N8, T-N7 (slots) | C4 (no exclusion; C9 revokes), C2 `activeTokenCount` at 3 sites |
| S-N8 (policy-off reach) | FR6, Owner-visible changes |
| F-N9 (caller list) | C4 |
| T-N1 (gate mechanism) | Technical approach (the service calls the lock), C3 |
| T-N5, T-N6, T-N8, T-N9, T-N12 | Testing |
| T-N6 D4 mixed body | C5 classification, Testing |
| S8 token POST fail mode | C5 |

---

# Round 3
Date: 2026-12-20

## Findings (summary)
- **Functionality:** N1–N10 resolved.
  - **Major:**
    - N3-A: the C9 triggers revoked departure tokens first, so the per-token departure audit and the `CREATOR_DEPARTED` reason were lost.
    - N3-B: the transition is known only after the lock whose parameters depend on it, and the C8 tenant edit cell was weaker than today.
    - N3-C: `deactivated_via` could be laundered by an inactive→inactive edit.
  - **Minor:**
    - N3-D: the C9 writer set and firing conditions; cascade order.
    - N3-E: no containment value in `revoked_reason`, and its setters were unlisted.
    - N3-F: the role pin read migration text.
    - N3-G: the rollout window.
- **Security:** S-N1–N8 resolved. S11 was self-corrected: the C4 caller list (two callers) was right.
  - **Major:**
    - P1: the C9 team trigger's join is outside its bypass list, so the caller's RLS context can make it revoke nothing.
    - P2: `deactivated_via` was overwritable.
  - **Minor:**
    - P3: team deletion and SetNull order.
    - P4: tenant-row loss.
    - P5: `revoked_reason` needs a containment value and a pairing rule.
    - P6: containment skips already-inactive SAs.
    - P7: a missing boundary row; `issued_via` immutability; the backfill test's role.
    - P8: no-fire writers in the C9 list.
- **Testing:** N2 and N4–N12 resolved; N1 and N3 mostly resolved.
  - **Major:**
    - P1: `lockFootholdCredentials` in the gate set admits a half-lock.
    - P2: the backfill test collides with the guard trigger, and the in-migration order was unstated.
    - P3: the guard had no allow cells.
    - P4: the role pin from migration text goes stale.
  - **Minor:**
    - P5: C9 cells for writers that never fire.
    - P6: gate module and conditional-lock mechanics.
    - P7: setter cells for `deactivated_via` and `revoked_reason`.
    - P8: the rotation cell should go through the real route.
    - P9: the rollout window.

## Resolution (plan revision for round 4)
| Finding | Where in the plan |
|---|---|
| F-N3-A | C9: departure stays with `endCreatorFootholdsInTx` (sets `CREATOR_DEPARTED`); triggers skip departure transitions; departure audit cell |
| F-N3-B | C3 "Lock set, by pre-read" + 409 `SA_STATE_CHANGED`; C8 edit cell restored to today's lock |
| F-N3-C, S-P2 | C5: written on transition only, CHECK and trigger; laundering cells |
| F-N3-D, S-P8, T-P5 | C9 writer derivation (upsert, raw SQL, directory-sync, invitations), old-row-active condition, no-fire controls |
| S-P1 | C9 two-table bypass list and explicit `tenant_id` predicates; RLS-context cells |
| S-P3, F-N3-D cascade | C9 unbind trigger (`SA_UNBOUND`); team-delete cell |
| S-P4 | C9: departure covered by the helper; `auth.ts` user delete relies on C4 |
| F-N3-E, S-P5, T-P7 | C4 `revoked_reason` values, setters, reason trigger; setter cells |
| S-P6 | C5: containment stamps already-inactive SAs and revokes their tokens |
| F-N3-F, T-P4 | C9 SQL role functions; deployed-function pin and behavioural matrix |
| F-N3-G, T-P9, S-P7 | C4 RAISE on a missing boundary; rollout gap in Owner-visible changes; `issued_via` immutable |
| T-P1, T-P6 | C3 GATE set = full locks only; Technical approach: writes in per-scope functions; module named |
| T-P2, T-P3 | Testing: backfill mechanics and order; guard allow cells |
| T-P8 | Testing: D2 rotation through the real route |

---

# Round 4
Date: 2026-12-20

## Findings (summary)
- **Functionality:** N3-B, N3-D, N3-F and N3-G resolved; N3-A, N3-C and N3-E resolved in content.
  - **Major:**
    - R4-1: the SCIM user DELETE still has two revokers.
    - R4-2: the containment stamp contradicts the D5 trigger.
    - R4-3: the reason trigger and the CHECK break the mixed-version rollout.
  - **Minor:**
    - R4-4: the derivation command misses the tenant PUT.
    - R4-5: team delete can record either reason.
- **Security:** P1–P8 resolved in substance.
  - **Major:**
    - Q1: same as R4-1. Skip by a same-transaction departure fact.
    - Q2: same as R4-2. Make the trigger monotone.
  - **Minor:**
    - Q3: the `deactivated_by_tenant` flag is not schema-bound.
    - Q4: same as R4-5.
- **Testing:** P1 and P3–P9 resolved; P2 mostly resolved.
  - **Major:**
    - Q1: the backfill test must use one connection (`SET LOCAL ROLE`).
    - Q2: same contradiction as R4-2.
  - **Minor:**
    - Q3: the 409 interleaving and its red-proof.
    - Q4: split deactivation cells; add `check-migration-rls-dml`.
    - Q5: existing tests affected by the triggers; a revoke-versus-demotion deadlock pair.
    - Q6: a stale unit entry.

## Resolution (plan revision for round 5)
| Finding | Where in the plan |
|---|---|
| F-R4-1, S-Q1, S-Q3 | C9: skip by a same-transaction `tenant_member_departures` fact; bypass list widened; SCIM DELETE cell |
| F-R4-2, S-Q2, T-Q2 | C5: monotone trigger (allow moves to a stricter source); containment filter, counts, audit and preview widened; cells |
| F-R4-3 | C4: reason trigger fills `MANUAL`; C5: trigger clears on reactivation instead of a CHECK. Rollout-safe in one release |
| F-R4-4 | C5 derivation command |
| F-R4-5, S-Q4 | C9: team trigger skips when the team row is gone; `SA_UNBOUND` is the only reason |
| T-Q1 | Testing: backfill on one connection |
| T-Q3 | Testing: 409 interleaving, red-proof with the policy off, allow pair |
| T-Q4 | Testing: split deactivation cells; Gates |
| T-Q5 | Testing: affected existing files; no-deadlock pair |
| T-Q6 | Removed |

---

# Round 5
Date: 2026-12-20

## Findings (summary)
- **Functionality:** R4-2 through R4-5 resolved.
  - **Major R5-1:** the departure-record skip misses `departFromTenant` / `departCreatedMembership`, which write no record. Writing records there would break `returnToTenant`.
  - **Minor:**
    - R5-2: stale "refuses" wording.
    - R5-3: `departed_at >= now()` matches concurrent transactions.
- **Testing:** Q1–Q6 resolved.
  - **Major Q7:** no cell shows the skip leaves a later demotion alone (returned member); `departCreatedMembership` and `returnToTenant` cells.
  - **Minor:**
    - Q8: allow cells for an unchanged source.
    - Q9: containment tests affected.
    - Q10: same as R5-2.
    - Q11: team-delete single-reason assertion.
- **Security:** finished, but its round-5 report was not delivered to the orchestrator. Its round-4 items Q1–Q4 are covered by the changes above, and it is re-run in round 6.

## Resolution (plan revision for round 6)
| Finding | Where in the plan |
|---|---|
| F-R5-1, F-R5-3, T-Q7 | C9: transaction-local marker `markMemberDepartureInTx` (GUC) in every departure path, pinned by an extended gate rule 9; no new departure records; `tenant_member_departures` dropped from the bypass list; returned-and-demoted and concurrent cells |
| F-R5-2, T-Q10 | Testing wording |
| T-Q8 | Testing: unchanged-source allow cells |
| T-Q9 | Testing: affected containment tests |
| T-Q11 | Testing: team delete has a single reason, with a red-proof |

## Round 5 security (delivered late; folded into the round-6 revision)
- **R5-1 [Major]:** same as functionality R5-1. Resolved by the transaction-local marker (C9).
- **R5-2 [Minor]:** the `MANUAL` fill would mask a new-code revoker that forgets its reason. Resolved by the C4 static check `check-sa-token-revoke-reason.mjs`; the Testing wording is fixed.
- **R5-3 [Minor]:** the column was unconstrained while the SA is active, and a tenant admin had no lever over a TEAM deactivation. Resolved in C5: forced to NULL while active, and the tenant PUT on an inactive SA stamps `TENANT`.
- **R5-4:** verified; no change needed.

---

# Round 6
- **Functionality:** R5-1, R5-2 and R5-3 resolved for single-user departures.
  - **Major R6-1:** the mark held one user while the helpers take batches, and the mark was never cleared.
    - Resolution: `withMemberDepartureMark(tx, userIds, fn)`, a batch list restored after the helper's writes; a gate fixture for batches; a directory-sync cell.
  - **Minor R6-2:** old pods set no mark during rollout.
    - Resolution: recorded under Owner-visible changes.
- **Security:** Q2–Q4, R5-2 and R5-3 resolved.
  - **Major S6-1:** same as R6-1.
    - Resolution: batch mark; marks the transitioned ids; restored after the helper's writes; cast to uuid; directory-sync cell and a cell calling `departFromTenant` twice.
  - **Minor S6-2:** the suppression lasted the whole transaction, and any code could set the marker.
    - Resolution: restoring the mark bounds the suppression; gate rule 9 pins the literal and the callers, with fixtures.
  - **Minor S6-3:** the helper must run inside a transaction (pooling verified safe).
    - Resolution: `TransactionClient` typing plus the same-callback rule.
- **Testing:** Q7–Q11 resolved.
  - **Major Q12:** same as R6-1 / S6-1; resolved by the batch mark.
  - **Major Q13:** the transaction-local property was untested, and the red-proof targeted the old design.
    - Resolution: a same-connection cell (red-proof `is_local = false`); a cell where A departs and B is demoted in the same transaction (red-proof: skip on any mark); a two-user departure cell (red-proof: mark only the first).
  - **Minor Q14:** resolved with cells for forced-NULL while active and for the tenant stamp.
  - **Minor Q15:** resolved by specifying the revoke-reason check (AST member set, spellings, raw SQL, self-test, meta-gate) and listing it in Gates.
  - **Minor Q16:** resolved by the callers allowlist and fixtures in gate rule 9.

---

# Round 7 (C9 departure marker only)
- **Functionality:** R6-1 and R6-2 resolved.
  - **Minor R7-1:** restoring the mark after a DB error fails with 25P02 and masks the original error.
    - Resolution: restore only on success, and rethrow unchanged otherwise; a P2002 unit cell.
- **Security:** S6-1, S6-2 and S6-3 resolved.
  - **Minor S7-1:** same as R7-1.
    - Resolution: as above, plus a lock-timeout integration cell. The conditions "an unset or empty mark is not marked" and "plain AFTER ROW, never DEFERRABLE" are now stated in C9.
- **Testing:** No findings. Q12–Q16 resolved. R35 is open: a manual test plan (`team-admin-service-accounts-manual-test.md`, E1) is to be written in Phase 2, as for `#1115`.

## Saturation call (end of plan phase)
- Seven rounds were run.
- Round 7 had no open Critical or Major finding.
- Its only finding was one Minor, raised by both functionality and security: the helper's error handling. It is applied in the plan. It concerns a mechanism added in round 6, not the C1–C9 contracts.
- From round 3 on, every Major sat inside a mechanism introduced by the previous round's revision (departure skip, backfill trigger, departure marker) and none sat in the feature design. This is the self-seeding pattern.
- The plan phase is closed. Phase 2 verifies the remaining mechanics by building them, with the named red-proofs.
