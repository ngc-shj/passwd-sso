# Deployment Guide

## Environment Configuration

Before deploying, generate and verify your environment configuration:

- `npm run init:env` — interactive generator that writes `.env` with all required variables (supports dev / ci / production profiles)
- `npm run check:env-docs` — CI drift check: validates `.env.example` against the Zod schema (`src/lib/env-schema.ts`) and allowlist

Configuration precedence: `.env` (canonical base) → `.env.local` (per-developer override). Production deployments should use `.env` only; `.env.local` is for local tweaks. Do not commit either file.

## Prerequisites

- AWS CLI v2 configured with appropriate credentials
- `jq` installed
- Docker + Docker Compose v2
- Terraform CLI
- [`cosign`](https://docs.sigstore.dev/cosign/system_config/installation/) — `deploy.sh` signs every image it pushes and verifies signatures before deploying
- `kms:Sign` on the image-signing key (attach the `image_signing_policy_arn` output to the deploy principal)

## Image Tag Rules

- **Immutable tags required**: Use git SHA (`git-abc1234`) or digest (`repo@sha256:...`)
- **`:latest` is prohibited** — migrate and app task definitions must reference the exact same image
- `terraform apply` sets `var.app_image` for the `app`, `migrate`, and all four worker task definitions, guaranteeing they run the same image
- `deploy.sh` resolves the tag to a **digest** and passes that to Terraform, so the bytes it signature-verified are exactly the bytes that run

## Image Signing (cosign + KMS)

Every image `deploy.sh` deploys must carry a valid cosign signature made with the
KMS key in `infra/terraform/ecr.tf`.

**Why.** ECR immutability stops a tag being *overwritten*, but it does not stop a
tag being *created first*. A principal holding only ECR push rights could
pre-place `git-<sha>` for a commit that is about to be deployed; `deploy.sh`'s
retry-safe "tag already exists → skip build" path would then adopt their image.
Where push and deploy permissions are separated — as they are here — that is a
privilege escalation. Signing authority is a distinct IAM permission
(`kms:Sign`), so a push-only principal cannot produce a signature that verifies.

**What happens on each path:**

| Path | Signing / verification |
|------|------------------------|
| Forward deploy, image not yet in ECR | build → push → `cosign sign` the digest → verify |
| Forward deploy, tag already in ECR (retry) | verify only — an unsigned pre-placed tag is rejected |
| `--rollback-to` | verify the resolved digest before deploying |

A failed verification aborts the deploy before `terraform apply` and before any
service is updated.

```bash
# One-time: grant the deploy principal kms:Sign
terraform -chdir=infra/terraform output -raw image_signing_policy_arn
aws iam attach-role-policy --role-name <deploy-role> --policy-arn <that-arn>

# Verify an image by hand
cosign verify --key "awskms:///$(terraform -chdir=infra/terraform output -raw image_signing_key_arn)" \
  <account>.dkr.ecr.<region>.amazonaws.com/passwd-sso-prod-app@sha256:<digest>
```

`COSIGN_KEY=awskms:///<arn>` overrides the key `deploy.sh` reads from the stack
output — use it when the signing key lives outside this Terraform state.

> **Three slashes.** cosign's URI is `awskms://[ENDPOINT]/[ID]`. We use no custom
> endpoint, so the authority is empty and the ARN goes in the path:
> `awskms:///arn:aws:kms:...`. With two slashes cosign parses the ARN as the
> endpoint *host* (`Failed to parse uri: https://arn:aws:kms:...`), never reaches
> KMS, and — since verification fails closed — aborts every deploy.
> `scripts/checks/check-cosign-kms-uri.sh` runs the real binary against a dummy
> ARN to keep this from regressing; a stub-based unit test cannot catch it.

> **Images pushed before signing was introduced carry no signature** and will be
> refused. Re-push from a clean checkout (which signs them), or sign the existing
> digest once with `cosign sign --key awskms:///<arn> <repo>@sha256:<digest>`.

> **Do not delete the KMS key.** Losing the private half invalidates every
> signature already attached to images in ECR; the key is created with a 30-day
> deletion window for that reason. KMS cannot auto-rotate asymmetric keys — to
> rotate, create a new key, re-sign the images you still need to deploy, then
> point `image_signing_key_arn` at it.

## Deploy Flow (AWS ECS)

**`scripts/deploy.sh` owns the deploy ordering — not Terraform.** Every ECS
service has `ignore_changes = [task_definition]`, so `terraform apply` registers a
new task-definition revision but does NOT move the running services. The script
enforces migration-first ordering explicitly: apply (task defs only) → run the DB
migration as a one-off ECS task → only then advance app + jackson + the four
workers to the new revision. New code never runs against an un-migrated schema.

```
1. reject dirty/untracked worktree  →  deployed SHA == committed code
2. docker build + push              →  immutable git-SHA tag (skip if already in ECR)
3. terraform apply                  →  register task defs (services unchanged)
4. ECS run-task (migrate)           →  wait for exit 0
5. update-service app+jackson+workers →  advance to new revision
6. wait services-stable, then assert BOTH rolloutState == COMPLETED AND the
   PRIMARY deployment's taskDefinition == the ARN we requested; on any failure,
   compensating-rollback every service to its pre-deploy revision
```

Step 6 checks the task-definition ARN, not just `rolloutState`, because an ECS
deployment-circuit-breaker rollback ALSO settles at `COMPLETED` — on the OLD task
definition. `COMPLETED` alone would report a phantom success for a deploy that
was actually reverted.

The compensating rollback exists because ECS only auto-reverts the service(s)
that failed: without it, a partial failure leaves a version SPLIT (app on the new
revision, a worker back on the old). It restores every service to the revision
captured before the deploy, then waits and verifies; if it cannot, it exits
non-zero saying manual intervention is required. It is armed by an `ERR/INT/TERM`
trap before the first `update-service`, so a failure of an `update-service` call
itself also triggers compensation.

### Step-by-step (steady state)

```bash
export AWS_REGION=<region>
export ECR_URL=<account>.dkr.ecr.<region>.amazonaws.com/passwd-sso-prod-app
export TF_VAR_FILE=envs/prod/terraform.tfvars   # required — passed as -var-file
./scripts/deploy.sh
```

All three variables are required; the script exits immediately if any is unset.
It builds/pushes an immutable git-SHA tag, runs `terraform apply
-var-file=$TF_VAR_FILE -var app_image=…`, runs the migration itself (as an ECS
`run-task`, NOT inside apply), then rolls the services.

> **First-time bootstrap of a NEW environment.** Do NOT use `deploy.sh` — the ECR
> repos and empty secret containers don't exist yet, and the least-privilege DB
> roles must be created on RDS before the first migration. Follow the phased
> bootstrap in `infra/terraform/README.md` "First-time bootstrap" (services are
> created at `desired_count = 0`, roles created via ECS Exec, migration run, then
> scale up).

### The migrate task: preflight and mode audit

The migrate task runs `node scripts/rls-enforce-preflight.mjs; node node_modules/prisma/build/index.js migrate
deploy; node scripts/audit-db-grants.mjs`, in that order. The image ships no npm or
npx, so the Prisma CLI is run with `node` directly.

**Preflight.** While migration `20261114000500_rls_bypass_enforce` (the one that
makes the RLS bypass enforcing) is pending on a database that already holds
migrations, the preflight refuses before anything is applied unless the operator
attests that the production observations the flip depends on were made. The
attestation is the migration's directory name, exported for that one deploy:

```bash
RLS_ENFORCE_ATTESTED=20261114000500_rls_bypass_enforce ./scripts/deploy.sh
```

Any other value is refused, and so is no value: the preflight exits non-zero
before `prisma migrate deploy` runs, so nothing is migrated, and `deploy.sh`
stops at the migrate step with the services untouched. A fresh database (no
migration table, or an empty one) and one that already applied the migration
need none. `deploy.sh` forwards the variable to the migrate task only when it is
exported; neither `deploy.sh` nor the task definition defaults it. The checklist
the attestation stands for, and the order of the two runs on an existing
deployment, are in "One-time upgrade: audit-chain verifier role and RLS
enforcement".

**Enforcing mode.** `public.rls_bypass_enforced()` returns true: a bypassed
statement that examines a row of an RLS table not named in `app.bypass_tables`
raises `WARNING rls_bypass_not_granted table=… purpose=…` and is then refused
with SQLSTATE 42501, `RLS_BYPASS_NOT_GRANTED: <table>`. The report is still
logged (`rls.bypass_not_granted`), and so is the refusal (`rls.bypass_refused`);
both count on `RlsBypassNotGranted`
(`docs/operations/alerts.md`). The `migrate` run does not leave the mode to
chance: the audit fails when the function is absent or not true.

**Un-flip.** The emergency lever for a production path refused by an incomplete
grant. To return to report mode, run this as the migration role:

```sql
CREATE OR REPLACE FUNCTION public.rls_bypass_enforced() RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT false $$;
```

A hand-run statement leaves no migration row, so the audit makes it visible:
afterwards every deploy's audit fails on `RLS_ENFORCE_MODE` until the function is
restored to `true`, or the deploy is run with a reason:

```bash
RLS_REPORT_MODE_ACK="<reason>" ./scripts/deploy.sh
```

The audit prints the reason as a `WARNING` line in the task log (one line, 200
characters at most) and as a JSON line the `rls-report-mode-acknowledged` alarm
counts (`docs/operations/alerts.md`), so each acknowledged deploy raises it. `--write` refuses to regenerate the manifest in report mode
whatever is set. The un-flip removes the refusal for every bypass, not only the
one that failed. To restore it, run the same statement with `SELECT true`: a
deploy does not, because the flip migration is already applied and
`prisma migrate deploy` does not re-run it. Then stop exporting
`RLS_REPORT_MODE_ACK`: a deploy that still carries it passes, but warns and
raises the same alarm, because a leftover acknowledgement would let a later
un-flip pass. The change reaches other sessions
through PostgreSQL's plan invalidation; confirm it with the canary rather than
assuming it is immediate. The audit also fails on `CLIENT_MIN_MESSAGES_SERVER_LEVEL` when a
server-level source (for example an RDS parameter group) sets `client_min_messages`
to `error`, which would hide the bypass reports: in report mode the WARNING is
the only signal (an enforcing database's refusals are still counted, from the
error itself). It fails as well when the audit's
own connection overrides the setting (a setting on the migration role, or
`options=-c client_min_messages=…` in `MIGRATION_DATABASE_URL`), whatever the
value: the server default is then unreadable.

Only the ECS migrate task runs the preflight and the audit. Compose installs,
any launcher that runs `prisma migrate deploy` directly (Vercel, GCP, Azure,
Kubernetes, a hand-run one-off task), and `npm run db:migrate`
(`prisma migrate dev`) run neither: their
database flips when the migration is applied, with no attestation and no audit;
the release is marked breaking. To un-flip a compose install:

```bash
docker compose exec -T db psql -U passwd_user -d passwd_sso -v ON_ERROR_STOP=1 -c \
  "CREATE OR REPLACE FUNCTION public.rls_bypass_enforced() RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS \$\$ SELECT false \$\$"
```

and the same with `SELECT true` to restore it. Nothing on compose reports the
state afterwards.

### Code-only release (no schema change)

The migration task is idempotent (`prisma migrate deploy` is a no-op when there
are no pending migrations), so a code-only release is the same `./scripts/deploy.sh`
— it re-runs the (no-op) migration and advances the services.

### One-time upgrade: `20261110000000_rls_backfill_rerun`

Every deployment that applied `20261101000000_team_tenant_departure` before this
release: **before** `./scripts/deploy.sh`, run the report in
[departed-member-access-backfill.md](departed-member-access-backfill.md) and
disable the team webhooks its section 2 lists — the migration's audit rows fan
out to webhooks once it runs. After the deploy, follow the rest of that page.

### One-time upgrade: `20261120000000_team_item_key_id_check`

This release adds the database constraint that a team entry has an ItemKey id
exactly when it has an ItemKey. Upgrade from 0.5.0, and let 0.5.0 finish rolling
out first. A deployment still on 0.4.x upgrades to 0.5.0, then to this release:
a single deploy from 0.4.x would apply the constraint while 0.4.x instances still
serve, and their team entry creates, edits and history restores would fail with
500 until they are replaced.

The migration repairs what 0.4.x instances wrote during the 0.5.0 rollout before
it adds the constraint, and puts every repaired entry back in the team's re-key
count (for a team whose key version is 1 or more; a team still at version 0 has
never accepted a create, edit or re-key that gives an entry an ItemKey, so the
migration has nothing to repair there). It holds an exclusive lock on the team entry and history tables while it
runs, so team entry requests wait for it. Its counts
(`team-item-key-id-check backfill: …`) are not in the deploy output, and reach the
PostgreSQL server log only where `log_min_messages` is `notice` or lower (the
default, also on RDS, is `warning`); the teams' re-key counts are the signal to
act on. No operator action is needed beyond running the re-key pass for the teams
whose count rises. The 0.5.0 rollout requirement on history restores below still
applies to any restore that may have reached a 0.4.x instance.

### One-time upgrade: anchor publisher converged, DCR role retired

The release carrying migration `20261023010000_retire_dcr_cleanup_worker_role`
also makes the grant audit expect `passwd_anchor_publisher` to be a `LOGIN` role.
On RDS only `scripts/bootstrap-rds-roles.mjs` gives it `LOGIN` (the migration that
created it made it `NOLOGIN`), and that bootstrap needs the new image. So the
first `deploy.sh` of this release on an existing RDS deployment stops at the
audit by design. Before starting, add `AUDIT_ANCHOR_PUBLISHER_DATABASE_URL` to the
app secret (`infra/terraform/README.md` "Adding a key to an existing app
secret").

1. Run `./scripts/deploy.sh`. Its migrate task applies the retirement migration
   and then fails the audit; `deploy.sh` exits at the migrate step, before the
   rollback trap is armed or any `update-service` is issued, so the old services
   keep serving. The migration is compatible with the old image — nothing uses
   the DCR role.
2. Read the migrate task's log (group `/ecs/<name_prefix>/app`, stream prefix
   `migrate/`):

   ```bash
   aws logs tail /ecs/passwd-sso-prod/app --log-stream-name-prefix migrate/ \
     --since 1h --region <region>
   ```

   Proceed only if the audit findings are exactly this pair:

   ```
   UNEXPECTED_GRANT: ROLEATTR:passwd_anchor_publisher rolcanlogin false
   MISSING_GRANT: ROLEATTR:passwd_anchor_publisher rolcanlogin true
   ```

   Anything else — a `ROLE_STATE_VIOLATION`, a migration error, another key — is
   a stop: diagnose it before going on.
3. Run the new bootstrap through ECS Exec on the migrate task definition step 1
   just registered (`terraform output -raw migrate_task_definition_arn` now names
   it), exactly as in `infra/terraform/README.md` "Creating the DB roles on RDS",
   with all five passwords exported.
4. Re-run `./scripts/deploy.sh`. `prisma migrate deploy` is a no-op, the audit
   passes, and the services roll.

**Prior password exposure.** Before `#941` the bootstrap sent role passwords in
cleartext: `ALTER ROLE … NOSUPERUSER … PASSWORD '<cleartext>'` for every role,
which RDS refuses with 42501 and — under the default `log_min_error_statement` —
writes to the PostgreSQL log in full, and every `CREATE/ALTER ROLE` it sent was
kept verbatim by `pg_stat_statements`, which RDS preloads (`track_utility` on). It
now sends a SCRAM-SHA-256 verifier instead (see "What a logged verifier exposes"
below). For any RDS deployment where an earlier bootstrap ran:

- check `pg_stat_statements` from the `postgres` database — never `CREATE
  EXTENSION` in `passwd_sso`: its PUBLIC grants fail the grant audit on the next
  deploy. The view is cluster-wide; the query matches the password clause rather
  than the word (the app's `password_*` tables contain it) and prints a count, not
  the text:

  ```sql
  -- connected to the postgres database
  CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
  SELECT count(*) FROM pg_stat_statements
   WHERE query ~* '\m(ROLE|USER)\M.*\mPASSWORD\s+E?'''
     AND query NOT ILIKE '%PASSWORD ''SCRAM-SHA-256$%'
     AND query NOT ILIKE '%PASSWORD ''md5%';
  ```

  A non-zero count means cleartext is still held there: clear it with `SELECT
  pg_stat_statements_reset();` (needs EXECUTE on it; whether the RDS master holds
  that, and may create the extension in `postgres` and read other roles' query
  text, is unverified) — and rotate if it cannot be cleared or a snapshot taken
  since may hold it;
- confirm the RDS PostgreSQL logs from those runs have expired and were never
  downloaded or exported (this Terraform sets no
  `enabled_cloudwatch_logs_exports`; check whether anyone added it). "The logs
  expired" alone is not enough while `pg_stat_statements` may still hold the text;
- or rotate those roles' passwords in step 3: generate new values, write them into
  the `*_DATABASE_URL` app-secret keys first (the same read-merge-write), then
  export them for the bootstrap. The running old tasks hold the old passwords in
  their environment, so they cannot open NEW connections from step 3 until step
  4 replaces them — run step 3 immediately before step 4 and accept that window.
  The bootstrap is one transaction — role convergence and the privilege
  sequence commit together, and every role is checked before the first password
  is sent — so it either prints `bootstrap-rds-roles: done` and has applied
  everything, or has changed nothing. If it did not print that line, the
  database keeps the old passwords while the secret holds the new ones: restore
  the secret's previous version (`AWSPREVIOUS`) before any task restarts. If it
  did, keep the new secret. A connection lost during the final commit is the one
  ambiguous case: check which of the two passwords a role accepts before
  choosing.

### One-time upgrade: audit-chain verifier role and RLS enforcement

The release carrying migrations `20261114000400_audit_chain_verifier_role` and
`20261114000500_rls_bypass_enforce` does two things to an existing RDS
deployment:

- the audit-chain verify worker moves from `passwd_app` to the new read-only role
  `passwd_audit_chain_verifier`. The migration creates the role `NOLOGIN`; only
  `scripts/bootstrap-rds-roles.mjs` gives it `LOGIN` and a password, and the
  worker takes its URL from the app-secret key `AUDIT_CHAIN_VERIFY_DATABASE_URL`
  (in production there is no `DATABASE_URL` fallback);
- the second migration makes `public.rls_bypass_enforced()` return true: a bypass
  that reaches a table outside its grant is now refused (42501) instead of
  reported. From the moment it is applied, every task still running the previous
  revision serves an enforcing database, and so does the rollback target.

The flip is gated by an attestation (see "The migrate task: preflight and mode
audit" above). A deploy without it is refused by the preflight before any
migration is applied: nothing is migrated and no service is touched.

#### Pre-deploy checklist (the attestation)

`RLS_ENFORCE_ATTESTED` states that the operator made these observations. The
preflight checks that the operator attested, not that the observations are true.

- [ ] `RlsBypassNotGranted` (namespace `<name_prefix>/App`) was 0 over the window
  the operator agreed on, with the `<name_prefix>-rls-bypass-not-granted` alarm
  armed for all of it.
- [ ] Before that window started, a positive canary was observed in each of the
  five log groups — app, audit-outbox-worker, retention-gc-worker,
  audit-anchor-publisher and audit-chain-verify-worker — each having all three
  metric filters (`infra/terraform/monitoring.tf`). Without it a zero proves nothing
  (see "Canary on an enforcing database").
- [ ] Production, and the image any rollback would return to, run at or above the
  release carrying migration `20261019000000_rls_bypass_admits_report_mode`. Older
  code has no report listener, so its reports reach no metric.
- [ ] The follow-up issue `#1047` (SCIM deprovisioning and team member removal do
  not fail or retry when revoking a session or token fails) is filed. From the
  release that fixes it, the revocation commits with the departure or not at all;
  older releases commit the departure and only log the failure.
- [ ] `AUDIT_CHAIN_VERIFY_DATABASE_URL` is in the app secret (step 1 below).

What the window does not measure: a refusal depends on the query plan, so a plan
change after the window can refuse a statement that never reported. The un-flip
(above) is the recovery.

#### Steps

1. Add `AUDIT_CHAIN_VERIFY_DATABASE_URL` to the app secret, read-merge-write as in
   `infra/terraform/README.md` "Adding a key to an existing app secret" (run from
   `infra/terraform`). The URL names `passwd_audit_chain_verifier`, a new password
   (`openssl rand -hex 32`) and the same host, database and TLS parameters as the
   other worker URLs. The bootstrap in step 4 takes the role's password from this
   URL's userinfo; keep the value out of the terminal's scrollback.
2. Sign off the checklist above.
3. Run the deploy with the attestation:

   ```bash
   RLS_ENFORCE_ATTESTED=20261114000500_rls_bypass_enforce ./scripts/deploy.sh
   ```

   Its migrate task applies the role migration and the flip, then fails the grant
   audit because the new role is still `NOLOGIN`. By design, `deploy.sh` exits at
   the migrate step, before any `update-service`. Read the task log as in the
   anchor-publisher upgrade (step 2 there) and proceed only if the findings are
   the `rolcanlogin` pair for `passwd_audit_chain_verifier` (`UNEXPECTED_GRANT:
   ROLEATTR:passwd_audit_chain_verifier rolcanlogin false` and `MISSING_GRANT:
   ROLEATTR:passwd_audit_chain_verifier rolcanlogin true`). **From this point the
   previous tasks serve an enforcing database.**
4. Run the bootstrap through ECS Exec on the migrate task definition step 3
   registered (`infra/terraform/README.md` "Creating the DB roles on RDS"), with
   all five passwords exported: `PASSWD_APP_PASSWORD`,
   `PASSWD_OUTBOX_WORKER_PASSWORD`, `PASSWD_RETENTION_GC_WORKER_PASSWORD`,
   `PASSWD_ANCHOR_PUBLISHER_PASSWORD` and `PASSWD_AUDIT_CHAIN_VERIFIER_PASSWORD`.
5. Re-run `./scripts/deploy.sh` (no attestation is needed once the flip is
   applied). The migration is a no-op, the audit passes and the services roll.
   The verify worker's first heartbeat (`_logType:
   "audit-chain-verify-heartbeat"`) should show `erroredTenantCount` 0.

A fresh RDS environment needs none of this: the bootstrap runs before the first
migration, and the preflight passes on a database with no applied migrations.
If that first migration run stops partway, the database is no longer fresh and
the retry is refused: export the attestation for it (there is no production
window to observe on a new environment).

**If the secret key is missing at step 5:** the verify task cannot resolve its
secret and does not start. ECS's circuit breaker keeps the previous revision of
the verify service (which still connects as `passwd_app`), and `deploy.sh` treats
the settled-on-the-old-revision service as a failed deploy and restores every
service to its pre-deploy revision. Add the key and re-run.

#### Canary on an enforcing database

A canary shows that a log group's metric filters count. On an enforcing database
the canary statement is refused; the WARNING that precedes the refusal and the
refusal itself each reach the log and count. As `passwd_app`:

```sql
BEGIN;
SET LOCAL app.bypass_rls = 'on';
SET LOCAL app.bypass_tables = 'users';
SELECT id FROM sessions LIMIT 1;   -- expect: ERROR 42501 RLS_BYPASS_NOT_GRANTED: sessions
ROLLBACK;
```

The client also receives `WARNING: rls_bypass_not_granted table=sessions
purpose=…` before the error. The `sessions` table must hold a row for the
statement to examine one (a statement that examines no row raises nothing). A
`psql` session reaches only the database; the metric counts a line a service's own
pool logs. Per log group, run the same reach through that service's pool (for
example a one-off task of its task definition, with a command that opens a bypass
whose grant omits a table), then check the group:

```bash
aws logs filter-log-events --region <region> \
  --log-group-name /ecs/<name_prefix>/<group> \
  --filter-pattern '{ ($._logType = "rls.bypass_not_granted") || ($._logType = "rls.bypass_refused") }'
```

Expect one line of each `_logType` per group. To see the refusal count survive a
suppressed WARNING, run the same reach with `SET LOCAL client_min_messages = error`
first in the transaction: only `rls.bypass_refused` appears. This holds on an
enforcing database only; in report mode there is no refusal, and that setting
silences the report entirely.

`<group>` is `app`, `audit-outbox-worker`, `retention-gc-worker`,
`audit-anchor-publisher` or `audit-chain-verify-worker`. All filters publish to the
same undimensioned metric, so the log line, not the metric, says which group
counted. The `<name_prefix>-rls-bypass-not-granted` alarm goes to ALARM on
`Sum >= 1` in 5 minutes and returns to OK afterwards.

### Audit anchor publisher on ECS

`*-audit-anchor-publisher` signs one manifest per daily cadence boundary (00:05
UTC) and writes it to the anchors bucket; `*-audit-chain-verify-worker` verifies
every tenant's chain hourly. The Terraform side — variables, the prefix rule, the
bucket policy, the task roles — is `infra/terraform/README.md` "Audit anchor
publisher"; the alarms are in `docs/operations/alerts.md`. This section is what
an operator does.

#### `DEPLOYMENT_ID`

Every manifest names its deployment by `DEPLOYMENT_ID` (an app-secret key mapped
into the publisher task, and into the retention-gc worker while its orphan sweep
runs — see "Orphan attachment sweep on AWS"). The publisher stores it in `system_settings`
(`audit_anchor_deployment_id`) on its first boot and refuses to boot when the
value it is given differs (`DeploymentIdMismatchError`, one
`AUDIT_ANCHOR_PUBLISH_FAILED` row with `DEPLOYMENT_ID_MISMATCH`).

- **New deployment**: generate one, once: `node -e
  'console.log(crypto.randomUUID())'`.
- **Reuse a stored value only for a successor of the same deployment whose
  predecessor is gone** — the same database moved to new infrastructure, or a
  restore that replaces a deployment no longer running. Its database already
  holds the value, so the successor must be given the same one.
- **A clone, or a restored copy while the original still runs**, is a second
  deployment: generate a new value and follow "DEPLOYMENT_ID change recovery" in
  `docs/operations/audit-anchor-rotation-runbook.md`. The copy inherits no
  publication state that decides anything — the publisher reads what is
  published from its destination, and the `system_settings` rows earlier
  releases used for that are removed by a migration. What it does inherit is the anchors'
  `last_published_at`. So give the copy its **own** destination (bucket or
  prefix) and start its chain there by the runbook's "Restarting the chain":
  against an empty destination the inherited values fail every run closed with
  `CADENCE_FAILED:DESTINATION_BEHIND_DATABASE` until they are cleared. Never
  point a copy at the original's prefix: the two would publish into one chain,
  whichever runs second for a day skipping with
  `audit-anchor-publisher.published_by_other_identity`.

To add it to the app secret of an existing deployment (read-merge-write, as in
`infra/terraform/README.md` "Adding a key to an existing app secret"; run from
`infra/terraform`):

```bash
(
  set -euo pipefail
  umask 077
  MERGED=$(mktemp "${TMPDIR:-/tmp}/app-secrets.XXXXXX")
  trap 'rm -f "$MERGED"' EXIT

  NEW_DEPLOYMENT_ID=$(node -e 'console.log(crypto.randomUUID())')
  export NEW_DEPLOYMENT_ID

  aws secretsmanager get-secret-value --region <region> \
    --secret-id "$(terraform output -raw app_secrets_arn)" \
    --query SecretString --output text \
    | jq 'if (has("DATABASE_URL") | not) then error("app secret has no DATABASE_URL — refusing to replace it")
          elif has("DEPLOYMENT_ID") then error("app secret already has DEPLOYMENT_ID — keep it (see the reuse rule)")
          elif (has("AUDIT_ANCHOR_SIGNING_KEY") and has("AUDIT_ANCHOR_TAG_SECRET") and has("AUDIT_ANCHOR_PUBLISHER_DATABASE_URL")) | not
            then error("app secret lacks a publisher key — add it before DEPLOYMENT_ID")
          else . + {DEPLOYMENT_ID: env.NEW_DEPLOYMENT_ID} end' > "$MERGED"
  [ -s "$MERGED" ] || { echo "merged secret is empty — refusing to write it" >&2; exit 1; }

  ../../scripts/put-terraform-secrets.sh --name-prefix passwd-sso-prod \
    --region <region> --app-file "$MERGED"
)
```

The filter refuses to overwrite a `DEPLOYMENT_ID` already present, and refuses to
run while a publisher key is missing: an ECS task whose secret names a missing
key does not start. A deployment created before this release has
`AUDIT_ANCHOR_SIGNING_KEY` and `AUDIT_ANCHOR_TAG_SECRET` already (the app task
used to receive them); `AUDIT_ANCHOR_PUBLISHER_DATABASE_URL` is added as in the
README.

#### Upgrade order

The release that makes the published objects the source of truth has the
publisher list and read the anchors bucket before every run. Its task role
could only write before, so the IAM grant must be in place before the new
image runs:

1. **Terraform first.** Two resource changes, in one apply: the publisher's IAM
   policy (`aws_iam_role_policy.ecs_audit_anchor_publisher_s3`) gains
   `s3:GetObject` on `<bucket>/<prefix>/*` and `s3:ListBucket` on the bucket
   for the prefix; and the anchors bucket policy gains `DenyUnconditionalPut`,
   a statement that denies any `PutObject` that creates an object without
   `If-None-Match`. Being a change to the bucket policy, the apply fires
   `<name_prefix>-audit-anchor-bucket-config-change` once — the expected false
   positive. Static tests pin the statement; that S3 enforces it as written
   has not been exercised on AWS by this repository. Run the one-time check on
   a scratch bucket at the first apply (`infra/terraform/README.md`, "Verify
   the conditional-write policy once"): a statement that refuses too much
   stops every PUT and is alarmed, one that does not bind refuses nothing and
   alarms nothing, and only that check tells the second from a working one.
2. **Then the migration and the image.** The migration
   `20261115000000_remove_audit_anchor_legacy_settings` deletes the two
   `system_settings` rows the earlier publisher decided from.

**Do not let the upgrade span the publish time (00:05 UTC).** Between the
apply and the publisher's replacement the earlier release is still running
against the new policy and, after the migration, without its two rows:

- On the Terraform bucket its PUT carries no `If-None-Match` and the policy
  denies it: a publish attempted in that interval fails with
  `s3-object-lock_UPLOAD_FAILED:AccessDenied` (alarmed, and it pauses the
  manifest's tenants until the next boundary). Nothing is stored; the new
  image publishes the boundary. This holds only where the statement binds
  (step 1): do not count on it before the one-time check has been run.
- On a destination without that policy (GitHub Releases, a filesystem, another
  S3 bucket) nothing refuses it: with the pointer row gone, a manifest the
  earlier release publishes in that interval names **no previous manifest**,
  and the chain's link is broken at that day. Stop the earlier publisher
  before migrating if the interval could reach the publish time.

If an earlier publisher did slip a manifest in and recorded it, this release
does not refuse it: the manifest is a version 1 one on the date the database
records, so the new publisher skips that day and chains to it at the next
boundary. (Stored but not recorded, it fails the runs with
`CADENCE_FAILED:LEGACY_MANIFEST_UNSETTLED`; the row below then comes with the
publish after it is recorded.) What the
operator sees is one `AUDIT_ANCHOR_PUBLISH_FAILED` row with
`GENESIS_AFTER_EARLIER_MANIFESTS` beside that next publish's
`AUDIT_ANCHOR_PUBLISHED` row, `comparedArtifactKey` naming the manifest — not
on the day itself, whose run only skips and writes nothing. Nothing alarms;
look for the row after any upgrade that ran close to 00:05 UTC
(`docs/operations/alerts.md`, "Rows a publish writes"). The break cannot be
repaired: record it, and tell verifiers that `audit-verify --prior-manifest`
on that manifest and the one before it passes with the genesis `WARN`.

`./scripts/deploy.sh` run from this release's checkout does both in that
order: its `terraform apply` (step 3) applies the whole configuration, the
policy included, before it moves the publisher service (step 5). The order
needs attention only when the image moves another way — an apply from an older
checkout, a manual `update-service`, a deployment outside this Terraform, which
needs the same two permissions for whatever identity its publisher uses.

Without the grant nothing is published wrongly, but nothing is published:
every run fails closed with `s3-object-lock_READ_FAILED:AccessDenied` and the `cadence_failed` alarm fires, until the grant is applied
and the publisher restarted.

Do not roll the publisher back to an earlier release once this one has
published. This release removes the `system_settings` rows the earlier
publisher decided from and does not maintain them, so that publisher would
find none: it would fall back to `last_published_at` to tell whether the day is
published, and the next manifest it signs would name no previous one. It also
cannot read a version 2 manifest's format, and on the Terraform bucket its
unconditional PUT is refused.

After the upgrade:

- **Archive the current public key** once
  (`docs/operations/audit-anchor-rotation-runbook.md`, "Prerequisites" and
  Step 4, with the key the publisher runs):
  `npm run audit-anchor-publish-pubkey -- --key-file <path> --confirm`. A
  deployment that never archived it gets one `AUDIT_ANCHOR_PUBLISH_FAILED` row
  with `OWN_PUBLIC_KEY_NOT_ARCHIVED` on every publish until it does.
- **Manifest format version 2.** From its first publish this release writes
  version 2 manifests, which carry `chainLocation`
  (`docs/security/audit-anchor-verification.md` "Manifest format versions").
  A `passwd-sso` CLI from before this release refuses them with exit 13: tell
  verification-kit holders to update the CLI. The existing version 1 manifests
  still verify.
- Existing manifests are under the current key and verify as they are; the
  first run chains to the latest one in the bucket, provided the database
  records it: the earlier release wrote `last_published_at` with every publish,
  and the latest manifest's date must be that value's date. Where it is not,
  the runs fail with `CADENCE_FAILED:LEGACY_MANIFEST_UNSETTLED`
  (the runbook's "Recording a version 1 manifest"); they fail the same way
  when a second manifest key holds that date. A day's key that earlier
  releases wrote more than once keeps its versions
  (`docs/security/audit-anchor-verification.md` "Object versions").
- If the first runs fail with `CADENCE_FAILED:LEGACY_MANIFEST_UNSETTLED`,
  `DESTINATION_BEHIND_DATABASE` or `LAST_PUBLISHED_AHEAD_OF_CLOCK`, see the
  runbook's upgrade note under "Telling which side is wrong".

#### Destination names and the chain location

Version 2 manifests are bound to the primary destination's location
(`chainLocation`), which is built from the configured name. Changing the name
after the first publish makes the chain's own manifests foreign
(`CADENCE_FAILED:PUBLISHED_OBJECT_FOREIGN_LOCATION`), so set it once:

- **S3** — the bucket and prefix exactly as configured.
- **GitHub Releases** — `AUDIT_ANCHOR_DESTINATION_GH_REPO`, compared in lower
  case: `Owner/Repo` and `owner/repo` are one location (requests use the
  spelling you configure). A renamed or transferred repository is another.
- **Filesystem** — `AUDIT_ANCHOR_DESTINATION_FS_PATH` must be an **absolute**
  path. A relative one would resolve against the working directory and change
  with where the process starts, so the publisher refuses it at boot
  (`anchor destination configuration invalid`, `error.code:
  FS_PATH_NOT_ABSOLUTE`), and so do the `audit-anchor-*` key scripts. A
  trailing slash and `.`/`..` segments do not matter; symlinks are not
  resolved, so the same directory through a symlink or another mount point is
  another location.

#### GitHub Releases destination

`AUDIT_ANCHOR_DESTINATION_GH_REPO` must name a repository used for nothing
else. The publisher creates one release per day (`audit-anchor-<date>`) plus
`audit-anchor-public-keys` and `audit-anchor-key-rotation`, and lists every
release of the repository on each run — 100 per request, inside the run's 60 s
bound — so unrelated releases slow every run and a large enough number of them
fails it (`github-release_READ_FAILED:UPLOAD_TIMEOUT`). Anyone who can write
releases there can also replace or delete a manifest and archive a key: the
repository's write access is the trust boundary
(`docs/security/audit-chain-threat-model.md` "What each destination bounds").
When S3 is configured too, S3 is the primary and GitHub mirrors it.

#### Existing anchors bucket without Object Lock

The anchors bucket now always has Object Lock. The aws provider marks the
bucket's `object_lock_enabled` ForceNew, so on a bucket created without it
(`enable_s3_object_lock = false` before this release) the next plan would
REPLACE the bucket. `prevent_destroy` on the bucket makes such a plan fail
(`Instance cannot be destroyed`) rather than apply. Never answer that by
removing `prevent_destroy`, emptying the bucket or recreating it — it holds
versions, and the anchors are the evidence. Enable Object Lock in place first,
so the refreshed state already reads it as enabled:

```bash
B=$(terraform output -raw audit_anchors_bucket_name)

# 1. Is it already on? "ObjectLockEnabled": "Enabled" means nothing to do;
#    ObjectLockConfigurationNotFoundError means it is off.
aws s3api get-object-lock-configuration --bucket "$B" --region <region>

# 2. Object Lock can be enabled only on a versioned bucket: expect "Status": "Enabled".
aws s3api get-bucket-versioning --bucket "$B" --region <region>

# 3. Enable it in place. Irreversible. No Rule here: Terraform's
#    aws_s3_bucket_object_lock_configuration sets the COMPLIANCE default on apply.
aws s3api put-object-lock-configuration --bucket "$B" --region <region> \
  --object-lock-configuration '{"ObjectLockEnabled":"Enabled"}'

# 4. Plan. aws_s3_bucket.audit_anchors must show no replacement (no "-/+",
#    no "must be replaced"); the object-lock configuration, policy and
#    encryption resources are created or updated in place.
terraform plan -var-file=envs/prod/terraform.tfvars
```

If step 4 still plans a replacement, stop and diagnose; do not apply. Objects
written before step 3 keep no retention: Object Lock applies to versions written
after it. Whether the provider version in use reads the enabled state back on
refresh is checked in the manual test
(`docs/archive/review/aws-anchor-publisher-verify-worker-manual-test.md`).

#### CloudTrail prerequisite

Five EventBridge rules — `<name_prefix>-ecs-execute-command`,
`<name_prefix>-audit-anchor-bucket-config-change`,
`<name_prefix>-audit-anchor-publisher-role-override`,
`<name_prefix>-audit-anchor-publisher-role-task-definition` and
`<name_prefix>-audit-anchor-publisher-family-run-task` — match "AWS API Call via
CloudTrail" events, which EventBridge receives only from an account with a trail
logging management events. (`<name_prefix>-anchor-publisher-family-outside-svc`
matches the native "ECS Task State Change" event and needs no trail.) Terraform
defines no trail. Before relying on those rules, have one in the region (an
organisation trail counts) that:

- logs **management events** (write events at least: `ExecuteCommand`,
  `PutBucketPolicy`, `PutObjectLockConfiguration`, `RunTask`, … are writes), and
- has a **data-event selector on the anchors bucket** (`AWS::S3::Object`, ARN
  prefix `arn:aws:s3:::<bucket>/`): it records the break-glass role's Step 4–5
  writes and any refused write attempt, which no rule here alarms on.

```bash
aws cloudtrail describe-trails --region <region>
aws cloudtrail get-trail-status --name <trail> --region <region>       # IsLogging: true
aws cloudtrail get-event-selectors --trail-name <trail> --region <region>
```

`put-event-selectors` REPLACES every selector on the trail, so read the current
ones first and send them back with the anchors-bucket selector added; never send
the bucket selector alone. With advanced selectors the addition is:

```json
{
  "Name": "Audit anchors bucket object writes",
  "FieldSelectors": [
    { "Field": "eventCategory", "Equals": ["Data"] },
    { "Field": "resources.type", "Equals": ["AWS::S3::Object"] },
    { "Field": "readOnly", "Equals": ["false"] },
    { "Field": "resources.ARN", "StartsWith": ["arn:aws:s3:::<bucket>/"] }
  ]
}
```

```bash
aws cloudtrail put-event-selectors --trail-name <trail> --region <region> \
  --advanced-event-selectors file://selectors.json   # the existing ones + the above
```

The manual test checks both: an exec session produces the SNS notification, and
a bucket-configuration change produces one.

#### First publish

- **No chain-enabled tenant**: every boundary reports `skipped_no_tenants` with
  `everChainEnabled: false`. That is healthy, and it is what keeps the
  cadence-absent alarm OK; nothing is written to the bucket and no attempt is
  counted.
- **A tenant enables the chain** and has no chained event yet: it has no
  `audit_chain_anchors` row (the outbox worker creates it with the tenant's
  first chained event) and nothing to anchor. The boundary is still
  `skipped_no_tenants`, now with `chainEnabledTenantCount` above 0.
- **Once a chain-enabled tenant has its anchor row**, the next boundary (or the next boot run)
  publishes, and reports `MISSING_PRIOR_CADENCE_PUBLICATION` once — a warn line
  `audit-anchor-publisher.missing_prior_cadence` and one
  `AUDIT_ANCHOR_PUBLISH_FAILED` row — because no earlier manifest exists. It is
  expected exactly once; a later one means a boundary was never committed.
- A deploy across a boundary: the old task drains and stops before the new one
  starts; the new task's boot run publishes the boundary if it is unpublished,
  otherwise reports `skipped_already_published`.
- The verify worker's `audit-chain-verify-heartbeat` appears hourly from its
  first tick.

Check the publisher's lines:

```bash
aws logs tail /ecs/passwd-sso-prod/audit-anchor-publisher --since 2d --region <region> \
  --filter-pattern '{ $._logType = "audit-anchor-publisher.cadence" }'
```

### Audit anchor publisher on Compose and Kubernetes

The same two workers as on ECS, run from `docker-compose.workers.yml` or
`infra/k8s/`. `DEPLOYMENT_ID`, the destination rules, the key procedures and the
alarms are the ECS section's; this section is what differs.

#### Compose

**The workers overlay now requires `PASSWD_ANCHOR_PUBLISHER_PASSWORD`,
`PASSWD_AUDIT_CHAIN_VERIFIER_PASSWORD`, `AUDIT_ANCHOR_SIGNING_KEY`,
`AUDIT_ANCHOR_TAG_SECRET` and `DEPLOYMENT_ID`.** An unset one fails
`docker compose config` and `up` naming the variable, so an existing
`-f docker-compose.yml -f docker-compose.workers.yml` deployment stops
upgrading until they are set. This is a breaking change for those operators.
Upgrade in this order:

1. Set `PASSWD_ANCHOR_PUBLISHER_PASSWORD` and `PASSWD_AUDIT_CHAIN_VERIFIER_PASSWORD`
   in `.env` (`openssl rand -hex 24` each).
2. Existing volumes keep the roles as they were. Both roles must end up `LOGIN`
   with these passwords: a `NOLOGIN` role (a volume initialised without the
   variable, or the verifier's role on any older volume) is given its password
   and `LOGIN` by the procedures under "Database User Permissions" — "Existing
   dev volumes" for the publisher, the
   `scripts/set-audit-chain-verifier-password.sh` path in the
   `AUDIT_CHAIN_VERIFY_DATABASE_URL` entry for the verifier. A publisher role
   that is already `LOGIN` with the formerly published password is rotated by
   "Existing self-hosted volumes: the anchor publisher's published password".
   A fresh volume needs neither. A role left at the wrong state shows as an
   authentication failure loop in the worker's log.
3. Set `DEPLOYMENT_ID` (see "`DEPLOYMENT_ID`" above for when to generate and when
   to reuse). The publisher and `retention-gc-worker` read the same value.
4. Generate the keys and set them: `npm run generate:audit-anchor-signing-key`,
   `npm run generate:audit-anchor-tag-secret`, then `AUDIT_ANCHOR_SIGNING_KEY`
   and `AUDIT_ANCHOR_TAG_SECRET` in `.env`.
5. Configure at least one destination (below). With none, the publisher exits at
   boot and compose restarts it in a loop.
6. Archive the signing key's public key at every destination before the first
   publish (`docs/operations/audit-anchor-rotation-runbook.md` Step 4;
   `npm run audit-anchor-kid -- --key-file <path>` shows the `kid` and whether
   it is archived).
7. `docker compose -f docker-compose.yml -f docker-compose.workers.yml up -d`

Destination keys, in `.env`; set the destinations in use and leave the rest empty:

- **S3**: `AUDIT_ANCHOR_DESTINATION_S3_BUCKET`, optionally
  `AUDIT_ANCHOR_DESTINATION_S3_PREFIX`, and `AUDIT_ANCHOR_AWS_REGION` (the
  publisher refuses to boot with a bucket and no region). Credentials are
  `AUDIT_ANCHOR_AWS_ACCESS_KEY_ID` / `AUDIT_ANCHOR_AWS_SECRET_ACCESS_KEY`, or
  none, in which case the SDK's default chain on the host (an instance role)
  applies. Prefer explicit `AUDIT_ANCHOR_AWS_*` credentials. The instance role
  is reachable through IMDS by every container on the host when the metadata
  hop limit is 2 or more, and unreachable from containers at hop limit 1; use
  it only on a host that runs nothing else that should not hold those rights.
  Scope either to the publisher policy in `infra/terraform/iam.tf`
  (`s3:PutObject` and `s3:PutObjectRetention` and `s3:GetObject` on
  `<bucket>/<prefix>/*`, `s3:ListBucket` on the bucket for that prefix, no
  delete).
- **GitHub Releases**: `AUDIT_ANCHOR_DESTINATION_GH_REPO` and
  `AUDIT_ANCHOR_DESTINATION_GH_TOKEN`.
- **Filesystem**: `AUDIT_ANCHOR_DESTINATION_FS_PATH`, an absolute path, backed by
  a named volume you add to the publisher service. The volume must be writable
  by uid 1001, the image's user: a new volume mounted at a path the image does
  not contain is created `root:root`, and the publisher (read-only, no
  capabilities) cannot change that, so give it to uid 1001 once before `up -d`.
  Compose names the volume `<project>_<key>`; the checks refuse an explicit
  `name:` on a named volume (it can alias an existing host-bound volume), so do
  not set one. Also add the volume, with `audit-anchor-publisher` as its service,
  to `NAMED_VOLUME_ALLOWLIST` in `scripts/checks/lib/withheld-env.ts`, in the same
  change: the checks refuse a named volume that is not listed, or that a service
  its entry does not name mounts. Create the volume first and chown the `<project>_<key>` name
  compose created:
  `docker compose -f docker-compose.yml -f docker-compose.workers.yml up --no-start audit-anchor-publisher`,
  then `docker run --rm -v <name from docker volume ls>:/anchors alpine chown 1001:1001 /anchors`.
  Discouraged on the database
  host: an anchor on the disk an attacker can rewrite witnesses nothing.

**Withheld keys.** `.env` is loaded by several containers, so each one that loads
it lists the withheld set with an empty value (`environment:` wins over
`env_file:`): the role passwords, the other principals' database URLs, the
publisher-only secrets and the remaining secret keys of the env allowlist. The
signing key, tag secret and `AUDIT_ANCHOR_AWS_*` reach the publisher alone, by
interpolation. The parity test and the compose render check verify that a withheld key
reaches only its declared holders through env and command, and that `.env` reaches
no container as a file or a host capability by default-deny. Outside the dev
override a service may carry only the top-level keys in `SERVICE_KEY_ALLOWLIST`
(`scripts/checks/lib/withheld-env.ts`, an exact list derived from the keys the
production compose files use and compose's render adds): any other key, such as
`privileged`, `devices`, `device_cgroup_rules`, `cap_add`, `pid`, `ipc`, `cgroup`,
`userns_mode`, `volumes_from`, `extends` or one not yet invented, is refused by
name. `security_opt` is allowed only as exactly `["no-new-privileges:true"]`, and
`build` only with `context`, `dockerfile` and `args`, the context being the
project root and the dockerfile `Dockerfile` (another context or
`dockerfile_inline` escapes `.dockerignore`). A host path a container receives as
a file (a bind source) is allowed only if it is one of the repo-relative paths in
`FILE_CHANNEL_ALLOWLIST` (the initdb directory for `db`, the
fluent-bit configs for `fluent-bit`, `sentinel.conf` for the sentinel services),
mounted by a service its entry names and read-only where it says so; a named
volume only if it is plain docker-managed (no `driver`, `driver_opts`, `external`
or explicit `name:`) and mounted by a service its `NAMED_VOLUME_ALLOWLIST` entry
names (`postgres_data` by `db`, `redis_data` by `redis`); a `logging` block only
with a driver in `LOGGING_DRIVER_ALLOWLIST` (`json-file`, `fluentd`, `awslogs`) and
option keys in `LOGGING_OPTION_ALLOWLIST` (`max-size`, `max-file`,
`fluentd-address`, `fluentd-async`, `fluentd-retry-wait`, `fluentd-max-retries`,
`tag`, `awslogs-region`, `awslogs-group`, `awslogs-stream`,
`awslogs-create-group`), and a `tag` with no `{{` template in it, because `env`,
`env-regex`, `labels` and `labels-regex` copy a container's environment, the
signing key included, into every log record and their values are key names the
withheld-value scan cannot see, and docker renders `tag` as a Go template over
the container's info (`{{.ContainerEnv}}`), so every template is refused, not
only the ones that name an environment field; a service-referenced top-level `secrets:` or `configs:`
entry and `external: true` never. The render check also verifies that each
allowlist entry exists, is not a symlink, is not an `.env*` file and is mounted by
a production file. A volume type or key the checks do not model fails them; a key, build key, file channel, named volume, or logging driver or option the checks refuse is added to the matching list in `scripts/checks/lib/withheld-env.ts`, with its reason, in the change that needs it: `SERVICE_KEY_ALLOWLIST`, `BUILD_KEY_ALLOWLIST`, `FILE_CHANNEL_ALLOWLIST` (path, services, readOnly), `NAMED_VOLUME_ALLOWLIST` (name, services), and `LOGGING_DRIVER_ALLOWLIST` / `LOGGING_OPTION_ALLOWLIST` (with the reason the option copies no environment). `env`, `env-regex`, `labels`, `labels-regex` and `tag` templates are never added, and a logging option value may not interpolate a variable (`$…`, `$$` included): the stub `.env` the render check uses would hide its real value, so write it literally. Every other secret in `.env` (for example `AUTH_SECRET`, `REDIS_PASSWORD`,
`SHARE_MASTER_KEY_*`) is not in the set and still reaches every container that
loads `.env`; jackson also receives `AUTH_SECRET`, by interpolation, as
`NEXTAUTH_SECRET`. In the dev
override the `.:/app` bind mount keeps `.env` readable, so there it is env-shape
parity, not isolation. **`docker compose config` prints the interpolated
secrets**, the signing key included: do not paste its output or run it where the
output is logged.

**The key CLI on Compose.** The `npm run audit-anchor-*` commands run on the
operator host, not in a container. They read the destination names from `.env`
but never the `AUDIT_ANCHOR_AWS_*` credentials: take `AWS_REGION` and the
credentials from the operator's shell (`AWS_PROFILE`, as in the rotation
runbook's "Prerequisites"), and `AUDIT_ANCHOR_DESTINATION_GH_TOKEN` or
`GITHUB_TOKEN` likewise.

**Stop and restart.** `docker compose -f docker-compose.yml -f docker-compose.workers.yml stop audit-anchor-publisher`;
start it again, or apply a changed `.env`, with `up -d audit-anchor-publisher`
(`restart` keeps the container's old environment). The service has a 120 s
`stop_grace_period` so a stop waits for an in-flight run.

#### Kubernetes

`infra/k8s/audit-anchor-publisher.yaml` and `infra/k8s/audit-chain-verify-worker.yaml`
need, in the workers' namespace, before they are applied (the image placeholder
is substituted as for the other manifests):

| Object | Keys | Holds |
|---|---|---|
| Secret `audit-anchor-publisher` | `database-url`, `signing-key`, `tag-secret` | `AUDIT_ANCHOR_PUBLISHER_DATABASE_URL`, `AUDIT_ANCHOR_SIGNING_KEY`, `AUDIT_ANCHOR_TAG_SECRET` |
| Secret `passwd-sso-deployment` | `deployment-id` | `DEPLOYMENT_ID`; the same value the app and, when its blob sweep is enabled, `retention-gc-worker` must also be given (the shipped retention-gc manifest does not reference it) |
| ConfigMap `audit-anchor-publisher` | `s3-bucket`, `s3-prefix`, `aws-region` | the S3 destination (`s3-prefix` and `aws-region` are optional references) |
| Secret `audit-chain-verify-worker-db` | `database-url` | `AUDIT_CHAIN_VERIFY_DATABASE_URL` |

The publisher's ServiceAccount carries the IRSA annotation
`eks.amazonaws.com/role-arn`, which must be replaced. The role's trust policy is
conditioned on `sub` = `system:serviceaccount:<namespace>:audit-anchor-publisher`
and `aud` = `sts.amazonaws.com` against the cluster's OIDC provider, and its
permissions mirror the publisher policy in `infra/terraform/iam.tf` (as in the
Compose list above). On EKS Pod Identity, create an association for that
ServiceAccount instead of the annotation. Other destinations, or credentials
outside EKS, go in an operator Kustomize patch on the Deployment's `env`. The
`s3-prefix` and `aws-region` references are `optional`; the `s3-bucket` reference
is not, so the Deployment needs the ConfigMap as shipped. A GitHub-only
deployment removes the three S3 entries in its Kustomize patch and adds the
`AUDIT_ANCHOR_DESTINATION_GH_*` variables there. As on Compose, at least one
destination must be configured or the publisher exits at boot.

The signing key is protected on Kubernetes by namespace RBAC: whoever can read
Secrets in the namespace can read it. Keep the publisher's Secret out of any
workload that does not need it. Four classes of access yield it: any verb that
creates or modifies a pod or a pod-owning controller (`pods`, `deployments`,
`replicasets`, `statefulsets`, `daemonsets`, `jobs`, `cronjobs`: `create`,
`update` or `patch`, including `patch` on the publisher Deployment), since that
runs code with the Secret mounted; attaching to or debugging the publisher pod
(`pods/exec`, `pods/attach`, `pods/ephemeralcontainers`); `get`, `list` and
`watch` on Secrets; and `impersonate`. Run the publisher in a dedicated namespace
and restrict those verbs there; the manifests do not enforce this.

The publisher runs one replica with `strategy: Recreate`, so a rollout stops the
old pod (up to the 120 s grace) before the new one starts. Stop it with
`kubectl -n <namespace> scale deployment/audit-anchor-publisher --replicas=0`;
apply a changed Secret with `kubectl -n <namespace> rollout restart deployment/audit-anchor-publisher`.

### Orphan attachment sweep on AWS

The retention-gc worker's orphan sweep (`RETENTION_GC_BLOB_SWEEP_MODE`) lists the
attachments bucket and deletes objects no attachments row references. On AWS
it is wired by four Terraform variables (`infra/terraform/README.md`):
`attachments_blob_backend` (`db` by default, or `s3`),
`attachments_blob_backend_empty_db_ack`, `retention_gc_blob_sweep_mode` and
`retention_gc_blob_orphan_grace_ms`. The backend switch sets `BLOB_BACKEND`,
`S3_ATTACHMENTS_BUCKET` and `AWS_REGION` on the app **and** the worker: they must
use the same backend, or every attachment the retention purge removes leaves its
object behind. Until an operator sets `s3`, every stack keeps attachment bytes
in the database and nothing below applies.

**Switching an existing stack strands data, in either direction.** The app
reads every attachment from the one backend it is configured with, and no
migration tool exists yet. Attachments stored in the database are unreadable
under `s3`, and S3-stored ones are unreadable after going back to `db`.

**Task roles.** The app runs as `*-ecs-task`, which holds Get/Put/Delete on the
attachments bucket's objects only with `s3`; on the `db` default it holds no
bucket rights. The retention-gc worker runs as its own `*-ecs-retention-gc-task`:
with `s3`, `s3:ListBucket`, `s3:DeleteObject` and Get/Put on the marker key
only. The outbox worker has no task role, as the verify worker.

**Every change here goes through `scripts/deploy.sh`.** Set the variables in
the tfvars file `deploy.sh` reads (`$TF_VAR_FILE`, e.g.
`envs/prod/terraform.tfvars`) and run `deploy.sh`: its `terraform apply
-var-file="$TF_VAR_FILE" -var app_image=<signed digest>` is the apply, and its
`update-service` moves the services, which ignore task-definition changes
(`ignore_changes = [task_definition]`). Do not run a standalone
`terraform apply`: it takes `app_image` from the tfvars (a tag, not the running
digest), so every task definition is replaced, and a `-var` you pass is undone
by the next `deploy.sh`. To preview, plan against the image that runs now
(from `infra/terraform`, with `$TF_VAR_FILE` and `<region>` set):

```bash
CLUSTER=$(terraform output -raw ecs_cluster_name)
APP_TD=$(aws ecs describe-services --cluster "$CLUSTER" --region <region> \
  --services "$(terraform output -raw ecs_app_service_name)" \
  --query 'services[0].taskDefinition' --output text)
RUNNING=$(aws ecs describe-task-definition --task-definition "$APP_TD" --region <region> \
  --query "taskDefinition.containerDefinitions[?name=='app'].image | [0]" --output text)
terraform plan -var-file="$TF_VAR_FILE" -var "app_image=$RUNNING"
```

The preview differs from what `deploy.sh` applies only by the image: `deploy.sh`
deploys the commit it builds.

#### Preconditions

- **The stack already runs this release.** The commands below override the
  command of the registered retention-gc task definition; an image from before
  `--count-db-blobs` existed ignores the unknown argument and starts a second
  worker loop instead. Deploy this release with every default first
  (`deploy.sh`, no variable set), then continue.
- A new stack, or one whose database holds no attachments: run
  `--count-db-blobs` (below) and see `db_stored: 0`, then set
  `attachments_blob_backend_empty_db_ack = true`. Terraform refuses `s3`
  without it.
- SSE-S3 on the attachments bucket (`s3_kms_key_arn = ""`). No task role holds
  KMS permissions, so Terraform refuses `s3` with a CMK.
- `enable_s3_attachments = true` (the default).

#### Running the worker's one-off commands

`--count-db-blobs` and `--init-blob-marker` run the retention-gc task
definition once with a command override, as `deploy.sh` runs the migration.
From `infra/terraform`:

```bash
CLUSTER=$(terraform output -raw ecs_cluster_name)
RETENTION_TD=$(terraform output -raw retention_gc_worker_task_definition_arn)
SUBNETS=$(terraform output -json private_subnet_ids | jq -r 'join(",")')
SG=$(terraform output -raw ecs_security_group_id)

# $1: --count-db-blobs or --init-blob-marker. Prints the container's exit code.
run_retention_once() {
  RUN=$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$RETENTION_TD" \
    --launch-type FARGATE --region <region> \
    --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SG]}" \
    --overrides "{\"containerOverrides\":[{\"name\":\"retention-gc-worker\",\"command\":[\"node\",\"dist/retention-gc-worker.js\",\"$1\"]}]}" \
    --output json) || return 1
  # failures[] must be empty, and a task must exist.
  [ "$(echo "$RUN" | jq '.failures | length')" = 0 ] || { echo "$RUN" | jq '.failures' >&2; return 1; }
  TASK_ARN=$(echo "$RUN" | jq -r '.tasks[0].taskArn // empty')
  [ -n "$TASK_ARN" ] || { echo "run-task returned no task" >&2; return 1; }
  if ! aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK_ARN" --region <region>; then
    # The waiter gives up after 10 minutes; the task may still be running.
    echo "task $TASK_ARN has not stopped. Inspect it, and stop it with:" >&2
    echo "  aws ecs stop-task --cluster $CLUSTER --task $TASK_ARN --region <region>" >&2
    return 1
  fi
  aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK_ARN" --region <region> \
    --query 'tasks[0].containers[0].exitCode' --output text
}

run_retention_once --count-db-blobs     # expect 0
aws logs tail /ecs/<name_prefix>/retention-gc-worker --since 15m --region <region> \
  --filter-pattern '{ ($.msg = "count-db-blobs") || ($.msg = "count-db-blobs failed") }'
# expect: {"level":"info","msg":"count-db-blobs","total":<n>,"db_stored":0}
```

`--count-db-blobs` reads every attachments row as the worker's database role,
under the orphan sweep's RLS bypass grant, on any backend and in any sweep mode.
A plain `SELECT count(*) FROM attachments` is not a substitute: on RDS the
master user is not a superuser, so FORCE RLS answers 0 whatever the table holds.
It judges a row by its stored value (an object reference or attachment bytes),
reading only values small enough to be a reference. Run it with uploads
quiesced: rows written meanwhile can be missed.

#### Rollout

1. **Quiesce uploads.** Set `attachments_blob_backend = "s3"`,
   `attachments_blob_backend_empty_db_ack = true` and
   `retention_gc_blob_sweep_mode = "report"` in `$TF_VAR_FILE`, preview if you
   wish (above), and run **`scripts/deploy.sh`**. Until the rolling update
   finishes, old `db` app tasks can still store an attachment in the database.
   If `deploy.sh` reports a rollback, keep uploads quiesced, fix the cause and
   run it again.
2. **After `deploy.sh` completes**, run `--count-db-blobs` again. Expect
   `total >= 0` and `db_stored: 0`; resume uploads only then. If
   `db_stored > 0`, those attachments are unreadable under `s3`: their owners
   delete and re-upload them, or the stack goes back to `db` before any S3
   upload exists.
3. **Create the bucket marker once**: `run_retention_once --init-blob-marker`.
   Read the result: the function returns no error (`failures[]` empty, a
   task ARN), it prints exit code `0`, and the log (filter
   `'{ ($.msg = "init-blob-marker") || ($.msg = "init-blob-marker refused") }'`)
   holds `{"msg":"init-blob-marker","result":"created"}` (or `"exists"` on a
   re-run), not `init-blob-marker refused`. The sweep deletes nothing in a bucket whose
   marker does not hold this deployment's `DEPLOYMENT_ID`.
4. **Watch report mode** for at least one full pass:
   - `retention-gc.sweep_done` lines: `counts.attachment_objects` is `0` in report
     mode, `-1` on a refused or failed tick;
   - `retention-gc.blob_sweep_report`: what delete mode would remove;
   - refusals and failures: `retention-gc.blob_sweep_refused`,
     `retention-gc.blob_sweep_list_failed`, `retention-gc.blob_sweep_delete_failed`.

   ```bash
   aws logs tail /ecs/<name_prefix>/retention-gc-worker --since 1d --region <region> \
     --filter-pattern '{ ($.msg = "retention-gc.sweep_done") || ($._logType = "retention-gc.blob_sweep_report") || ($._logType = "retention-gc.blob_sweep_refused") || ($._logType = "retention-gc.blob_sweep_list_failed") || ($._logType = "retention-gc.blob_sweep_delete_failed") }'
   ```
5. **Switch to delete**: set `retention_gc_blob_sweep_mode = "delete"` and
   `retention_gc_blob_orphan_grace_ms` to at least the database restore window
   in milliseconds — the larger of `db_backup_retention_days` and, with
   `enable_backup`, `backup_retention_days` (35 days by default:
   `3024000000`) — in `$TF_VAR_FILE`, then run `scripts/deploy.sh`. Terraform
   refuses a smaller or unset grace.

#### Rollback

Keep `attachments_blob_backend = "s3"`, set `retention_gc_blob_sweep_mode =
"off"` in `$TF_VAR_FILE` and run `scripts/deploy.sh`. Going back to `db`
strands every S3-stored attachment.

Going back to `db` is only for the case in rollout step 2, before any S3 upload
exists and with uploads still quiesced. Its apply removes the app's bucket
permissions at once, before the services move: an app task still on an `s3`
revision (during the rolling update, or after `deploy.sh` rolled itself back)
gets AccessDenied on attachments. If `deploy.sh` rolled back, set the backend
to `s3` again in `$TF_VAR_FILE` and re-run it.

#### Before a database restore

Set the sweep mode to `off` or `report` **before** restoring, and keep it there
until the restored references are reconciled with the bucket. This, not the
grace period, is the control: set it in `$TF_VAR_FILE` and run
`scripts/deploy.sh`, or, when a deploy is not possible, stop the sweep by
scaling the service to 0 (`aws ecs update-service --cluster "$CLUSTER" --service
<name_prefix>-retention-gc-worker --desired-count 0 --region <region>`; this
stops the retention purge too). Scaling to 0 does not last: the next
`scripts/deploy.sh` restores `worker_desired_count` and starts the worker in
whatever mode `$TF_VAR_FILE` holds, so change the mode there to `off` or
`report` as well, even when you cannot deploy now. Then confirm what runs:

```bash
TASK=$(aws ecs list-tasks --cluster "$CLUSTER" --service-name <name_prefix>-retention-gc-worker \
  --region <region> --query 'taskArns[0]' --output text)
TD=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --region <region> \
  --query 'tasks[0].taskDefinitionArn' --output text)
aws ecs describe-task-definition --task-definition "$TD" --region <region> \
  --query "taskDefinition.containerDefinitions[0].environment[?name=='RETENTION_GC_BLOB_SWEEP_MODE'].value | [0]" --output text
# expect: report, or None (unset = off); with the service at 0, list-tasks returns None
```

A restore to a point `t` days back leaves every object uploaded since then
unreferenced, and delete mode removes it `grace - t` later: with the grace
equal to the restore window the margin at the oldest restore point is zero. A
restore window above 35 days (AWS Backup allows up to 120 with Vault Lock)
cannot be met at all, because the worker caps the grace at 35 days; such a
stack stays on `report`.

#### Recovering wrongly deleted objects

The bucket is versioned, and the worker's role holds `s3:DeleteObject` but never
`s3:DeleteObjectVersion`, so a delete only adds a delete marker. An operator
with `s3:ListBucketVersions` and `s3:DeleteObjectVersion` restores an object by
deleting its current delete marker — and only that:

```bash
(
  set -euo pipefail
  BUCKET=<attachments-bucket>
  KEY=<key>
  ID=$(aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" --region <region> \
    --query "DeleteMarkers[?Key=='$KEY' && IsLatest].VersionId" --output text)
  # Exactly one id, or stop: none means the object is not deleted (or the key
  # is wrong), more than one cannot happen for one key.
  case "$ID" in ""|None|*[[:space:]]*) echo "expected one latest delete marker for $KEY, got: '$ID'" >&2; exit 1;; esac
  aws s3api delete-object --bucket "$BUCKET" --key "$KEY" --version-id "$ID" --region <region>
)
```

Never pass a `VersionId` from `Versions[]`: deleting an object version removes
the data permanently, which is the one thing this recovery exists to avoid.

#### Storage is not reclaimed

Versioning keeps every deleted object as a noncurrent version, so the sweep
frees no storage, and deleted ciphertext is kept. A noncurrent-version
expiration rule is a separate decision (it deletes data permanently) and is not
configured.

#### CloudFront

With `enable_cloudfront`, the bucket marker (`.passwd-sso-deployment`, whose body
is the deployment id) is readable through the distribution like any object.
Accepted: the deployment id is not a secret, and every audit anchor manifest
names it too.

#### `DEPLOYMENT_ID` changes

Follow the conditional marker step in
`docs/operations/audit-anchor-rotation-runbook.md` "DEPLOYMENT_ID change
recovery": until the marker is re-created the sweep refuses with
`marker_mismatch`.

## Deploy Flow (Local / Docker Compose)

### Run migration only

The first time this runs `20261110000000_rls_backfill_rerun` on a database that applied
`20261101000000_team_tenant_departure`, do the before-deploy steps of
[departed-member-access-backfill.md](departed-member-access-backfill.md) first (see
"One-time upgrade: `20261110000000_rls_backfill_rerun`" above).

```bash
docker compose --profile migrate up migrate --abort-on-container-exit --exit-code-from migrate
```

Or with `run`:

```bash
docker compose --profile migrate run --rm migrate
```

### Start all services (without migration)

```bash
docker compose up
```

This starts `app`, `db`, `jackson`, and `redis` — but **not** the `migrate` service (it uses `profiles: ["migrate"]`).

Background workers: `audit-outbox-worker` (drains `audit_outbox` → `audit_logs`)
and `retention-gc-worker` (enforces retention / hard-deletes). On AWS they are
dedicated Terraform-managed ECS services (`infra/terraform/ecs.tf`); on Docker
Compose they are in `docker-compose.workers.yml` (production) /
`docker-compose.override.yml` (dev tsx). Without them, audit events accumulate as
`PENDING` and retention is never enforced. Two more run as ECS services,
`audit-anchor-publisher` and `audit-chain-verify-worker` ("Audit anchor publisher
on ECS" above); `docker-compose.workers.yml` defines both too, and `infra/k8s/`
carries all four as Deployments. Their setup on Compose and Kubernetes is
"Audit anchor publisher on Compose and Kubernetes" above; outside both, run
them with `npm run worker:audit-anchor-publisher` and
`npm run worker:audit-chain-verify`.

## Migration Compatibility Rules

Migration-first ordering protects NEW code from an un-migrated schema. It does
**not** protect OLD code from a new schema: `prisma migrate deploy` runs while the
previous app + workers are still serving traffic, and they keep running until
step 5 rolls them. So for the whole migration window — and for the rollback
window after it — the OLD code is live against the NEW schema.

Therefore every steady-state migration MUST be **expand-and-contract**:
compatible with both the old and the new code.

| Phase | What ships | Safe with old code running |
|-------|-----------|----------------------------|
| Expand | Add the new column/table, nullable and defaulted; dual-write in code | Yes |
| Migrate data | Backfill in a separate migration | Yes |
| Contract | Drop/rename/narrow the old column — only AFTER no running code reads it | Only once the old code is fully gone |

Concretely, in a single steady-state deploy do **not**: `DROP COLUMN`,
`DROP TABLE`, `RENAME`, `SET NOT NULL` on a column old code omits,
`ALTER COLUMN ... TYPE` to a representation old code does not write, or add a
`CHECK` to an existing table (`ADD CHECK`) that refuses a write old code may still
make. These are
enforced by `scripts/checks/check-destructive-migration.mjs`, which fails the
build for a new migration containing that DDL unless it is listed in
`scripts/checks/destructive-migration-baseline.txt` with a reason. Pre-existing
migrations are baselined there; the gate binds new ones.

Two further rules:

- **Wrap multi-statement DDL in an explicit transaction.** Prisma does not wrap
  PostgreSQL migrations in a transaction automatically, so a migration that fails
  on its 3rd statement leaves the first two applied — a schema that is neither
  the old nor the new one. Add explicit `BEGIN;` / `COMMIT;` around multi-step
  DDL so a failure rolls the whole migration back. (Statements that cannot run
  inside a transaction, e.g. `CREATE INDEX CONCURRENTLY`, must be their own
  migration.)
- **Incompatible migrations use the maintenance path**, not the steady-state
  deploy: scale the app + workers to `desired_count = 0`, run the migration, then
  scale back up on the new image. This is a deliberate operator decision with
  downtime, which is exactly why it is not the default path.

## Migration Failure

The migration runs as a one-off ECS `run-task` inside `deploy.sh`, BEFORE any
service is advanced. If it exits non-zero:

1. **`deploy.sh` aborts at step 4** — the `update-service` calls (step 5) never
   run, so the running services stay on their previous revision. New code never
   touches the failed schema.
2. Check CloudWatch Logs (`migrate` stream prefix) for error details.
3. **Determine what was actually applied.** Prisma marks the failed migration in
   `_prisma_migrations` and refuses to proceed until it is resolved. Because
   Prisma does NOT wrap PostgreSQL migrations in a transaction by default, a
   migration that failed midway may have applied some statements — so the live
   schema is not necessarily the old one, and the still-running old code may
   already be interacting with a partially-migrated schema. Inspect the schema
   before deciding.
4. Resolve the failed migration, via the migrate task (ECS Exec — see
   `infra/terraform/README.md`):
   - Statements were applied and the schema is now correct →
     `node node_modules/prisma/build/index.js migrate resolve --applied <migration_name>`
   - Nothing was applied, or you manually reverted the partial effects →
     `node node_modules/prisma/build/index.js migrate resolve --rolled-back <migration_name>`, then fix the
     migration SQL.
5. Re-run `./scripts/deploy.sh`. The immutable git-SHA tag already exists in ECR,
   so the build/push is skipped (retry-safe), and already-applied migrations are
   no-ops, so the retry resumes from the failed point.

> If the partially-applied schema is incompatible with the running old code
> (see "Migration Compatibility Rules"), treat it as an incident: the fastest
> safe route is usually to finish the migration forward and roll the services,
> not to try to reconstruct the old schema under live traffic.

## Rollback

### Code-only rollback (no schema change)

`deploy.sh --rollback-to <image>` re-points every service at a previous
known-good image WITHOUT rebuilding from HEAD and WITHOUT running a migration
(the forward-compatible schema is left in place):

```bash
export AWS_REGION=<region>
export ECR_URL=<account>.dkr.ecr.<region>.amazonaws.com/passwd-sso-prod-app
export TF_VAR_FILE=envs/prod/terraform.tfvars
./scripts/deploy.sh --rollback-to <account>.dkr.ecr.<region>.amazonaws.com/passwd-sso-prod-app:git-<previous-sha>
```

The target image must already exist in ECR (it is a prior release — `deploy.sh`
verifies this before touching any service). It then applies with that image,
skips the migration, advances the services, and waits for them to stabilize.

A code rollback does not touch the database: it stays enforcing, and the
previous tasks must work against that (checklist item on the rollback target).
Un-flip only through the statement under "The migrate task: preflight and mode
audit". The verify service's previous revision connects as `passwd_app` through
`DATABASE_URL`, which still works.

### Schema rollback

Prisma Migrate does not support automatic down migrations. To roll back a schema change:

1. Create a new migration that reverses the schema change
2. Build a new image containing the rollback migration
3. Deploy using the standard flow (`terraform apply` → `deploy.sh`)

## Sub-path Deployment Note

When deploying at a sub-path (e.g., `https://example.com/passwd-sso`), set `NEXT_PUBLIC_BASE_PATH=/passwd-sso` **before** building the image. This is a build-time variable baked into the client bundle. Set `AUTH_URL` to the origin only (e.g., `https://example.com`) — do NOT include the basePath. Set `APP_URL` as well when the public origin differs from the app's internal origin behind a reverse proxy/CDN. Cookie-authenticated mutating API routes now fail closed if neither canonical origin is configured. Update OAuth redirect URIs to include the basePath. See `docs/setup/docker/en.md` for details.

**Session cookie hardening.** Without a basePath, over HTTPS, the session cookie is `__Host-authjs.session-token`. The `__Host-` prefix forbids `Domain` and requires `Path=/`, so a sibling subdomain cannot set that name and no copy at a longer path can sort ahead of it. It does not keep out the host itself: any content served from the same host can still set or overwrite the cookie at `Path=/`. Every app on the host is therefore inside the trust boundary, with or without a basePath. A sub-path deployment uses `__Secure-authjs.session-token`, which loses the two guarantees `__Host-` does give:

- Another app on the same host can set that name at a longer path under your basePath.
- A sibling subdomain can set it with `Domain=` on the parent domain.

Browsers send the cookie with the longer path first, and Auth.js and the app both read the first occurrence. A cookie planted that way can therefore put a user's requests on a session the planter chose (session fixation).

Prefer a dedicated host with no basePath. If you need a sub-path, every subdomain that can set cookies on the parent domain is inside the trust boundary as well.

## Request Body Size Limit (ingress requirement)

The ingress in front of the app (reverse proxy, load balancer or WAF) **must** limit request body size: a low default, with 20 MB allowed only on the paths that need it.

Why: the Next.js proxy reads every matched request body into memory, up to `experimental.proxyClientMaxBodySize` in `next.config.ts`, before any route code or session check runs. That limit is 20 MB, the largest route body cap (`PROXY_CLIENT_MAX_BODY_SIZE`); a lower value would silently truncate the bodies below instead of rejecting them. Each route still enforces its own cap on the bytes it reads, but without an ingress limit an unauthenticated client can make the app hold up to 20 MB per concurrent request on any route. Every other route caps its JSON body at 1 MB or less.

Allow up to 20 MB on these paths only (prefix with your basePath):

| Path | Method | Body |
|------|--------|------|
| `/api/teams/*/passwords/*/rekey` | POST | Team entry re-key (≤ 16 MiB) |
| `/api/teams/*/passwords/*/attachments/*/migrate` | PUT | Team attachment migrate (≤ 20 MB) |
| `/api/passwords/*/attachments/*/migrate` | PUT | Personal attachment migrate (≤ 20 MB) |
| `/api/teams/*/passwords/*/attachments` | POST | Team attachment upload (multipart, ≤ 20 MB) |
| `/api/passwords/*/attachments` | POST | Personal attachment upload (multipart, ≤ 20 MB) |
| `/api/sends/file` | POST | File Send upload (multipart, ≤ 20 MB) |
| `/api/vault/rotate-key` | POST | Personal vault key rotation (≤ 16 MiB) |

A default of 1 MB fits every other route. For example, with nginx:

```nginx
client_max_body_size 1m;

location ~ ^/api/(teams/[^/]+/passwords/[^/]+/(rekey|attachments(/[^/]+/migrate)?)|passwords/[^/]+/attachments(/[^/]+/migrate)?|sends/file|vault/rotate-key)$ {
    client_max_body_size 20m;
    proxy_pass http://app;
}
```

## Deploy Checklist

- [ ] All tests pass (`npm test`)
- [ ] Build succeeds (`npm run build`)
- [ ] Worktree clean (no uncommitted OR untracked files — `deploy.sh` rejects both)
- [ ] `AWS_REGION`, `ECR_URL`, `TF_VAR_FILE` exported
- [ ] A release that carries an unapplied `rls_bypass_enforce` migration: the checklist in "One-time upgrade: audit-chain verifier role and RLS enforcement" is signed off and `RLS_ENFORCE_ATTESTED` is exported
- [ ] `deploy.sh` completed successfully (apply → migrate → roll services → services-stable)
- [ ] Ingress limits request bodies (low default; 20 MB only on the paths in [Request Body Size Limit](#request-body-size-limit-ingress-requirement))
- [ ] Health check passes after deployment
- [ ] Verify app functionality in production

## Admin Operations

Admin and maintenance scripts are authenticated with per-operator `op_*` bearer tokens. See [admin-tokens.md](admin-tokens.md) for the canonical guide on minting, rotating, and revoking tokens.

To obtain a token: sign in as a tenant OWNER or ADMIN, navigate to **Admin → Tenant → Operator tokens** (`/admin/tenant/operator-tokens`), and create a token. Pass it as the `ADMIN_API_TOKEN` shell variable at invocation time — do not set it in the app environment.

### Rotate ShareLink Master Key

Rotates the server-side master key used to encrypt ShareLink blobs (share links and sends). This operation **does not** re-encrypt vault data — vault keys are client-derived and the server master key plays no role in vault encryption.

**Prerequisites:**
- New key version configured in the app environment: `SHARE_MASTER_KEY_V<N>=<hex64>` and `SHARE_MASTER_KEY_CURRENT_VERSION=<N>` (generate a key with `npm run generate:key`)
- App restarted to load the new environment variables

```bash
ADMIN_API_TOKEN=op_<43-char base64url> \
TARGET_VERSION=<N> \
APP_URL=https://your-app-url \
scripts/rotate-master-key.sh
```

| Option | Default | Description |
|--------|---------|-------------|
| `REVOKE_SHARES` | `false` | Set `true` to revoke share links encrypted with older key versions |
| `INSECURE` | `false` | Skip TLS verification (dev only, **never use in production**) |

### Purge Password History

System-wide purge of password entry history records older than the retention period. See [admin-tokens.md](admin-tokens.md) for full details.

```bash
ADMIN_API_TOKEN=op_<43-char base64url> \
APP_URL=https://your-app-url \
scripts/purge-history.sh
```

### Purge Audit Logs

System-wide purge of audit log records older than the retention period.

```bash
ADMIN_API_TOKEN=op_<43-char base64url> \
APP_URL=https://your-app-url \
scripts/purge-audit-logs.sh
```

### Vault / Team Key Rotation

Personal vault and team encryption key rotation are performed via the web UI:

- **Personal vault**: Settings → Security → Key Rotation
- **Team vault**: Team Settings → Security → Key Rotation

These operations re-encrypt all entries client-side and submit the results atomically. No admin script is needed.

A team key rotation is followed by a per-entry re-key pass (new ItemKey per entry; see [cryptography whitepaper §6.2](../security/cryptography-whitepaper.md)). Its requests go to `/api/teams/*/passwords/*/rekey` and the attachment migrate paths, which need the 20 MB ingress allowance above.

**Upgrading to the release that adds the re-key pass** (migration `20261104000000_team_key_rotation_rekey`): `deploy.sh` migrates before the services roll, so instances of the previous release keep serving against the new columns for the length of the rollout. Those instances do not write the new ItemKey identity: a team entry they create with an ItemKey, or upgrade from a legacy (v0) entry to one, carries no ItemKey id until it is re-keyed. This release counts such an entry as pending re-key, so it shows in the team's re-key count and an owner or admin running the re-key pass gives it an id. Until then, editing it or adding an attachment to it is refused with "the entry's key changed". No operator action is needed for these beyond running the pass. The database constraint that every ItemKey has an id is added by `20261120000000_team_item_key_id_check` in the release after (see "One-time upgrade" above).

**Rollout requirement — no team history restores on previous-release instances.** A history restore served by an instance of the previous release writes back the history row's ItemKey wrap but keeps the entry's ItemKey id and re-key marker, and leaves the list overview as it was. The entry then names an ItemKey it no longer holds and is not counted as pending re-key, so the pass does not repair it: attachments and history rows bound to that id may fail to open, and an ItemKey wrapped under an older team key stays in use. `20261120000000_team_item_key_id_check` puts such an entry back in the re-key count where its rows prove it (its re-key marker above its wrap's team key version, its wrap on a history row under another ItemKey id, or its id on a history row or attachment of another ItemKey version), but a restore of another key at the same versions cannot be detected from the data once no such row remains. An entry in that state may open while its attachments do not. Before the rollout, drain the previous release's instances (or take them out of the load balancer) so that no team request reaches them once the migration has run, or ask team members not to edit or restore team entries until every instance runs this release. If a restore may have reached an old instance, the `ENTRY_HISTORY_RESTORE` audit rows of the rollout window name the entries: have a team member open each one and its attachments and, where the entry or an attachment fails to open, restore a version that opens or recreate the entry (uploading its attachments again).

## Environment Variables

`scripts/deploy.sh` uses these environment variables (cluster / subnets / SG /
task-def ARNs are read from `terraform output`, not passed in):

| Variable | Default | Description |
|----------|---------|-------------|
| `AWS_REGION` | *(required)* | AWS region |
| `ECR_URL` | *(required)* | App ECR repo URL (`<acct>.dkr.ecr.<region>.amazonaws.com/passwd-sso-prod-app`) |
| `TF_VAR_FILE` | *(required)* | tfvars path (e.g. `envs/prod/terraform.tfvars`) — passed as `-var-file` |
| `TF_DIR` | `infra/terraform` | Terraform working directory |

## Database User Permissions

The application uses these database roles with separated privileges:

| Role | Privileges | Purpose |
|------|-----------|---------|
| `passwd_user` (or equivalent) | DDL-capable (`rds_superuser`-class on RDS) | Table owner, migrations (`prisma migrate deploy`), one-shot data migrations |
| `passwd_app` (or equivalent) | NOSUPERUSER NOBYPASSRLS | App runtime (Next.js), RLS enforced |
| `passwd_outbox_worker` (or equivalent) | NOSUPERUSER NOBYPASSRLS; SELECT/UPDATE/DELETE on `audit_outbox`, INSERT on `audit_logs`, SELECT on `tenants` | Audit outbox drain worker (least privilege) |
| `passwd_retention_gc_worker` (or equivalent) | NOSUPERUSER NOBYPASSRLS; scoped DELETE/SELECT on the retention-swept tables | Retention GC worker (least privilege) |
| `passwd_anchor_publisher` | NOSUPERUSER NOBYPASSRLS; SELECT + column-scoped UPDATE on `audit_chain_anchors`, INSERT on `audit_outbox`, SELECT/INSERT/UPDATE on `system_settings`, SELECT on `tenants` | Audit-anchor publisher (least privilege) |
| `passwd_audit_chain_verifier` | NOSUPERUSER NOBYPASSRLS; column-level SELECT on thirteen columns of `tenants` (`id`), `audit_chain_anchors` and `audit_logs`, EXECUTE on the two `rls_bypass_*` functions, connection limit 10; no write to any application table or sequence (migrations `20261114000400`, `20261218000000`) | Audit-chain verify worker (read-only) |
| `passwd_dcr_cleanup_worker` | **Retired** — NOLOGIN, no password, nothing beyond `PUBLIC` (migration `20261023010000`) | None. Kept only so older dumps that name it still restore; the grant audit asserts the retired state |

> **`rds_superuser` is a role MEMBERSHIP, not a role ATTRIBUTE.** On RDS the
> master user is a member of `rds_superuser` but has `rolsuper = false` and
> `rolbypassrls = false` (RDS creates it `NOSUPERUSER`, and `BYPASSRLS`
> defaults to `NOBYPASSRLS` when unspecified). Tables carrying `FORCE ROW
> LEVEL SECURITY` therefore bind that role too — including the table owner.
>
> Anything that must read across tenants (the one-shot data migrations,
> `scripts/tenant-domain.ts`) must open a `withBypassRls` transaction rather
> than rely on a role attribute. Skipping it does not error: the read returns
> zero rows and the job reports a clean, empty success.
>
> **`tenants` itself is under this same FORCE RLS** (#923) — it is the
> tenancy root, not an exception. A data migration or ad-hoc SQL run as the
> owner that reads or writes `tenants` on RDS must set a scope
> (`SET LOCAL app.tenant_id = …`) or the bypass GUCs (`SET LOCAL
> app.bypass_rls = 'on'` + `app.bypass_tables`), transaction-locally, exactly
> like a read of any other RLS table — never session-wide (`ALTER ROLE …
> SET app.*` / `ALTER DATABASE … SET app.*`, which `audit-db-grants.mjs`
> already flags as drift).
>
> **A bypass names its tables.** The database is enforcing: ad-hoc SQL as the
> table owner on RDS that sets `app.bypass_rls = 'on'` must also set
> `app.bypass_tables` to the comma-joined tables it reads or writes (no spaces,
> e.g. `SET LOCAL app.bypass_tables = 'tenants,users'`). A bypass with no
> `app.bypass_tables`, or one that omits a table the statement examines, is
> refused with 42501.

On AWS RDS these roles are NOT auto-created (the `infra/postgres/initdb/*.sql`
scripts run only on the Docker Postgres image) — create them during bootstrap,
before the first migration, with `scripts/bootstrap-rds-roles.mjs`, which
converges the five login roles above (not `passwd_user`, not the retired DCR
role). See `infra/terraform/README.md` "First-time bootstrap".

### Ownership of role attributes vs table ACLs

These are owned by different things, which matters when auditing:

| Aspect | Owner | Converged by a re-run? |
|--------|-------|------------------------|
| Role attributes (`NOSUPERUSER`, `NOBYPASSRLS`, `NOREPLICATION`, …), password, role memberships | `scripts/bootstrap-rds-roles.mjs` | Yes — always re-applied and asserted. As a non-superuser (the RDS master) it cannot write `SUPERUSER` / `BYPASSRLS` / `REPLICATION`: those are checked, and the run stops before sending the password if one is set |
| `passwd_app` schema + table ACLs | `scripts/bootstrap-rds-roles.mjs` | Yes — revoke-then-grant |
| Worker table ACLs (`passwd_outbox_worker`, `passwd_retention_gc_worker`, `passwd_anchor_publisher`, `passwd_audit_chain_verifier`) | The Prisma migrations that create each table | **No** |
| The retired `passwd_dcr_cleanup_worker` | Migration `20261023010000_retire_dcr_cleanup_worker_role` | n/a — asserted by the audit (`RETIRED_ROLES`) |

The worker table ACLs cannot be converged by the bootstrap: it runs *before* the
first migration, so those grants do not exist yet, and a blanket
`REVOKE ALL ON ALL TABLES` on a re-run would strip exactly what the migrations
installed. A privilege granted to a worker out of band is therefore **not**
removed by re-running the bootstrap.

Detection runs automatically on **every deploy**: the migrate task's command is
`node scripts/rls-enforce-preflight.mjs`, `node node_modules/prisma/build/index.js migrate deploy`, then
`node scripts/audit-db-grants.mjs` under `set -e` (`infra/terraform/ecs.tf`), so a migration that grants more than the manifest
sanctions fails the migrate task — and `deploy.sh` aborts before any service is
advanced. The audit needs a DDL-capable connection and RDS admits only the ECS
security group, so the migrate task is the only place it can run.

To run it manually against a deployed database:

```bash
MIGRATION_DATABASE_URL=<superuser-url> node scripts/audit-db-grants.mjs
```

It diffs the live ACLs of every audited role (`AUDITED_ROLES`: `passwd_app`,
`passwd_outbox_worker`, `passwd_retention_gc_worker`, `passwd_anchor_publisher`,
`passwd_audit_chain_verifier` and the retired `passwd_dcr_cleanup_worker`) against
`scripts/checks/db-grants-manifest.json` and exits non-zero on any
`UNEXPECTED_GRANT` (over-privilege) or `MISSING_GRANT` (migrations not applied).

Privileges are **effective**, not direct-ACL: they are computed with
`has_*_privilege`, so a privilege reached via `PUBLIC` or via role inheritance
counts. (`information_schema.role_table_grants` omits both, and contains no
column-scoped grants at all — reading only that view misses all three.) Object
names are schema-qualified and **every non-system schema** is audited, not just
`public` (`pg_catalog`, `information_schema` and the temp/toast schemas are
excluded).

Manifest keys:

| Key | Covers |
|-----|--------|
| `TABLE:<role> <schema>.<table> <priv>` | table-level privileges |
| `COLUMN:<role> <schema>.<table>.<col> <priv>` | column-scoped grants not implied by the table-level privilege (13 today, e.g. the webhook workers' `UPDATE (fail_count, last_error, …)`) |
| `MEMBER:<role> <granted_role> admin=<t\|f>,inherit=<t\|f>,set=<t\|f>` | role membership — an inheritance path; the audited roles should have none. Also every membership IN a retired role. An ADMIN-only row (`inherit=f,set=f`) into a retired role held by a non-audited role is allowed and left out of the manifest comparison: PostgreSQL 16 gives one to the non-superuser role that created the role (on RDS, the master), a deliberately granted one cannot be told apart from it, and neither confers its privileges. `roleStateViolations` decides, not the query |
| `PUBLIC:<schema>.<table> <priv>` | granted to `PUBLIC`, so inherited by every role |
| `SCHEMA:<grantee> <schema> <priv>` | `USAGE`/`CREATE` (`CREATE` lets the role add its own objects) |
| `SEQUENCE:<grantee> <schema>.<seq> <priv>` | `USAGE`/`SELECT`/`UPDATE` |
| `FUNCTION:<grantee> <schema>.<identity> EXECUTE` | routine `EXECUTE`, suffixed `SECURITY_DEFINER` when it runs with its owner's privileges |
| `DATABASE:<grantee> <db> <priv>` | `CONNECT`/`CREATE`/`TEMP` |
| `DEFAULTACL:<owner> <schema> <type> <acl>` | pre-authorises objects that do not exist yet |
| `ROLEATTR:<role> <attr> <value>` | `SUPERUSER`/`BYPASSRLS`/`REPLICATION`/`CREATEDB`/`CREATEROLE`/`LOGIN` |
| `ROLESETTING:<role\|*> <db\|*> <name>=<value>` | a session default from `ALTER ROLE/DATABASE … SET` (`*` = every role / every database). It applies to every connection, invisibly to the connection's own options. Settings named `app.*`, `client_min_messages`, `log_min_messages` or `row_security` are refused outright (`DENIED_SETTING_*`), live and in the manifest |

The manifest is descriptive, so two findings make some states unrecordable
regardless of what it says. `ROLE_STATE_VIOLATION` (live) and
`ROLE_STATE_IN_MANIFEST` (the manifest records one) cover: an elevated attribute
(`SUPERUSER`/`BYPASSRLS`/`REPLICATION`/`CREATEDB`/`CREATEROLE`) or any membership
on an audited role; any `PUBLIC:` table grant; and a retired role that can log
in, that another role can act as (an `inherit` or `set` membership in it), that
a default ACL names, or that holds any privilege `PUBLIC` does not also hold.
A `MEMBER` key that does not parse as exactly that three-field form is itself a
violation. `--write` refuses while a live violation exists.

Columns are keyed individually on purpose: a table that legitimately carries
`UPDATE (fail_count)` must still fail the audit if `UPDATE (secret_encrypted)` is
added.

`FUNCTION` matters because PostgreSQL grants `EXECUTE` on new routines to
`PUBLIC` by default. A `SECURITY DEFINER` routine is therefore callable by every
role unless a migration revokes it — and it runs with its **owner's** privileges,
which no table-level audit would reveal. Role attributes are re-asserted on every
deploy because migrations run as the table owner and can re-grant them, so the
bootstrap-time convergence is not durable on its own.

When a migration intentionally changes a grant, regenerate the manifest with
`--write` and review the diff — that diff is the security-relevant part of the
migration.

```sql
-- Production: create a non-superuser application role. No PASSWORD clause here:
-- a cleartext literal would be logged on a refused statement, under
-- log_statement=ddl|all, and kept by pg_stat_statements. Set it below with
-- \password, which sends a verifier computed client-side.
CREATE ROLE passwd_app LOGIN NOSUPERUSER NOBYPASSRLS;
-- The settings that record statement text (scripts/lib/statement-text-settings.mjs):
SET password_encryption = 'scram-sha-256';
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
SET log_min_duration_statement = -1;
SET log_min_duration_sample = -1;
SET log_transaction_sample_rate = 0;
SET debug_print_parse = off;
SET debug_print_rewritten = off;
SET debug_print_plan = off;
SET pg_stat_statements.track_utility = off;
\password passwd_app
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT CONNECT ON DATABASE passwd_sso TO passwd_app;
GRANT USAGE ON SCHEMA public TO passwd_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO passwd_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO passwd_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO passwd_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO passwd_app;
-- The migrations that create these routines grant EXECUTE only to roles that
-- exist when they run, so a role created after migrating needs them here (run
-- after `prisma migrate deploy`; the routines must exist). Every RLS policy
-- calls the rls_bypass_* functions; the SECURITY DEFINER audit routines are the
-- app role's only path to purge or re-tenant audit_logs; every share serve path
-- and share list calls share_creator_admitted (without it, every share is refused).
GRANT EXECUTE ON FUNCTION public.rls_bypass_admits(text), public.rls_bypass_enforced() TO passwd_app;
GRANT EXECUTE ON FUNCTION public.audit_log_purge(uuid, timestamptz) TO passwd_app;
GRANT EXECUTE ON PROCEDURE public.audit_log_tenant_migrate(uuid, uuid, uuid) TO passwd_app;
GRANT EXECUTE ON FUNCTION public.share_creator_admitted(uuid) TO passwd_app;
```

**Environment variables:**
- `DATABASE_URL` — app runtime connection (`NOSUPERUSER NOBYPASSRLS` role, e.g. `passwd_app`)
- `MIGRATION_DATABASE_URL` — Prisma CLI connection (SUPERUSER role, e.g. `passwd_user`)
- `OUTBOX_WORKER_DATABASE_URL` — audit outbox worker connection (least-privilege role, e.g. `passwd_outbox_worker`). Set the worker role password with `scripts/set-outbox-worker-password.sh`.
- `AUDIT_ANCHOR_PUBLISHER_DATABASE_URL` — audit-anchor publisher connection (`passwd_anchor_publisher`). On RDS the role's password is set by `scripts/bootstrap-rds-roles.mjs` from `PASSWD_ANCHOR_PUBLISHER_PASSWORD`.
- `AUDIT_CHAIN_VERIFY_DATABASE_URL` — audit-chain verify worker connection (`passwd_audit_chain_verifier`; required in production, no `DATABASE_URL` fallback). On RDS the role's password is set by `scripts/bootstrap-rds-roles.mjs` from `PASSWD_AUDIT_CHAIN_VERIFIER_PASSWORD`; on compose, by `infra/postgres/initdb/05-create-audit-chain-verifier-role.sql` from the same variable (unset, the role is `NOLOGIN`), or later with `scripts/set-audit-chain-verifier-password.sh` plus `ALTER ROLE passwd_audit_chain_verifier WITH LOGIN`.

The Docker Compose dev setup enforces the same role separation: the `app` service connects as `passwd_app` (NOSUPERUSER, NOBYPASSRLS) while the `migrate` service connects as `passwd_user` (SUPERUSER). RLS is enforced in all environments.

**Existing dev volumes.** `npm run db:migrate` retires `passwd_dcr_cleanup_worker`
on its own. `passwd_anchor_publisher`, though, is `NOLOGIN` on a volume created
before `infra/postgres/initdb/02-create-app-role.sql` gained it (the migration
that created it there makes it `NOLOGIN`), and on any volume initialised without
`PASSWD_ANCHOR_PUBLISHER_PASSWORD` set — the initdb no longer falls back to a
published password — while the grant audit expects `LOGIN`. Set
`PASSWD_ANCHOR_PUBLISHER_PASSWORD` in `.env` to the password your
`AUDIT_ANCHOR_PUBLISHER_DATABASE_URL` carries. Check with
`docker compose exec -T db psql -U passwd_user -d passwd_sso -Atc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'passwd_anchor_publisher'"`;
if it prints `f`, give it `LOGIN` and set the password:

```bash
# Recreate db so it carries .env's current value; the volume is kept. Compose,
# not the shell, reads .env (it is not shell syntax, and init:env quotes values).
docker compose up -d db
docker compose exec -T db sh -c '
  [ -n "$PASSWD_ANCHOR_PUBLISHER_PASSWORD" ] || { echo "PASSWD_ANCHOR_PUBLISHER_PASSWORD is not set in the db container" >&2; exit 1; }
  printf "%s\n%s\n" "$PASSWD_ANCHOR_PUBLISHER_PASSWORD" "$PASSWD_ANCHOR_PUBLISHER_PASSWORD" \
    | psql -X -v ON_ERROR_STOP=1 -U passwd_user -d passwd_sso -q \
        -c "SET password_encryption = '\''scram-sha-256'\''; SET log_statement = '\''none'\''; SET log_min_error_statement = '\''panic'\''; SET log_min_duration_statement = -1; SET log_min_duration_sample = -1; SET log_transaction_sample_rate = 0; SET debug_print_parse = off; SET debug_print_rewritten = off; SET debug_print_plan = off; SET pg_stat_statements.track_utility = off" \
        -c "\password passwd_anchor_publisher" \
        -c "ALTER ROLE passwd_anchor_publisher WITH LOGIN"'
```

`LOGIN` comes last, after the guard and the password: an unset variable stops the
procedure with the role unchanged. `\password` sends a verifier computed client-side, never the password. It reads
the two lines from stdin only because `exec -T` gives psql no terminal — with one
it would prompt instead, which is why `scripts/set-*-password.sh` do not use it.
The value comes from the `db` container's environment (as for Jackson below), and
`printf` is a shell builtin, so it reaches no process argument list.

**Existing self-hosted volumes: the anchor publisher's published password.**
Until this release, `docker-compose.yml` never forwarded
`PASSWD_ANCHOR_PUBLISHER_PASSWORD` to `db`, so every volume initialised since
`02-create-app-role.sql` gained the role has `passwd_anchor_publisher` as a
`LOGIN` role whose password, `passwd_anchor_publisher_pass`, is in this
repository — usable by any process on the compose network. On every such
deployment, once:

- if you run the publisher, rotate it: `scripts/set-audit-anchor-publisher-password.sh
  < <(printf '%s' "$NEW_PASSWORD")`, then put the same value in
  `PASSWD_ANCHOR_PUBLISHER_PASSWORD` and `AUDIT_ANCHOR_PUBLISHER_DATABASE_URL` in
  `.env`;
- if you do not, `ALTER ROLE passwd_anchor_publisher NOLOGIN` — the grant audit
  then reports `rolcanlogin` against its manifest, which expects `LOGIN`.

Check over a password path — the local socket and loopback are `trust` in the
`postgres` image, so only `-h db` tests the password:
`docker compose exec -T -e PGPASSWORD=passwd_anchor_publisher_pass db psql -h db -U passwd_anchor_publisher -d passwd_sso -c 'select 1'`
must fail with `password authentication failed` (rotated) or `not permitted to
log in` (`NOLOGIN`).

**Role passwords must be ASCII.** `scripts/bootstrap-rds-roles.mjs` and
`scripts/set-*-password.sh` compute the SCRAM verifier themselves, without the
SASLprep normalisation the server and node-postgres apply (it is the identity for
ASCII), so they refuse any other character. A value that worked before but is not
ASCII must be rotated to one that is, e.g. `openssl rand -hex 32`.

> **⚠️ Breaking change for existing dev environments**: After upgrading, run `docker compose down -v && docker compose up` to recreate the database with the new `passwd_app` role. The initdb scripts only run on first initialization (empty volume).

### Jackson runs as its own role (`jackson_user`) since v0.4.57

Jackson used to connect to the `jackson` database as the bootstrap superuser
(`passwd_user`). It now connects as `jackson_user` — NOSUPERUSER, NOBYPASSRLS,
owner of the `jackson` database only, and without `CONNECT` on `passwd_sso`.

`jackson_user` is created by `infra/postgres/initdb/01-create-jackson-db.sql`,
and **initdb runs only against an empty data directory**. On a volume
initialized before this change the role does not exist, so after upgrading,
Jackson fails to connect — every second, forever:

```
error connecting to engine: sql, type: postgres db: error:
password authentication failed for user "jackson_user"
```

PostgreSQL returns *authentication failed* for a role that does not exist at all
(it does not confirm which names are valid), so this reads as a wrong password.
Confirm which it is before changing anything:

```bash
docker compose exec db psql -U passwd_user -d postgres \
  -Atc "SELECT count(*) FROM pg_roles WHERE rolname = 'jackson_user'"
```

Both counts need an answer, because the error message does not distinguish them:

- `0` — the role was never created. Repair below.
- `1` — the role exists but Jackson still cannot authenticate, so its password or
  its `LOGIN` attribute is out of sync. This is not hypothetical:
  `01-create-jackson-db.sql` creates the role **NOLOGIN** when
  `PASSWD_JACKSON_PASSWORD` was unset at first boot. The same repair below
  covers it — it converges the role rather than only creating it.

Jackson keeps its HTTP port open while it retries, so it accepts TCP connections
and never answers. Docker's own health check does bound this (`timeout: 10s`), so
the container goes `unhealthy` after roughly `start_period` + `retries` ×
`interval`, and a fresh `docker compose up` aborts with `dependency failed to
start … is unhealthy` because `app` gates on `service_healthy`. An *external*
probe without a timeout is the one that hangs instead of failing — check
`docker compose ps jackson` first.

#### Repair (data-preserving, operator-only)

> **Takes `ACCESS EXCLUSIVE` locks on the Jackson tables.** Stop Jackson first;
> a live writer will block or fail. Run it in a maintenance window.

Ownership must move along with the role: the tables inside the `jackson`
database are still owned by `passwd_user`, and creating the role alone leaves
Jackson unable to write to them. `REASSIGN OWNED BY` cannot be used —
PostgreSQL refuses to reassign objects owned by the bootstrap superuser.

```bash
docker compose stop jackson

# Record the SAML connection count. The repair must not change it.
# to_regclass keeps this from erroring on a volume where Jackson never ran its
# schema bootstrap — which is exactly the NOLOGIN case above.
docker compose exec -T db psql -U passwd_user -d jackson -Atc \
  "SELECT CASE WHEN to_regclass('public.jackson_store') IS NULL
               THEN -1 ELSE (SELECT count(*) FROM jackson_store) END"   # call this N
```

`N = -1` means Jackson has never connected, so there is no schema and nothing to
preserve: skip verify checks 2 and 3 below, and expect check 1 to be trivially
satisfied because the database is empty. `N = 0` — tables exist but hold no
connections — is also legitimate; check 3 still applies.

Step 1 — converge the role. No `PASSWORD` clause here: `log_min_error_statement`
defaults to `error`, so a statement that fails is written to the server log in
full, and under `log_statement=ddl` every DDL statement is logged whether it
fails or not. Either way the cleartext would land in the `db` container's log.

```bash
docker compose exec -T db psql -U passwd_user -d postgres -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'jackson_user') THEN
    CREATE ROLE jackson_user;
  END IF;
END $$;

-- Report what we are about to converge, so a role that was hand-repaired into
-- something privileged is visible rather than silently demoted.
SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
  FROM pg_roles WHERE rolname = 'jackson_user';

-- Unconditional, so a role that already exists is converged rather than left
-- as-is. This CLEARS the attributes above; it is the repair, not a check.
ALTER ROLE jackson_user WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

-- Memberships are what ALTER ROLE does NOT touch, and they are the escalation
-- that survives it: `GRANT postgres TO jackson_user` is the usual "just make it
-- work" hand-repair, and it leaves a NOSUPERUSER role one `SET ROLE` away from
-- superuser — on the same cluster as passwd_sso. Step 3 hands this role
-- ownership of a whole database, so refuse here rather than converge silently.
DO $$
DECLARE granted text;
BEGIN
  SELECT string_agg(g.rolname, ', ') INTO granted
    FROM pg_auth_members m
    JOIN pg_roles g ON g.oid = m.roleid
    JOIN pg_roles c ON c.oid = m.member
   WHERE c.rolname = 'jackson_user';
  IF granted IS NOT NULL THEN
    RAISE EXCEPTION 'jackson_user is a member of: % — revoke these before granting it database ownership', granted;
  END IF;
END $$;
SQL
```

If that raises, revoke each membership (`REVOKE <role> FROM jackson_user`) and
re-run Step 1. Do not skip ahead: Steps 2 and 3 are separate `psql` invocations,
so an exception here aborts only Step 1 — nothing stops you pasting the rest.
Verify check 0 below re-asserts it immediately before the ownership transfer.

Step 2 — set the password. `\password` computes the SCRAM-SHA-256 verifier
client-side, so the cleartext never reaches the server or its log. The value is
read from the `db` container's own environment and piped on stdin, so it reaches
neither the host's shell history nor any process argument list.

```bash
docker compose exec -T db sh -c '
  [ -n "$PASSWD_JACKSON_PASSWORD" ] || { echo "PASSWD_JACKSON_PASSWORD is not set in the db container" >&2; exit 1; }
  printf "%s\n%s\n" "$PASSWD_JACKSON_PASSWORD" "$PASSWD_JACKSON_PASSWORD" \
    | psql -X -v ON_ERROR_STOP=1 -U passwd_user -d postgres -q \
        -c "SET password_encryption = '\''scram-sha-256'\''; SET log_statement = '\''none'\''; SET log_min_error_statement = '\''panic'\''; SET log_min_duration_statement = -1; SET log_min_duration_sample = -1; SET log_transaction_sample_rate = 0; SET debug_print_parse = off; SET debug_print_rewritten = off; SET debug_print_plan = off; SET pg_stat_statements.track_utility = off" \
        -c "\password jackson_user"'
```

The SETs are not decoration. `\password` hashes with the session's
`password_encryption`, and an `md5` hash works as the password itself under md5
authentication, hence the first. It then issues `ALTER USER ... PASSWORD
'SCRAM-SHA-256$4096:...'`, which is DDL — so under `log_statement=ddl` or `all`
the **verifier** is written to the `db` container log, which this stack retains at
20 MB × 5, and a refused one is logged under the default
`log_min_error_statement=error`, and duration or sampled logging, the debug_print_*
parse trees and `pg_stat_statements` record it too; the rest of the SETs (the list
in `scripts/lib/statement-text-settings.mjs`) keep it out. If that log has been
exported anywhere, rotate `PASSWD_JACKSON_PASSWORD`.

**What a logged verifier exposes.** Not the password. It allows an offline guess
against at least 4096 PBKDF2 iterations of it — slow against a generated secret
(`openssl rand -hex 32`). And because it holds both StoredKey and ServerKey,
whoever has it can pose as the server to a client that does not authenticate the
server (no `sslmode=verify-full`, no `channel_binding=require`), take ClientKey
from one exchange, and log in. The app on AWS connects with `verify-full`;
operator `psql` sessions and a self-hosted network without TLS do not — rotate
after a verifier leaks there.

Step 3 — move ownership, then restart Jackson.

```bash
docker compose exec -T db psql -U passwd_user -d jackson -v ON_ERROR_STOP=1 <<'SQL'
-- Check 0, adjacent to the operation it guards. Step 1's identical assertion is
-- in a different psql invocation, so on its own it cannot stop this statement.
DO $$
DECLARE granted text;
BEGIN
  SELECT string_agg(g.rolname, ', ') INTO granted
    FROM pg_auth_members m
    JOIN pg_roles g ON g.oid = m.roleid
    JOIN pg_roles c ON c.oid = m.member
   WHERE c.rolname = 'jackson_user';
  IF granted IS NOT NULL THEN
    RAISE EXCEPTION 'jackson_user is a member of: % — refusing to grant it database ownership', granted;
  END IF;
END $$;

DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I OWNER TO jackson_user', r.tablename);
  END LOOP;
  FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER SEQUENCE public.%I OWNER TO jackson_user', r.sequencename);
  END LOOP;
  FOR r IN SELECT table_name FROM information_schema.views WHERE table_schema = 'public' LOOP
    EXECUTE format('ALTER VIEW public.%I OWNER TO jackson_user', r.table_name);
  END LOOP;
END;
$$;

ALTER DATABASE jackson OWNER TO jackson_user;
SQL

docker compose start jackson
```

`ALTER DATABASE ... OWNER` also carries the `public` schema, because that schema
is owned by `pg_database_owner` — no separate `ALTER SCHEMA` is needed.

#### Verify

Every check below has to be able to fail for the reason it claims, so run all
four. Note `-h db` and not `-h 127.0.0.1`: the `postgres` image's generated
`pg_hba.conf` puts `host all all 127.0.0.1/32 trust` above the scram rule, so a
loopback connection from inside the container succeeds with **any** password and
proves nothing about authentication. `-h db` takes the same bridge-network path
Jackson itself uses.

```bash
# 1. Ownership transfer is complete. One query over pg_class, so the assertion
#    and the repair loop share a member set — tables, partitions, sequences,
#    views, materialized views and foreign tables.
docker compose exec -T db psql -U passwd_user -d jackson -Atc "
  SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r','p','S','v','m','f')
     AND pg_get_userbyid(c.relowner) <> 'jackson_user'"
# expected: 0
#   Note this is 0 on an empty database too (N = -1 above), where it proves
#   nothing — check 3 is what tells you the repair worked in that case.

# 2. No SAML connection was lost.
docker compose exec -T db psql -U passwd_user -d jackson -Atc "SELECT count(*) FROM jackson_store"
# expected: N, the count recorded before the repair

# 3. jackson_user can authenticate and read its own database.
docker compose exec -T db sh -c \
  'PGPASSWORD="$PASSWD_JACKSON_PASSWORD" psql -h db -U jackson_user -d jackson -Atc "SELECT count(*) FROM jackson_store"'
# expected: N

# 4. jackson_user cannot reach passwd_sso — the point of the split role
#    (migration 20260611011121 revoked the PUBLIC CONNECT default).
docker compose exec -T db sh -c \
  'PGPASSWORD="$PASSWD_JACKSON_PASSWORD" psql -h db -U jackson_user -d passwd_sso -Atc "SELECT 1"'
# expected: FATAL: permission denied for database "passwd_sso"
#   NOT "password authentication failed" — that would mean check 3 should have
#   failed too, and this denial says nothing about the CONNECT privilege.
```

If check 3 fails with `password authentication failed` while checks 1 and 2 pass,
`$PASSWD_JACKSON_PASSWORD` has a trailing CR or is whitespace-only: `\password`
strips the line ending before hashing and still exits 0, so Step 2 set something
other than the value the `jackson` service uses. Fix the variable and re-run
Step 2.

Then confirm Jackson itself recovered — the checks above all pass with Jackson
stopped:

```bash
docker compose ps jackson                        # expected: healthy
docker compose logs --since 2m jackson | grep -c "error connecting to engine"
# expected: 0
```

If `N` was `0` on entry, check 2 is vacuous — there was nothing to preserve, and
the destructive path below is simpler.

The destructive alternative — drop and recreate the `jackson` database with
`OWNER jackson_user` — is faster but loses every stored SAML connection, which
must then be re-imported. Both paths are in
`docs/archive/review/security-audit-remediation-manual-test.md`.

### Applying the container log caps

`docker-compose.yml` bounds every service's log at `max-size: 20m` / `max-file: 5`.
The setting is part of a container's config, so it takes effect only when the
container is **recreated** — `docker compose restart` and `docker compose start`
leave an existing container on the unbounded default.

Run it with **the same `-f` set the stack was deployed with**. A bare
`docker compose up -d` resolves only `docker-compose.yml`, so on the production
topology (`-f docker-compose.yml -f docker-compose.workers.yml`, see
`docs/setup/docker/en.md`) it has no definition for the four workers and cannot
recreate them — they keep the unbounded config while `docker compose ps` still
lists them, and re-running the bare command changes nothing.

```bash
# dev (base + override is the default):
docker compose up -d
# production topology:
docker compose -f docker-compose.yml -f docker-compose.workers.yml up -d

docker inspect -f '{{.Name}} {{.HostConfig.LogConfig.Type}} {{.HostConfig.LogConfig.Config}}' \
  $(docker compose ps -aq)
# expected: json-file map[max-file:5 max-size:20m] for every container
# map[] means the cap is not in force for that container — recreate it with the
# -f set that defines it
```

`ps -aq`, not `ps -q`: a stopped container — `jackson`, if you are here straight
from the repair above — is absent from `-q` and its stale config goes
unreported. Confirm the list is non-empty first; with no containers,
`docker inspect` succeeds having examined nothing. Under
`docker-compose.logging.yml` the `app` container correctly reports the `fluentd`
driver with no `max-size` — that overlay ships its log off-host instead.
