################################################################################
# ECS Cluster
################################################################################

resource "aws_ecs_cluster" "main" {
  name = "${local.name_prefix}-cluster"

  # Container Insights publishes per-service RunningTaskCount to CloudWatch,
  # which the worker-liveness alarms (monitoring.tf) depend on to detect a
  # crashed/stuck background worker. Also addresses the M5 observability gap.
  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  # ECS Exec session logging off, explicitly. The bootstrap's operator shell
  # in the migrate task handles role passwords (README "Creating the DB roles
  # on RDS"), and a session transcript in CloudWatch or S3 would keep them. The
  # remaining audit of an exec session is CloudTrail's ExecuteCommand event,
  # alarmed in monitoring.tf (needs a trail logging management events).
  configuration {
    execute_command_configuration {
      logging = "NONE"
    }
  }

  tags = local.tags
}

################################################################################
# App Task Definition
################################################################################

resource "aws_ecs_task_definition" "app" {
  family                   = "${local.name_prefix}-app"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered. Terraform's default is to deregister
  # the revision it replaces, and scripts/deploy.sh replaces every task
  # definition on each run — so by the time its rollout check can fail, the
  # revision its compensating rollback targets is already INACTIVE and
  # `update-service` onto it is refused with "TaskDefinition is inactive". The
  # safety net was therefore unusable on EVERY deploy, not in some edge case.
  # Observed end to end on the first AWS bootstrap: rollback failed for three
  # services at once and the script reported MANUAL INTERVENTION REQUIRED.
  # scripts/__tests__/deploy-rollback.test.mjs stubs the aws CLI, so it asserts
  # the rollback's control flow and can never see this.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = var.app_cpu
  memory             = var.app_memory
  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  task_role_arn      = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    {
      name      = "app"
      image     = var.app_image
      essential = true
      portMappings = [{
        containerPort = 3000
        hostPort      = 3000
        protocol      = "tcp"
      }]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.app.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
      # #5/#1: trust the ALB's X-Forwarded-For so the app derives the real client
      # IP instead of null (null collapses ALL users into the shared unknown-IP
      # rate-limit bucket → spurious 429s).
      #
      # Set ONLY TRUST_PROXY_HEADERS=true; do NOT put the VPC CIDR in
      # TRUSTED_PROXIES. The ALB APPENDS the connection source IP it observed to
      # any client-supplied XFF (it does not replace it). With the VPC trusted, a
      # VPC-internal attacker sending `XFF: <spoof>` would have the ALB append the
      # observed source; rightmost-untrusted would then strip that trusted-VPC hop
      # and return the SPOOFED leftmost value. With TRUSTED_PROXIES unset
      # (loopback only), the rightmost hop the ALB observed (the real client, or
      # the attacker's own IP — never someone else's) is returned. The ALB is set
      # to xff_header_processing_mode = "append" in alb.tf to pin this behavior.
      environment = concat(
        [
          { name = "TRUST_PROXY_HEADERS", value = "true" },
          # Bind every interface. The Dockerfile sets ENV HOSTNAME=0.0.0.0, but
          # ECS overwrites HOSTNAME at runtime with the container's own hostname,
          # and the Next.js standalone server binds to whatever HOSTNAME names —
          # so it listened on the task ENI address ONLY. The startup banner shows
          # it: "Local: http://ip-10-10-10-36...:3000", not 0.0.0.0.
          #
          # The ALB reaches the ENI address, so /api/health/ready returned 200
          # throughout and the service looked healthy; the CONTAINER health
          # check probes loopback and could therefore never connect, in any
          # revision. Tasks were killed for failing it while serving traffic
          # correctly. Setting it here wins because task-definition environment
          # overrides the image's ENV.
          { name = "HOSTNAME", value = "0.0.0.0" },
          # The issuer of every Jackson provider: Jackson's EXTERNAL_URL, which
          # the jackson secret holds as https://<jackson_domain>. Without it the
          # app refuses Jackson credentials at boot instead of registering no
          # provider; with empty AUTH_JACKSON_ID/SECRET it is unused.
          { name = "JACKSON_URL", value = "https://${var.jackson_domain}" },
        ],
        # Required as "strict" once two or more SSO providers are configured;
        # the app refuses to start otherwise. Left unset by default so that an
        # upgrade binds the existing tenant claims before strict is turned on
        # (README: SSO tenant claim binding upgrade).
        var.auth_claim_binding != "" ? [
          { name = "AUTH_CLAIM_BINDING", value = var.auth_claim_binding },
        ] : [],
        # Production env validation (src/lib/env-schema.ts) REFUSES to boot
        # without external audit anchoring enabled and a destination named.
        # These were absent, so every app task crash-looped on "Invalid
        # environment variables" — found only by reading the task logs after
        # the first successful rollout. The signing key and tag secret are the
        # publisher's alone (its own task below); the app neither reads nor
        # receives them.
        var.enable_s3_audit_anchors ? [
          { name = "AUDIT_ANCHOR_PUBLISHER_ENABLED", value = "true" },
          { name = "AUDIT_ANCHOR_DESTINATION_S3_BUCKET", value = aws_s3_bucket.audit_anchors[0].id },
        ] : [],
        # Magic-link sign-in. auth.config.ts registers the Nodemailer provider
        # only when EMAIL_PROVIDER is set, and env-schema.ts additionally
        # requires SMTP_HOST in production for EMAIL_PROVIDER=smtp — none of
        # which any task definition passed, so email sign-in was unreachable on
        # AWS however the secrets were populated.
        var.smtp_host != "" ? [
          { name = "EMAIL_PROVIDER", value = "smtp" },
          { name = "EMAIL_FROM", value = var.email_from },
          { name = "SMTP_HOST", value = var.smtp_host },
          { name = "SMTP_PORT", value = tostring(var.smtp_port) },
        ] : [],
        # BLOB_BACKEND=s3 and the bucket, when attachments_blob_backend is s3;
        # nothing on the db default. The retention-gc worker gets the same list.
        local.attachment_blob_env,
      )
      secrets = concat(
        [
          { name = "DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:DATABASE_URL::" },
          { name = "AUTH_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_URL::" },
          { name = "AUTH_SECRET", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_SECRET::" },
          { name = "AUTH_JACKSON_ID", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_JACKSON_ID::" },
          { name = "AUTH_JACKSON_SECRET", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_JACKSON_SECRET::" },
          { name = "SHARE_MASTER_KEY", valueFrom = "${aws_secretsmanager_secret.app.arn}:SHARE_MASTER_KEY::" },
          # #3: dedicated session-token HMAC key — required in production so the DB
          # session lookup HMAC is decoupled from SHARE_MASTER_KEY rotation.
          { name = "SESSION_TOKEN_HMAC_KEY", valueFrom = "${aws_secretsmanager_secret.app.arn}:SESSION_TOKEN_HMAC_KEY::" },
          { name = "REDIS_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:REDIS_URL::" },
          # Also required in production by env-schema.ts — see the environment
          # block above for how it came to be missing.
          { name = "VERIFIER_PEPPER_KEY", valueFrom = "${aws_secretsmanager_secret.app.arn}:VERIFIER_PEPPER_KEY::" },
        ],
        # Credentials stay in Secrets Manager rather than task environment. The
        # app sends AUTH only when both are non-empty, so an unauthenticated
        # relay is expressed by writing empty strings, not by omitting the keys
        # (ECS fails the task launch on a missing JSON key).
        var.smtp_host != "" && var.smtp_auth_enabled ? [
          { name = "SMTP_USER", valueFrom = "${aws_secretsmanager_secret.app.arn}:SMTP_USER::" },
          { name = "SMTP_PASS", valueFrom = "${aws_secretsmanager_secret.app.arn}:SMTP_PASS::" },
        ] : [],
        # Conditional, because passing these is what DISABLES magic-link and
        # passkey sign-in: the sign-in page computes hasSso = hasGoogle ||
        # hasSaml and renders the email/passkey options only when hasSso is
        # false. The two are alternatives in the UI, not additions.
        var.enable_google_auth ? [
          { name = "AUTH_GOOGLE_ID", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_GOOGLE_ID::" },
          { name = "AUTH_GOOGLE_SECRET", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_GOOGLE_SECRET::" },
        ] : [],
        # Further Jackson connections beyond AUTH_JACKSON_ID/SECRET, each with
        # that connection's own client credentials. A secret: it holds them.
        var.enable_jackson_connections ? [
          { name = "AUTH_JACKSON_CONNECTIONS", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUTH_JACKSON_CONNECTIONS::" },
        ] : []
      )
      # Exit EXPLICITLY on both paths. The previous probe armed a bare
      # setTimeout(..., 5000) as its abort timer and never cleared it, so on
      # SUCCESS the process sat idle until that timer fired — every probe cost a
      # guaranteed ~5s of a 10s timeout budget (measured in this image: capped at
      # 4s it is killed, at 10s it passes). On a 0.5 vCPU task spawning a fresh
      # node every 30s alongside the Next.js server, the remaining margin is not
      # enough and the probe times out.
      #
      # AbortSignal.timeout's timer is unref'd, so it does not hold the loop
      # open; the body is consumed so no undici stream is left dangling; and
      # 127.0.0.1 skips DNS (localhost resolves ::1 first in this image, which
      # only works because fetch falls back).
      healthCheck = {
        command     = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:3000/api/health/live',{signal:AbortSignal.timeout(4000)}).then(async r=>{await r.arrayBuffer();process.exit(r.ok?0:1)},()=>process.exit(1))\""]
        interval    = 30
        timeout     = 10
        retries     = 3
        startPeriod = 60
      }
    }
  ])
  tags = local.tags

  # Preconditions 1 and 2 of the retention-gc task definition, repeated: the
  # app reads the same BLOB_BACKEND.
  lifecycle {
    precondition {
      condition     = local.attachment_backend_bucket_ready
      error_message = "attachments_blob_backend = \"s3\" needs enable_s3_attachments = true and attachments_blob_backend_empty_db_ack = true (run the retention-gc worker with --count-db-blobs first and see db_stored 0; docs/operations/deployment.md \"Orphan attachment sweep on AWS\")."
    }
    precondition {
      condition     = local.attachment_backend_sse_ready
      error_message = "attachments_blob_backend = \"s3\" needs SSE-S3: set s3_kms_key_arn = \"\" (no task role holds KMS permissions for a CMK)."
    }
  }
}

################################################################################
# Jackson Task Definition
################################################################################

resource "aws_ecs_task_definition" "jackson" {
  family                   = "${local.name_prefix}-jackson"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered. Terraform's default is to deregister
  # the revision it replaces, and scripts/deploy.sh replaces every task
  # definition on each run — so by the time its rollout check can fail, the
  # revision its compensating rollback targets is already INACTIVE and
  # `update-service` onto it is refused with "TaskDefinition is inactive". The
  # safety net was therefore unusable on EVERY deploy, not in some edge case.
  # Observed end to end on the first AWS bootstrap: rollback failed for three
  # services at once and the script reported MANUAL INTERVENTION REQUIRED.
  # scripts/__tests__/deploy-rollback.test.mjs stubs the aws CLI, so it asserts
  # the rollback's control flow and can never see this.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = var.jackson_cpu
  memory             = var.jackson_memory
  execution_role_arn = aws_iam_role.ecs_task_execution.arn

  container_definitions = jsonencode([
    {
      name      = "jackson"
      image     = var.jackson_image
      essential = true
      portMappings = [{
        containerPort = 5225
        hostPort      = 5225
        protocol      = "tcp"
      }]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.jackson.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
      secrets = [
        { name = "JACKSON_API_KEYS", valueFrom = "${aws_secretsmanager_secret.jackson.arn}:JACKSON_API_KEYS::" },
        { name = "DB_URL", valueFrom = "${aws_secretsmanager_secret.jackson.arn}:DB_URL::" },
        { name = "NEXTAUTH_URL", valueFrom = "${aws_secretsmanager_secret.jackson.arn}:NEXTAUTH_URL::" },
        { name = "EXTERNAL_URL", valueFrom = "${aws_secretsmanager_secret.jackson.arn}:EXTERNAL_URL::" },
        { name = "NEXTAUTH_SECRET", valueFrom = "${aws_secretsmanager_secret.jackson.arn}:NEXTAUTH_SECRET::" },
      ]
      environment = [
        { name = "DB_ENGINE", value = "sql" },
        { name = "DB_TYPE", value = "postgres" },
        { name = "NEXTAUTH_ACL", value = "*" },
        # Jackson's default, pinned: with true an IdP can override the
        # id_token's nonce and `requested` fields, which the app's SAML
        # connection binding relies on.
        { name = "FLATTEN_RAW_CLAIMS", value = "false" },
      ]
    }
  ])
  tags = local.tags
}

################################################################################
# Migrate Task Definition (one-off, run via ECS RunTask before app deploy)
################################################################################

resource "aws_ecs_task_definition" "migrate" {
  family                   = "${local.name_prefix}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered. Terraform's default is to deregister
  # the revision it replaces, and scripts/deploy.sh replaces every task
  # definition on each run — so by the time its rollout check can fail, the
  # revision its compensating rollback targets is already INACTIVE and
  # `update-service` onto it is refused with "TaskDefinition is inactive". The
  # safety net was therefore unusable on EVERY deploy, not in some edge case.
  # Observed end to end on the first AWS bootstrap: rollback failed for three
  # services at once and the script reported MANUAL INTERVENTION REQUIRED.
  # scripts/__tests__/deploy-rollback.test.mjs stubs the aws CLI, so it asserts
  # the rollback's control flow and can never see this.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = 256
  memory             = 512
  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  # DEDICATED migrate task role carrying the ssmmessages:* actions ECS Exec needs
  # (iam.tf). Kept SEPARATE from the app/worker task role so long-lived tasks are
  # not exec-able (least privilege). During bootstrap this task is launched with
  # --enable-execute-command to create the least-privilege DB roles on RDS (the
  # only host that can reach 5432) — see README "Creating the DB roles on RDS".
  task_role_arn = aws_iam_role.ecs_migrate_task.arn

  container_definitions = jsonencode([
    {
      name      = "migrate"
      image     = var.app_image
      essential = true
      # Preflight, migrate, then AUDIT the resulting DB grants in the same task.
      # The preflight runs FIRST: it refuses, before any migration is applied, a
      # pending RLS-enforce migration the operator has not attested
      # (RLS_ENFORCE_ATTESTED, forwarded by deploy.sh and never defaulted here).
      # The audit
      # needs a SUPERUSER connection and the RDS SG admits only the ECS SG, so
      # this task is the sole place it can run — and running it here means a
      # migration that granted more than db-grants-manifest.json sanctions fails
      # the task, which aborts deploy.sh BEFORE any service is advanced.
      # `set -e` via sh -c so a non-zero audit propagates as the task exit code.
      command = [
        "sh", "-c",
        "set -e; node scripts/rls-enforce-preflight.mjs; node node_modules/prisma/build/index.js migrate deploy; node scripts/audit-db-grants.mjs"
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.app.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "migrate"
        }
      }
      # prisma migrate deploy runs DDL → needs the SUPERUSER MIGRATION_DATABASE_URL
      # (prisma.config.ts prefers it over the NOSUPERUSER app DATABASE_URL).
      secrets = [
        { name = "MIGRATION_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:MIGRATION_DATABASE_URL::" },
        { name = "DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:DATABASE_URL::" },
      ]
    }
  ])
  tags = local.tags
}

################################################################################
# ECS Services
################################################################################

resource "aws_ecs_service" "app" {
  name            = "${local.name_prefix}-app"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.app.arn
  desired_count   = var.app_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.ecs.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = "app"
    container_port   = 3000
  }

  # Circuit breaker: if the new revision fails to reach steady state (crash-loop
  # or failing health check), ECS aborts and rolls back to the last good revision
  # instead of hanging. scripts/deploy.sh then reads the PRIMARY deployment's
  # rolloutState — a FAILED state (post-rollback) fails the deploy loudly rather
  # than reporting a phantom success.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Terraform manages the TASK DEFINITION; the SERVICE's running revision is
  # advanced by scripts/deploy.sh AFTER it runs the migration (migration-first
  # ordering — see docs/operations/deployment.md). ignore_changes keeps a
  # `terraform apply` from updating the service to a new task-def before the
  # migration has run.
  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_lb_listener.https]
  tags       = local.tags
}

resource "aws_ecs_service" "jackson" {
  name            = "${local.name_prefix}-jackson"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.jackson.arn
  desired_count   = var.jackson_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.ecs.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.jackson.arn
    container_name   = "jackson"
    container_port   = 5225
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [task_definition]
  }

  depends_on = [aws_lb_listener.https]
  tags       = local.tags
}

################################################################################
# Background workers (audit-outbox drain + retention GC)
################################################################################
#
# Both run the SAME app image (node dist/<worker>.js) as long-lived,
# non-request-serving Fargate services. Each connects via its own least-privilege
# DB URL (a JSON key in the app Secrets Manager secret, injected out-of-band —
# see secrets.tf / scripts/put-terraform-secrets.sh):
#   - OUTBOX_WORKER_DATABASE_URL   → passwd_outbox_worker role
#   - RETENTION_GC_DATABASE_URL    → passwd_retention_gc_worker role
#
# Without these services: audit events stay PENDING in audit_outbox (never reach
# audit_logs — compliance gap) and nothing is ever purged (retention / deletion
# guarantees fail). Monitoring alarms are defined in monitoring.tf.

# audit-outbox-worker task
resource "aws_ecs_task_definition" "audit_outbox_worker" {
  family                   = "${local.name_prefix}-audit-outbox-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered. Terraform's default is to deregister
  # the revision it replaces, and scripts/deploy.sh replaces every task
  # definition on each run — so by the time its rollout check can fail, the
  # revision its compensating rollback targets is already INACTIVE and
  # `update-service` onto it is refused with "TaskDefinition is inactive". The
  # safety net was therefore unusable on EVERY deploy, not in some edge case.
  # Observed end to end on the first AWS bootstrap: rollback failed for three
  # services at once and the script reported MANUAL INTERVENTION REQUIRED.
  # scripts/__tests__/deploy-rollback.test.mjs stubs the aws CLI, so it asserts
  # the rollback's control flow and can never see this.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = var.worker_cpu
  memory             = var.worker_memory
  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  # No task_role_arn, as for the verify worker: the outbox worker calls no AWS
  # API with the task's identity (its webhook, SIEM and S3-compatible
  # deliveries carry each destination's own configured credentials), and
  # without a role the task has no credentials to misuse. It ran as ecs_task
  # before #1020 and so held the attachment bucket rights only the app uses.

  container_definitions = jsonencode([
    {
      name      = "audit-outbox-worker"
      image     = var.app_image
      essential = true
      command   = ["node", "dist/audit-outbox-worker.js"]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.audit_outbox_worker.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
      # Least-privilege: connect ONLY via the scoped worker role. No broad
      # DATABASE_URL is injected (the worker schema uses OUTBOX_WORKER_DATABASE_URL).
      secrets = [
        { name = "OUTBOX_WORKER_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:OUTBOX_WORKER_DATABASE_URL::" },
      ]
    }
  ])
  tags = local.tags
}

# retention-gc-worker task
resource "aws_ecs_task_definition" "retention_gc_worker" {
  family                   = "${local.name_prefix}-retention-gc-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered. Terraform's default is to deregister
  # the revision it replaces, and scripts/deploy.sh replaces every task
  # definition on each run — so by the time its rollout check can fail, the
  # revision its compensating rollback targets is already INACTIVE and
  # `update-service` onto it is refused with "TaskDefinition is inactive". The
  # safety net was therefore unusable on EVERY deploy, not in some edge case.
  # Observed end to end on the first AWS bootstrap: rollback failed for three
  # services at once and the script reported MANUAL INTERVENTION REQUIRED.
  # scripts/__tests__/deploy-rollback.test.mjs stubs the aws CLI, so it asserts
  # the rollback's control flow and can never see this.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = var.worker_cpu
  memory             = var.worker_memory
  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  # Its own role (iam.tf): the bucket rights the orphan sweep needs, and none of
  # them when attachments_blob_backend is db.
  task_role_arn = aws_iam_role.ecs_retention_gc_task.arn

  container_definitions = jsonencode([
    merge({
      name      = "retention-gc-worker"
      image     = var.app_image
      essential = true
      command   = ["node", "dist/retention-gc-worker.js"]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.retention_gc_worker.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
      # DEPLOYMENT_ID only while the sweep runs: the worker refuses a mode other
      # than off without it, and deletes only in a bucket whose marker holds it.
      secrets = concat(
        [
          { name = "RETENTION_GC_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:RETENTION_GC_DATABASE_URL::" },
        ],
        var.retention_gc_blob_sweep_mode != "off" ? [
          { name = "DEPLOYMENT_ID", valueFrom = "${aws_secretsmanager_secret.app.arn}:DEPLOYMENT_ID::" }
        ] : [],
      )
      # No environment key when the list is empty, so the defaults render the
      # container definition exactly as before this switch existed.
    }, length(local.retention_gc_blob_env) > 0 ? { environment = local.retention_gc_blob_env } : {})
  ])
  tags = local.tags

  lifecycle {
    # 1. s3 needs the bucket and the operator's word that the database holds
    #    no attachments (they would become unreadable).
    precondition {
      condition     = local.attachment_backend_bucket_ready
      error_message = "attachments_blob_backend = \"s3\" needs enable_s3_attachments = true and attachments_blob_backend_empty_db_ack = true (run the retention-gc worker with --count-db-blobs first and see db_stored 0; docs/operations/deployment.md \"Orphan attachment sweep on AWS\")."
    }
    # 2. No role holds KMS permissions; SSE-KMS support is a follow-up.
    precondition {
      condition     = local.attachment_backend_sse_ready
      error_message = "attachments_blob_backend = \"s3\" needs SSE-S3: set s3_kms_key_arn = \"\" (no task role holds KMS permissions for a CMK)."
    }
    # 3. The sweep only runs against an external store.
    precondition {
      condition     = var.retention_gc_blob_sweep_mode == "off" || var.attachments_blob_backend == "s3"
      error_message = "retention_gc_blob_sweep_mode other than \"off\" needs attachments_blob_backend = \"s3\"."
    }
    # 4. A floor, not the restore control: the grace only delays deletion, so
    #    a restore to a point t days back leaves objects uploaded since then
    #    deletable (grace - t) later — zero margin at t = window = grace. The
    #    control is the restore procedure in deployment.md (mode off or report
    #    until reconciled). A null grace is tested first so it reports this
    #    message rather than an evaluation error. A window above 35 days makes
    #    delete unreachable (the env schema caps the grace at 35 d).
    precondition {
      condition     = var.retention_gc_blob_sweep_mode != "delete" || (var.retention_gc_blob_orphan_grace_ms == null ? false : var.retention_gc_blob_orphan_grace_ms >= local.blob_restore_window_ms)
      error_message = "retention_gc_blob_sweep_mode = \"delete\" needs retention_gc_blob_orphan_grace_ms set to at least the database restore window (max of db_backup_retention_days and, with enable_backup, backup_retention_days) in milliseconds. A window above 35 days cannot be met: run \"report\"."
    }
  }
}

# Worker services: desired_count = var.worker_desired_count (0 during first-time
# bootstrap so no worker touches an un-migrated schema; 1 in steady state), NO
# load_balancer block (not request-serving). ECS restarts a crashed/exited task
# automatically (the service reconciles to desired_count), giving the
# "restart: unless-stopped" behavior the compose workers have.
resource "aws_ecs_service" "audit_outbox_worker" {
  name            = "${local.name_prefix}-audit-outbox-worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.audit_outbox_worker.arn
  desired_count   = var.worker_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.ecs.id]
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # Task def managed by Terraform; running revision advanced by deploy.sh after
  # migration (workers touch the migrated schema too).
  lifecycle {
    ignore_changes = [task_definition]
  }

  tags = local.tags
}

resource "aws_ecs_service" "retention_gc_worker" {
  name            = "${local.name_prefix}-retention-gc-worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.retention_gc_worker.arn
  desired_count   = var.worker_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.ecs.id]
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [task_definition]
  }

  tags = local.tags
}

################################################################################
# Audit-anchor publisher + audit-chain verify worker
################################################################################
#
# The publisher signs one manifest per cadence boundary and writes it to the
# anchors bucket (storage.tf) under its own task role (iam.tf) — the only
# principal the bucket policy lets write a manifest. The verify worker walks
# every chain-enabled tenant's audit chain hourly and logs a heartbeat
# (monitoring.tf alarms on its counts and its absence).

# audit-anchor-publisher task
resource "aws_ecs_task_definition" "audit_anchor_publisher" {
  family                   = "${local.name_prefix}-audit-anchor-publisher"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered so deploy.sh's compensating rollback
  # can target it — see the app task definition.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = var.worker_cpu
  memory             = var.worker_memory
  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  task_role_arn      = aws_iam_role.ecs_audit_anchor_publisher_task.arn

  container_definitions = jsonencode([
    {
      name      = "audit-anchor-publisher"
      image     = var.app_image
      essential = true
      command   = ["node", "dist/audit-anchor-publisher.js"]
      # The Fargate maximum. SIGTERM stops the scheduler arming and waits for an
      # in-flight run, whose transaction is bounded at 90 s; the default 30 s
      # would SIGKILL a run mid-write.
      stopTimeout = 120
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.audit_anchor_publisher.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
      environment = [
        { name = "AUDIT_ANCHOR_PUBLISHER_ENABLED", value = "true" },
        { name = "AUDIT_ANCHOR_DESTINATION_S3_BUCKET", value = aws_s3_bucket.audit_anchors[0].id },
        { name = "AUDIT_ANCHOR_DESTINATION_S3_PREFIX", value = local.audit_anchor_prefix },
        # The S3 client resolves its region from the environment and fails
        # every PUT without one; stated rather than left to the platform.
        { name = "AWS_REGION", value = var.aws_region },
      ]
      # Least-privilege DB role (passwd_anchor_publisher); production has no
      # DATABASE_URL fallback. The signing key and tag secret reach this task
      # and no other.
      secrets = [
        { name = "AUDIT_ANCHOR_PUBLISHER_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUDIT_ANCHOR_PUBLISHER_DATABASE_URL::" },
        { name = "AUDIT_ANCHOR_SIGNING_KEY", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUDIT_ANCHOR_SIGNING_KEY::" },
        { name = "AUDIT_ANCHOR_TAG_SECRET", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUDIT_ANCHOR_TAG_SECRET::" },
        { name = "DEPLOYMENT_ID", valueFrom = "${aws_secretsmanager_secret.app.arn}:DEPLOYMENT_ID::" },
      ]
    }
  ])
  tags = local.tags
}

# audit-chain-verify-worker task
resource "aws_ecs_task_definition" "audit_chain_verify_worker" {
  family                   = "${local.name_prefix}-audit-chain-verify-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"

  # Keep the PREVIOUS revision registered so deploy.sh's compensating rollback
  # can target it — see the app task definition.
  skip_destroy = true

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.task_cpu_architecture
  }
  cpu                = var.worker_cpu
  memory             = var.worker_memory
  execution_role_arn = aws_iam_role.ecs_task_execution.arn
  # No task_role_arn: the worker calls no AWS API, and without a role the task
  # has no credentials to misuse.

  container_definitions = jsonencode([
    {
      name      = "audit-chain-verify-worker"
      image     = var.app_image
      essential = true
      command   = ["node", "dist/audit-chain-verify-worker.js"]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.audit_chain_verify_worker.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
      # Connects as passwd_audit_chain_verifier (the app secret's
      # AUDIT_CHAIN_VERIFY_DATABASE_URL), which reads thirteen columns of three
      # tables and writes to none.
      secrets = [
        { name = "AUDIT_CHAIN_VERIFY_DATABASE_URL", valueFrom = "${aws_secretsmanager_secret.app.arn}:AUDIT_CHAIN_VERIFY_DATABASE_URL::" },
      ]
    }
  ])
  tags = local.tags
}

resource "aws_ecs_service" "audit_anchor_publisher" {
  name            = "${local.name_prefix}-audit-anchor-publisher"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.audit_anchor_publisher.arn
  # Never more than one: the advisory lock and the create-only write make a
  # second publisher harmless, not useful.
  desired_count = min(1, var.worker_desired_count)
  launch_type   = "FARGATE"

  # Stop the old task before starting the new one, so two publishers never run
  # across a deploy. The zero-task gap this leaves is what the down alarm's
  # window is sized past (monitoring.tf).
  deployment_maximum_percent         = 100
  deployment_minimum_healthy_percent = 0

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.ecs.id]
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [task_definition]
  }

  tags = local.tags
}

resource "aws_ecs_service" "audit_chain_verify_worker" {
  name            = "${local.name_prefix}-audit-chain-verify-worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.audit_chain_verify_worker.arn
  desired_count   = var.worker_desired_count
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.ecs.id]
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [task_definition]
  }

  tags = local.tags
}
