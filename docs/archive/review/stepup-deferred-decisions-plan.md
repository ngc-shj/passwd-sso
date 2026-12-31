# Plan: decide step-up for the 15 undecided mutations

Issue: `#1145`. Branch: `feature/stepup-deferred-decisions`.

## Project context

- **Type**: web app (Next.js 16, Prisma 7), with iOS, CLI and extension clients.
- **Test infrastructure**: unit (Vitest), real-DB integration, E2E (Playwright), CI.
- **Verification constraints**
  - `VC1`: no E2E virtual authenticator, so the passkey ceremony is not driven end to
    end (`blocked-deferred`; the hook's own unit tests mock the ceremony, which this
    change does not alter). The recent-session dialog, refusal and retry are
    `verifiable-local` in component tests. Replay exists only in the passkey dialog; the
    recent-session dialog sends the user to sign in and replays nothing.
- **Adversary**: a holder of a stolen session cookie who does not hold the user's
  passkey, sign-in method, or passphrase. The control under review stops that holder
  after the 15-minute window.

## Objective

No row of the Deferred table in `docs/security/step-up-reauth-routes.md` says "not
decided". Each of the 15 methods is gated, or is ungated with a recorded reason. One more
method, `POST /api/teams/[teamId]/invitations`, is decided with them: its Deferred row
says to re-evaluate if an invitation ever leads to access on its own, and it does.

## Decision rule

Gate a method when a session cookie alone lets its holder either (a) have a key that
other people's clients then encrypt to be a key the holder controls, or (b) widen
someone's access or change membership. Do not gate when the method only takes access
away (it is also what a user does in response to a compromise), or when the cookie
alone gains the holder nothing because a second gated step or a secret is needed.

### Gated (8)

| Method | Rule | Why |
|---|---|---|
| `POST /api/emergency-access` | a | The owner's unlocked browser wraps the vault key for an accepted grantee with no prompt. Creating the grant is the last point where the owner is present. |
| `POST /api/emergency-access/[id]/request` | b | Moved here in code review. When the wait ends, the vault read opens access with no further check; the same cookie then returns the owner's ciphertext, the wraps, and what a guess of the grantee's passphrase can be tested on. The owner may be unable to refuse: that is the case the feature is for. |
| `POST /api/emergency-access/[id]/approve` | b | Removes the wait period, which is the owner's time to notice and refuse. |
| `POST /api/emergency-access/[id]/accept` | a | Registers the public key that vault key is wrapped to; needs no invitation token. |
| `POST /api/vault/setup` | a | Registers the public key a team admin's browser wraps the team key to, with no prompt. |
| `POST /api/directory-sync/[id]/run` | b | Adds, reactivates and deactivates members; `force` skips the deactivation limit. `dryRun` is gated too: one rule per method. |
| `POST /api/vault/delegation` | b | A delegation session is what authorizes the agent holding the MCP token to decrypt the named entries; consent grants only the ability to be authorized. The caller also supplies the entry labels the agent reads. |
| `POST /api/teams/[teamId]/invitations` | a, b | The caller receives the token and picks the address. Once accepted, an admin's unlocked browser wraps the team key for the new member with no prompt. The direct route, `POST .../members`, is gated. |

### Ungated (8)

| Method | Why |
|---|---|
| `POST /api/emergency-access/[id]/confirm` | Background call; a refusal is never seen. It cannot produce a usable wrap without the unlocked vault key, and the grant and the grantee key it wraps to are created by gated methods or with the invitation token. A cookie alone can store an unusable wrap, which breaks that grant until the owner's next key rotation or a new grant; no data is exposed. |
| `POST /api/emergency-access/[id]/revoke` | Only takes access away; refusing a pending request is time-critical. |
| `DELETE /api/sessions` | Only takes access away; `DELETE /api/sessions/[id]` is already ungated. |
| `DELETE /api/user/mcp-tokens`, `DELETE /api/user/mcp-tokens/[id]` | Only takes access away; a new grant goes through the gated consent route. |
| `POST /api/tenant/access-requests` | Grants nothing until the approve route, gated and refused to the requester. |
| `POST /api/tenant/members/[userId]/reset-vault/[resetId]/revoke` | Cancels a pending deletion; starting and approving one are gated. |
| `PUT /api/passwords/[id]/attachments/[attachmentId]/migrate` | Rewrites one of the caller's own attachments, which the ungated delete can already destroy; gives no one access. Runs in a loop inside key rotation, where a refusal would stop it half way. |

Consequence of not gating the revocations: a cookie holder can cut the user's sessions,
integrations or grants. The cost of undoing it differs: signing in again for sessions, a
new consent for MCP, a new grant with a new acceptance for a permanent emergency-access
revoke, and a new two-person approval for a cancelled reset. Nothing is exposed, and
gating them would put a prompt in front of the user's own response to a compromise.

This rule decided these methods. Revocations already in the gated tables (API keys, SCIM
and service-account tokens, passkeys, break-glass) stay gated, and so does denying a JIT
request. A new route follows this rule when it ends the caller's own access, ends access
the caller gave to their own vault, or cancels a pending request without judging it; one that acts on
another person's credentials or a shared integration is gated like its siblings.

## Contracts

### C1. Server gate

Each of the eight handlers calls, directly in the exported handler:

    // @stepup id:<id> method:POST
    const stepUpError = await requireRecentCurrentAuthMethod(req, session.user.id);
    if (stepUpError) return stepUpError;

Ids: `emergency-access-post`, `emergency-access-request-post`,
`emergency-access-approve-post`,
`emergency-access-accept-post`, `vault-setup-post`, `directory-sync-run-post`,
`vault-delegation-post`, `team-invitations-post`.

- **Control class**: enforceable boundary. Authority: the session row's timestamps
  read by the helper; the cookie holder cannot write them without the ceremony.
- **Position**, before any write, email or sync run:
  - create, request, delegation, and directory-sync run (after the permission check): before the
    rate limiter, so a refusal does not spend the quota the retry needs (run allows 1
    per window).
  - invitations: after the permission check, as in the members route.
  - approve: after the owner check. accept: after the grantee checks.
  - setup: after the "already set up" check, so a retry after a lost 201 still reaches
    `VAULT_ALREADY_SETUP` without a prompt.
- **Replay**: a form keeps what the user submitted. The setup inputs are disabled while
  it runs, and the replay validates again.
- **Acceptance**: a stale session gets 403 `SESSION_STEP_UP_REQUIRED` and the mutation
  spy is not called; a fresh one behaves as before.

### C2. Client recovery

Every web caller opens the reauth flow and replays the same action.

`useInlineReauth` changes so that the replay calls the `onSuccess` of the latest render,
and nothing once the component has unmounted. Today it calls the one captured when the
ceremony began. A vault lock during the ceremony unmounts everything under `VaultGate`;
the captured handler would still hold the vault key, so accept would encrypt with it and
the delegation dialog would create a delegation just after the lock revoked them all.
Doing this in the hook covers every caller, existing ones included: none wants a
mutation replayed after its UI is gone.

| Caller | Reads | On step-up refusal |
|---|---|---|
| `create-grant-dialog.tsx` | `error` | keep the dialog and its input, replay the submit |
| `grant-card.tsx` request, approve, accept | `error` | replay by action kind; accept generates a new key pair |
| `directory-sync-card.tsx` run | `error`, `details` | replay with the same `configId`, `dryRun`, `force` |
| `vault-context.tsx` `setup` | `error` | throw `StepUpRequiredError`; the existing `finally` zeroes the keys. `setup` generates every key and salt inside the call, so a replay starts from the passphrase alone |
| `vault-setup-wizard.tsx` | the thrown error | keep the typed passphrase, replay the submit |
| `create-delegation-dialog.tsx` | `error` | keep the selection, replay the submit |
| `team-invite-by-email-section.tsx` | `error` | keep the address and role, replay the invite |

Components call `handleStepUpError(res, trigger, arg)` before their own error handling;
`setup` calls `throwIfStepUp(res)` after its 401 check. Both are tokens the client gate
accepts, and the shared readers cache the parse, so a later read still works. The gate
does not accept `isStepUpRequired`. The reauth dialogs are rendered outside any
`AlertDialogContent`.

No other client calls the eight (for the two added, `rg` over the same trees finds only
the web callers above): `rg -ln 'directory-sync|emergency-access|vault/setup'
ios cli/src extension/src load-test` returns nothing.

### C3. Records

- The doc: eight rows in gated tables (a new "Emergency access, vault setup and
  delegation routes (gated)" table; directory-sync in the tenant table; invitations in
  the team table); the 15 "not decided" rows and the invitation POST row leave the
  Deferred table. The decision rule and the ungated reasons go in a section "Mutations
  decided not to need step-up" as bullets: the gate rejects a table row naming a route
  outside a gated or Deferred section. The sentence saying emergency access is undecided
  is replaced.
- `stepup-ungated-routes.txt`: eight entries whose reasons cite that section.
- `stepup-route-paths.json`: eight ids.
- **Forbidden patterns**: `pattern: not decided` in the doc — reason: the issue's exit
  condition. `pattern: SKIP_PRE_PR_GATE` — reason: gates run.

## Testing strategy

- One reject test per gated route: the error code is `SESSION_STEP_UP_REQUIRED` (accept
  and run return other 403s), nothing below it runs, and the earlier answer wins where
  C1 puts the gate after a check. The step-up spy resets to `null` in `beforeEach`.

  | Route | Not called when stale | Answered before step-up |
  |---|---|---|
  | create | limiter, create, email | |
  | request | limiter, `updateMany`, email | |
  | approve | `updateMany`, audit, email | non-owner: 404 |
  | accept | `updateMany`, key pair create, email | wrong address: `NOT_AUTHORIZED_FOR_GRANT` |
  | run (also with `force`, `dryRun`) | limiter, `runDirectorySync` | no permission |
  | setup | `$transaction` | `VAULT_ALREADY_SETUP` |
  | delegation | limiter, session create, Redis store | |
  | invitations | invitation create, audit | no permission |

- Pass-through mock in every test file importing a gated handler: the co-located tests and
  `src/__tests__/api/teams/team-invitations.test.ts`. Every integration test importing
  one already mocks the helper (checked with `rg` over the import paths).
- Component tests, per caller: with a passkey, 403 then confirm replays the same path and
  body (accept: a second generated key pair); without one, the recent-session dialog
  opens, with no error toast and no replay. Two configs in the directory-sync test, so a wrong id shows.
- `use-inline-reauth`: with the ceremony held pending, unmounting means no replay, and
  re-rendering with a new `onSuccess` calls the new one. For accept and delegation, the
  same through the component: a lock during the ceremony sends no second request.
- `create-grant-dialog.test.tsx` and `grant-card.test.tsx` mock
  `@/lib/http/api-error-codes` without `API_ERROR`; they spread the original instead.
- The five component tests that do not have them yet (create-grant-dialog, grant-card,
  vault-setup-wizard, create-delegation-dialog, team-invite-by-email-section) import
  `@/__tests__/helpers/passkey-reauth-mocks` and mock the two passkey modules locally:
  the real recent-session dialog calls `useLocale`, which their `next-intl` mocks lack.
- `vault-context`: setup throws `StepUpRequiredError` on that 403, installs nothing and
  zeroes its keys; other errors keep their messages.
- E2E: `emergency-access.spec.ts` and `vault-setup.spec.ts` refresh session recency
  before their gated action, since seeded sessions age past 15 minutes in a long run.
  `VaultSetupPage.setup()` waits for a URL that already matches, so a refused setup
  passes; it waits for the form to go away instead.
- Gates: `check-stepup-route-table.mjs`, `check-step-up-client-coverage.sh`, full pre-pr.

## Considerations and constraints

- A user with no passkey is asked to sign in again. On the setup page that costs one
  retyped passphrase; it happens only when setup starts over 15 minutes after sign-in.
- `SC1`: `POST /api/emergency-access/accept` (no `[id]`; a different handler) also registers a grantee key, but needs the
  invitation token, which a stolen grantee cookie does not carry. Already recorded as
  ungated; unchanged.
- `SC2`: routes already gated or already listed as ungated are not re-decided, including
  `DELETE /api/api-keys/[id]`, which stays gated. The invitation POST is the one
  exception (see Objective).

## User operation scenarios

1. An owner returns to a tab open for an hour, adds a trusted contact, is asked for the
   passkey, and the grant is created without retyping the address.
2. The same owner approves a request early: same prompt, then approved.
3. A new user signs in, reads for 20 minutes, then sets a passphrase: prompt, then setup
   completes with the passphrase already typed.
4. An admin runs a sync from a stale session: prompt, then the same configuration syncs.
5. A user who suspects a stolen device presses "sign out all other sessions" on a stale
   session: no prompt.

## Go/No-Go Gate

| ID | Subject | Status |
|----|---------|--------|
| C1 | Server gate on eight handlers | locked |
| C2 | Client recovery | locked |
| C3 | Doc, list and manifest records | locked |

## Implementation Checklist

- [x] C1: `emergency-access/route.ts`, `emergency-access/[id]/request/route.ts`,
  `emergency-access/[id]/approve/route.ts`,
  `emergency-access/[id]/accept/route.ts`, `vault/setup/route.ts`,
  `vault/delegation/route.ts`, `directory-sync/[id]/run/route.ts`,
  `teams/[teamId]/invitations/route.ts` call `requireRecentCurrentAuthMethod`.
- [x] C2: `use-inline-reauth.ts`, `create-grant-dialog.tsx`, `grant-card.tsx`,
  `create-delegation-dialog.tsx`, `directory-sync-card.tsx`,
  `team-invite-by-email-section.tsx`, `vault-setup-wizard.tsx`, `vault-context.tsx`.
  Reused: `handleStepUpError`, `throwIfStepUp`, `isStepUpRequiredError`,
  `useInlineReauth`, the two reauth dialogs.
- [x] C3: `step-up-reauth-routes.md`, `stepup-route-paths.json`, `stepup-ungated-routes.txt`.
- [x] Route tests in both trees, component, hook and vault-context tests, two E2E specs
  and `vault-setup.page.ts`.
