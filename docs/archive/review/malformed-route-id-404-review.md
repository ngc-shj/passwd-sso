# Plan Review: malformed-route-id-404
Date: 2026-12-22
Review round: 1

## Changes from Previous Round
Initial review. Local LLM pre-screening and merge were unavailable (no reachable server for `llm:think`/`llm:nothink`); deduplication done manually.

## Functionality Findings
- F1 [Major, design, R3/R32] The 15 inline uuid checks answer differently from the wrapper (`vault/delegation/[id]` 400 `INVALID_SESSION`; member approve/reject `MEMBER_NOT_FOUND`); plan claimed no observable change and left dead branches. — Resolved: C1 now retires the inline checks, lists the three behavior changes, removes their unit cases.
- F2 [Minor, prose, R29] Unit tests mock `withRequestLog` globally (`src/__tests__/setup.ts`); fixture fallout is in integration suites, not the 92 files. — Resolved: F6, C1 walkthrough. Merged with T-1.
- F3 [Minor, design] Wrapper 404 lacks route-local `no-store`. — Resolved: F7 (proxy sets `private, no-store` on every `/api` path with a dynamic route). Merged with S2.
- F4 [Minor, prose] Pin `await params` placement inside the `try` after `request.start`; tolerate missing params. — Resolved in C1 Behavior.
- F5 [Minor, prose] C4 must allow `runtime` and nextauth `_`-prefixed re-exports; `s/[token]/download` outside corpus. — Resolved in C4 and corpus statement.

## Security Findings
- S1 [Minor, prose, R29] "404 before auth" overstated for proxy-gated routes. — Resolved: ordering cost now stated per route class.
- S2 [Minor, design] Pre-handler 404 headers/body not pinned (no echo, SCIM shape, no-store). — Resolved: C1 Body, C2 SCIM shape, F7.
- S3 [Minor, design, R42] C3 member set from literal `searchParams.get` only. — Resolved: Functionality re-ran the alias/`nextUrl` forms (A\B = ∅); Phase 2 greps non-literal forms and records the result in C3.

## Testing Findings
- T-1 [Critical, design, RT5/R29/R42] Global wrapper mock (`setup.ts:22`) means no unit route test observes C1; fixture-fallout premise wrong. — Resolved: F6; C1 proven by T1/T2/C4 only; fixture fallout re-scoped to the three real-wrapper unit files, integration suites, and C5 page tests.
- T-2 [Major, design, RT5/RT8] T2 under-specified. — Resolved: wrapper unmocked, `@/auth` not called, no seed for malformed case, allow pair, red on base, `[teamId]` + `[id]`.
- T-3 [Major, design, RT7/R42] C4 cannot reuse the model's inward resolution; export forms and red proof unspecified. — Resolved: outermost-callee + import-specifier check, export classification, pinned file count, five mutations + two allow cases.
- T-4 [Major, design, RT8/RT10] T4 not pinned to files (Q4 `route.test.ts` absent). — Resolved: test-file column, mock-not-called assertions, nonexistent-first ordering.
- T-5 [Major, design, RT5/R42] T3 has no existing coverage; integration seed absent. — Resolved: new unit test + committed real-DB case seeding a mapping; per-name exemption case moved to T1.
- T-6 [Minor, RT10] T1 gaps. — Resolved in T1.
- T-7 [Minor, RT5] C5 page tests: `mockNotFound` must throw; `"team-1"` fixtures. — Resolved in T6.
- T-8 [Minor, prose] Forbidden pattern has no enforcer. — Resolved: labelled "checked by grep in Phase 2/3".

## Adjacent Findings
None.

## Quality Warnings
None (manual merge).

## Recurring Issue Check
### Functionality expert
R1 OK (reuses UUID_RE/notFound) | R2 OK | R3 F1 | R4-R9 N/A | R10 OK (checked) | R11-R18 N/A | R19 Minor (F2: mock signature) | R20-R28 N/A | R29 F2 (other counts re-ran clean: 237/112/15, F3 segment counts, F2, 58 model ids) | R30-R31 N/A | R32 F1 | R33-R41 N/A | R42 OK (C3 and C5 A\B = ∅) | R43-R58 N/A

### Security expert
R3 not triggered | R10 addressed | R29 S1 | R42 C1 pinned by C4, C3 partial (S3) | R47/R48 UUID_RE narrowing of canonical form, no finding | R49 honest | RS1 no authz change | RS2 no finding | RS3 confirm no echo (S2) | RS7 no new sink | R1, R2, R4-R9, R11-R28, R30-R41, R43-R46, R50-R58, RS4-RS6 N/A

### Testing expert
R1-R9 N/A | R10 covered | R11-R28 N/A | R29 T-1 | R30-R41 N/A | R42 T-3, T-4 | R43-R58 N/A | RT1-RT4 N/A | RT5 T-1, T-2, T-5, T-7 | RT6 N/A | RT7 T-3 | RT8 T-2, T-4 | RT9 N/A | RT10 T-4, T-5, T-6 | RT11 N/A

---

# Round 2
Date: 2026-12-22

## Changes from Previous Round
Plan rewritten per Round 1 resolutions (F6 global mock, F7 proxy cache, inline-check retirement, C4 export classification, T1-T6 specs).

## Functionality Findings
- A [Major, design, R42/R29] Inline-check inventory missed 2 files using an aliased `uuidSchema.safeParse` (`sa-grants`, `sa-grants/[grantId]`): 17, not 15; text forbidden-pattern grep would miss them. — Resolved: F4 = 17 with binding-oriented derivation; forbidden pattern replaced by C4 clause 5 (AST, same-file symbol resolution, declared best-effort tripwire) with red-proof mutation (6) and allow case.
- B [Minor, prose, R29] "12 files unchanged" ignored ordering (v1 IP restriction + denial audit, limiters, step-up no longer run for malformed ids). — Resolved: C1 lists the effects as accepted.
- C [Minor, prose, R29] F7 false for dotted paths (proxy matcher excludes `.`). — Resolved: F7 reworded, accepted (static body).
- D [Minor, prose] `INVALID_SESSION` orphaned. — Resolved: removed from codes, i18n, docs.
- E [Minor, question] NUL in SCIM text params. — Probed: `22021` → 500. Resolved: C2 answers SCIM 404 for NUL ids before any service call; T3 cases. Body-field NUL recorded as SC3.

## Security Findings
- M1 [Minor, prose, R29/R42] C4 pins SCIM option by segment membership, not exact `["id"]`. — Resolved.
- All 15 (now 17) removals verified: wrapper strictly precedes, no audit write between; `INVALID_SESSION` / `MEMBER_NOT_FOUND` not a client decision key.

## Testing Findings
- N1 [Major, design, RT10/RT8] Retired-case removal ambiguous; allow-pair cells and no-store assertion not re-homed. — Resolved: delete only malformed cells; keep allow pairs; no-store pinned by `proxy.test.ts`.
- N2 [Minor, RT7/R42] Exact count 112 is churn. — Resolved: floor ≥100 + named members.
- N3 [Minor, prose] T6 misdescribed fixtures (`team-9`/`team-7`, mockNotFound already throws). — Resolved.
- N4 [Minor, prose] T2 routes unnamed; unseeded red is 401 not 500. — Resolved: named routes, unseeded + seeded variants.
- N5 [Minor, design] T3 seeding/cleanup unconfirmed. — Resolved: confirm cleanup first; extra cases.
- N6 [Minor, RT10] Accepted behavior changes unpinned after deletions. — Resolved: stated T1 + C4 are the pin.

## Adjacent Findings
None.

## Recurring Issue Check
### Functionality expert
R1 OK | R2 OK | R3 B | R4-R9 N/A | R10 OK | R11-R18 N/A | R19 OK | R20-R28 N/A | R29 A,B,C | R30-R31 N/A | R32 OK | R33-R41 N/A | R42 A (C3/C4/C5 re-derived clean) | R43-R58 N/A
### Security expert
R1-R9 N/A | R10 OK | R11-R28 N/A | R29 OK | R30-R41 N/A | R42 OK (M1 pin precision) | R43-R46 N/A | R47/R48 OK | R49 OK | R50-R58 N/A | RS1 OK | RS2 OK | RS3 OK | RS4-RS6 N/A | RS7 OK
### Testing expert
R1-R9 N/A | R10 OK | R11-R28 N/A | R29 N3, N4 | R30-R41 N/A | R42 N2, N5 | R43-R58 N/A | RT1-RT4 N/A | RT5 N3-N5 | RT6 N/A | RT7 N2 | RT8 N1, N4 | RT9 N/A | RT10 N1, N5, N6 | RT11 N/A

---

# Round 3
Date: 2026-12-22

## Changes from Previous Round
F4 = 17 (aliased `uuidSchema`), C4 clause 5 (AST) replacing text forbidden-pattern grep, ordering effects listed, `INVALID_SESSION` removal, SCIM NUL handling, SC3.

## Functionality Findings
- A [Minor, prose, R29] NUL check placement vs Groups DELETE (405) and `authorizeScim`. — Resolved: after `authorizeScim` + `await params`, handlers that read `id` only; Groups DELETE unchanged.
- B [Minor, prose, R42] C4 clause 5 params forms (`ctx.params`, renamed bindings). — Resolved: initializer = `await` of an expression ending in `params`; mutation (7).

## Security Findings
No findings. Notes applied: NUL check after SCIM auth; `uuidSchema` alias kept where a body schema uses it. v1 IP-restriction denial row not emitted for malformed ids: accepted (no alerting keyed on it; a valid id still produces it).

## Testing Findings
- T-1 [Major, design, RT8/RT5] SCIM NUL unit case asserted a service mock the tests do not define. — Resolved: assert the Prisma mocks; table-driven over methods; 401 and non-NUL pairs.
- T-2 [Minor, prose, R29] T2 premise `auth()` vs `checkAuth` → `authOrToken` → `auth()`; rate-limit mock needed. — Resolved.
- T-3 [Minor, design, RT1] Mutation (6) shorthand binding; trivial allow case. — Resolved: real renamed multi-call shape; same-name non-params allow case; body-schema allow case.
- T-4 [Minor, prose, R42] sa-grants retired cells not enumerated; `uuidSchema` + `z` dead in `[grantId]/route.ts`. — Resolved.
- T-5 [Major, design, RT10/R3] `INVALID_SESSION` removal omitted `api-error-codes.test.ts` count pin (215 → 214) and the delegation cell. — Resolved.

## Recurring Issue Check
### Functionality expert
R1-R3 OK | R4-R9 N/A | R10 OK | R11-R18 N/A | R19 OK | R20-R28 N/A | R29 A | R30-R31 N/A | R32 OK | R33-R41 N/A | R42 B (F4 = 17 re-derived) | R43-R58 N/A
### Security expert
R1-R9 N/A | R10 OK | R11-R28 N/A | R29 OK | R30-R41 N/A | R42 OK | R43-R46 N/A | R47-R49 OK | R50-R58 N/A | RS1-RS3 OK | RS4-RS6 N/A | RS7 OK
### Testing expert
R3 T-5 | R10 OK | R29 T-1, T-2 | R42 T-4 | RT1 T-3 | RT5 T-1-T-3 | RT7 OK | RT8 T-1 | RT10 T-1, T-4, T-5 | others N/A

---

# Round 4 (Testing only — verification of the Round 3 test-spec fixes; Functionality and Security had no Major in Round 3)
Date: 2026-12-22

## Testing Findings
- R4-T-1 [Minor, prose, RT8] T3 NUL not-called set omitted `withBypassRls` for Users. — Resolved.
- T-1..T-5 verified landed and consistent with the code; no contradiction elsewhere.

## Recurring Issue Check
### Testing expert
R3 OK | R10 OK | R29 OK | R42 OK | RT1 OK | RT5 OK | RT8 Minor (R4-T-1) | RT10 OK | others N/A

## Saturation call
Exit after Round 4. Rounds completed ≥ 2; no Critical or Major open in any category; Round 3 Functionality/Security and Round 4 Testing raised no design finding; the only remaining finding (R4-T-1, prose) is resolved. All contracts C1–C5 locked. No Carried-Forward Plan Findings.
