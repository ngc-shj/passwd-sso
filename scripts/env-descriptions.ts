import type { envObject } from "@/lib/env-schema";
import { CONNECTION_ID_PATTERN } from "@/lib/auth/jackson-providers";
import type { z } from "zod";

// T22: enumerated groups — typos become compile errors.
export const GROUPS = [
  "Application",
  "Database",
  "Auth",
  "Auth providers",
  "Vault keys",
  "WebAuthn",
  "Blob storage",
  "Email",
  "Logging",
  "Health",
  "Redis",
  "Outbox worker",
  "Retention GC worker",
  "Audit anchor publisher",
  "Audit chain verify worker",
  "Key provider",
  "DB pool",
  "Reverse proxy",
  "Public (client-inlined)",
  "Sentry",
  "Tailscale",
  "Extension trust path",
  "Break Glass",
  "iOS Universal Links",
  "Resource quotas",
  "Operational",
] as const;

export type Group = (typeof GROUPS)[number];

export type SidecarEntry = {
  group: Group;
  order: number;
  description: string;
  example?: string;
  secret?: boolean;
  /** false: init-env never offers a random value for this secret — its value
   *  is structured (e.g. JSON), so a generated key would be refused at boot. */
  generate?: false;
  scope?: "runtime" | "build" | "framework-set";
  /** When true, .env.example renders this key uncommented even if it has no
   *  Zod default and is not isAlwaysRequired — it is required for any
   *  docker-compose deployment (compose :? guard aborts startup without it). */
  requiredForCompose?: boolean;
};

export const descriptions: Record<
  keyof z.infer<typeof envObject>,
  SidecarEntry
> = {
  // ── Application ──────────────────────────────────────────────────────────

  NODE_ENV: {
    group: "Application",
    order: 1,
    description: "Runtime mode. Controls superRefine production requirements.",
    example: "development",
  },
  APP_URL: {
    group: "Application",
    order: 2,
    description:
      "Canonical base URL of this deployment (e.g. https://app.example.com).\n" +
      "Used for absolute URL construction in emails and redirects.",
    example: "http://localhost:3000",
  },
  OPENAPI_PUBLIC: {
    group: "Application",
    order: 3,
    description:
      "Expose OpenAPI spec at /api/v1/openapi.json. Default: true.\n" +
      "Set to false to restrict API spec access in production.",
    example: "true",
  },
  CSP_MODE: {
    group: "Application",
    order: 4,
    description:
      "Content Security Policy mode. 'strict' for production, 'dev' to relax\n" +
      "inline-script restrictions during development.",
    example: "strict",
  },

  // ── Database ─────────────────────────────────────────────────────────────

  DATABASE_URL: {
    group: "Database",
    order: 1,
    description:
      "PostgreSQL connection URL for the application role (passwd_app).\n" +
      "Must NOT have superuser privileges — RLS enforcement depends on this.",
    example: "postgresql://passwd_app:pass@localhost:5432/passwd_sso",
  },
  MIGRATION_DATABASE_URL: {
    group: "Database",
    order: 2,
    description:
      "Superuser PostgreSQL URL for Prisma CLI (migrate, studio).\n" +
      "Optional — falls back to DATABASE_URL if unset.",
    example: "postgresql://passwd_user:pass@localhost:5432/passwd_sso",
  },
  OUTBOX_WORKER_DATABASE_URL: {
    group: "Database",
    order: 3,
    description:
      "PostgreSQL connection URL for the audit-outbox worker role (passwd_outbox_worker).\n" +
      "Least privilege: SELECT/UPDATE/DELETE on audit_outbox, INSERT on audit_logs.\n" +
      "Optional — falls back to DATABASE_URL if unset.",
    example: "postgresql://passwd_outbox_worker:pass@localhost:5432/passwd_sso",
  },
  RETENTION_GC_DATABASE_URL: {
    group: "Database",
    order: 4,
    description:
      "PostgreSQL connection URL for the retention GC worker role (passwd_retention_gc_worker).\n" +
      "Least privilege: SELECT/DELETE on GC-eligible tables, SELECT/INSERT on audit_outbox.\n" +
      "Optional — falls back to DATABASE_URL if unset.",
    example: "postgresql://passwd_retention_gc_worker:pass@localhost:5432/passwd_sso",
  },

  // ── Auth ─────────────────────────────────────────────────────────────────

  AUTH_SECRET: {
    group: "Auth",
    order: 1,
    description:
      "Auth.js secret used to sign session cookies and tokens.\n" +
      "Required in production (minimum 32 characters).",
    secret: true,
  },
  AUTH_URL: {
    group: "Auth",
    order: 2,
    description:
      "Canonical callback URL for Auth.js (e.g. https://app.example.com).\n" +
      "Required in production.",
    example: "http://localhost:3000",
  },
  NEXTAUTH_URL: {
    group: "Auth",
    order: 3,
    description:
      "Legacy Auth.js v4 base URL. Used as fallback for AUTH_URL in session helpers.\n" +
      "Optional — prefer AUTH_URL for new deployments.",
    example: "http://localhost:3000",
  },
  COOKIE_PARTITIONED: {
    group: "Auth",
    order: 4,
    description:
      "Opt in to the Partitioned (CHIPS) session-cookie attribute. Default: false.\n" +
      "Has no effect outside third-party iframe contexts; requires Secure cookies.",
    example: "false",
  },

  // ── Auth providers ────────────────────────────────────────────────────────

  AUTH_GOOGLE_ID: {
    group: "Auth providers",
    order: 1,
    description: "Google OAuth 2.0 client ID for OIDC sign-in.",
    example: "123456789-abc.apps.googleusercontent.com",
  },
  AUTH_GOOGLE_SECRET: {
    group: "Auth providers",
    order: 2,
    description: "Google OAuth 2.0 client secret.",
    secret: true,
  },
  GOOGLE_WORKSPACE_DOMAINS: {
    group: "Auth providers",
    order: 3,
    description:
      "Comma-separated list of Google Workspace domains allowed to sign in.\n" +
      "Leave empty to allow any Google account.\n" +
      "SECURITY NOTE: leaving this empty enables Account Linking — if an " +
      "attacker holds a Google account with the same email as an existing " +
      "user, they can hijack the account via OAuth callback. Set this to " +
      "the IdP-controlled domains in production to lock down the attack.",
    example: "example.com,partner.example.com",
  },
  AUTH_JACKSON_ID: {
    group: "Auth providers",
    order: 4,
    description: "OIDC client ID registered in BoxyHQ SAML Jackson.",
    example: "saml-jackson-client",
  },
  AUTH_JACKSON_SECRET: {
    group: "Auth providers",
    order: 5,
    description: "OIDC client secret registered in BoxyHQ SAML Jackson.",
    secret: true,
  },
  AUTH_JACKSON_CONNECTIONS: {
    group: "Auth providers",
    order: 6,
    description:
      "JSON array of Jackson connections, one Auth.js provider each:\n" +
      '[{"id":"acme","name":"Acme SSO","clientId":"...","clientSecret":"..."}].\n' +
      "Each entry signs in as provider 'saml-jackson-<id>' with that connection's\n" +
      "own client id and secret; the connection's redirectUrl must allow\n" +
      `/api/auth/callback/saml-jackson-<id>. id: ${CONNECTION_ID_PATTERN}, unique, and\n` +
      "immutable (renaming it orphans the accounts signed in through it).\n" +
      "May coexist with AUTH_JACKSON_ID/AUTH_JACKSON_SECRET (provider 'saml-jackson').\n" +
      "Refused: the 'dummy' client, tenant/product-encoded client ids, 'fed_' ids,\n" +
      "and a client id shared by two providers.",
    secret: true,
    generate: false,
  },
  JACKSON_URL: {
    group: "Auth providers",
    order: 7,
    description:
      "Base URL of the BoxyHQ SAML Jackson instance (OIDC proxy).\n" +
      "Required when AUTH_JACKSON_ID/AUTH_JACKSON_SECRET or AUTH_JACKSON_CONNECTIONS are set.",
    example: "http://localhost:5225",
  },
  AUTH_CLAIM_BINDING: {
    group: "Auth providers",
    order: 8,
    description:
      "Tenant-claim binding mode: 'off' or 'strict' (default: off). In strict mode a\n" +
      "tenant claim resolves only through the SSO provider it is bound to.\n" +
      "Must be set to 'strict' explicitly when two or more SSO providers (Google and\n" +
      "each Jackson connection) are configured — the app refuses to start otherwise.",
    example: "strict",
  },
  AUTH_TENANT_CLAIM_KEYS: {
    group: "Auth providers",
    order: 9,
    description:
      "Comma-separated JWT claim keys used to extract the tenant identifier\n" +
      "from the OIDC token (e.g. 'tenant,org_id'). Leaving this unset selects a\n" +
      "list of self-asserted profile attributes (tenant_id, tenantId,\n" +
      "organization, org, company, company_id), tried before Google's attested\n" +
      "'hd' claim — it does NOT mean 'hd only'.\n" +
      "'hd' is GOOGLE-ONLY: it is honoured only when the account's provider is\n" +
      "google, so on a SAML deployment AUTH_TENANT_CLAIM_KEYS=hd resolves no\n" +
      "claim for any sign-in — nothing is denied, and first-time users are\n" +
      "created in their own personal bootstrap tenant as OWNER instead of\n" +
      "joining the org's tenant. For SAML, name the attribute your IdP asserts\n" +
      "and provision only ONE SSO connection per deployment; see the README\n" +
      "section 'IdP domain changed / tenant locked out' before setting this.",
    example: "tenant",
  },
  SAML_PROVIDER_NAME: {
    group: "Auth providers",
    order: 10,
    description:
      "Display name for the AUTH_JACKSON_ID provider's button on the sign-in page. Default: SSO.\n" +
      "AUTH_JACKSON_CONNECTIONS entries carry their own name.",
    example: "SSO",
  },

  // ── Vault keys ────────────────────────────────────────────────────────────

  SHARE_MASTER_KEY: {
    group: "Vault keys",
    order: 1,
    description:
      "256-bit master key (64-char hex) for encrypting ShareLink payloads.\n" +
      "Equivalent to SHARE_MASTER_KEY_V1 when SHARE_MASTER_KEY_CURRENT_VERSION=1.",
    secret: true,
  },
  SESSION_TOKEN_HMAC_KEY: {
    group: "Vault keys",
    order: 15,
    description:
      "256-bit key (64-char hex) for the session-token HMAC (DB session lookup\n" +
      "digest + Redis cache key). Decoupled from SHARE_MASTER_KEY so rotating the\n" +
      "master key does not break session auth. REQUIRED in production; dev/test\n" +
      "fall back to the V1-derived key. Generate with `npm run generate:key`.",
    secret: true,
  },
  SHARE_MASTER_KEY_V1: {
    group: "Vault keys",
    order: 2,
    description: "Version-1 ShareLink master key (64-char hex). Supersedes SHARE_MASTER_KEY.",
    secret: true,
  },
  SHARE_MASTER_KEY_V2: {
    group: "Vault keys",
    order: 3,
    description:
      "Version-2 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=2.",
    secret: true,
  },
  SHARE_MASTER_KEY_V3: {
    group: "Vault keys",
    order: 4,
    description:
      "Version-3 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=3.",
    secret: true,
  },
  SHARE_MASTER_KEY_V4: {
    group: "Vault keys",
    order: 5,
    description:
      "Version-4 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=4.",
    secret: true,
  },
  SHARE_MASTER_KEY_V5: {
    group: "Vault keys",
    order: 6,
    description:
      "Version-5 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=5.",
    secret: true,
  },
  SHARE_MASTER_KEY_V6: {
    group: "Vault keys",
    order: 7,
    description:
      "Version-6 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=6.",
    secret: true,
  },
  SHARE_MASTER_KEY_V7: {
    group: "Vault keys",
    order: 8,
    description:
      "Version-7 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=7.",
    secret: true,
  },
  SHARE_MASTER_KEY_V8: {
    group: "Vault keys",
    order: 9,
    description:
      "Version-8 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=8.",
    secret: true,
  },
  SHARE_MASTER_KEY_V9: {
    group: "Vault keys",
    order: 10,
    description:
      "Version-9 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=9.",
    secret: true,
  },
  SHARE_MASTER_KEY_V10: {
    group: "Vault keys",
    order: 11,
    description:
      "Version-10 ShareLink master key (64-char hex).\n" +
      "Used only when SHARE_MASTER_KEY_CURRENT_VERSION=10.",
    secret: true,
  },
  SHARE_MASTER_KEY_CURRENT_VERSION: {
    group: "Vault keys",
    order: 12,
    description:
      "Active ShareLink key version (1–100). Default: 1.\n" +
      "Increment during key rotation; old versions are kept for decryption.",
    example: "1",
  },
  VERIFIER_PEPPER_KEY: {
    group: "Vault keys",
    order: 13,
    description:
      "256-bit pepper key (64-char hex) for HMAC verification of vault data.\n" +
      "Required in production.",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V2: {
    group: "Vault keys",
    order: 13.2,
    description:
      "Version-2 verifier pepper key (64-char hex).\n" +
      "Set when rotating to pepper version 2 (Mode A non-disruptive rotation).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V3: {
    group: "Vault keys",
    order: 13.3,
    description: "Version-3 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V4: {
    group: "Vault keys",
    order: 13.4,
    description: "Version-4 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V5: {
    group: "Vault keys",
    order: 13.5,
    description: "Version-5 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V6: {
    group: "Vault keys",
    order: 13.6,
    description: "Version-6 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V7: {
    group: "Vault keys",
    order: 13.7,
    description: "Version-7 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V8: {
    group: "Vault keys",
    order: 13.8,
    description: "Version-8 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V9: {
    group: "Vault keys",
    order: 13.9,
    description: "Version-9 verifier pepper key (64-char hex).",
    secret: true,
  },
  VERIFIER_PEPPER_KEY_V10: {
    group: "Vault keys",
    order: 14,
    description: "Version-10 verifier pepper key (64-char hex).",
    secret: true,
  },
  DIRECTORY_SYNC_MASTER_KEY: {
    group: "Vault keys",
    order: 15,
    description: "256-bit master key (64-char hex) for encrypting directory-sync credentials.",
    secret: true,
  },

  // ── WebAuthn ──────────────────────────────────────────────────────────────

  WEBAUTHN_RP_ID: {
    group: "WebAuthn",
    order: 1,
    description:
      "Relying Party ID for WebAuthn (passkey) authentication. Default: empty string.\n" +
      "Must match the effective domain of APP_URL (e.g. 'app.example.com').",
    example: "localhost",
  },
  WEBAUTHN_RP_NAME: {
    group: "WebAuthn",
    order: 2,
    description: "Human-readable Relying Party name shown in passkey dialogs.",
    example: "passwd-sso",
  },
  WEBAUTHN_RP_ORIGIN: {
    group: "WebAuthn",
    order: 3,
    description:
      "Origin used for WebAuthn verification (must include scheme + host + port).\n" +
      "Defaults to APP_URL when unset.",
    example: "http://localhost:3000",
  },
  WEBAUTHN_PRF_SECRET: {
    group: "WebAuthn",
    order: 4,
    description:
      "256-bit secret (64-char hex) used to derive the PRF extension salt.\n" +
      "Enables vault auto-unlock after passkey sign-in.",
    secret: true,
  },

  // ── Blob storage ──────────────────────────────────────────────────────────

  BLOB_BACKEND: {
    group: "Blob storage",
    order: 1,
    description: "Attachment storage backend. Default: db (stored in PostgreSQL).",
    example: "db",
  },
  BLOB_OBJECT_PREFIX: {
    group: "Blob storage",
    order: 2,
    description:
      "Key prefix for blob objects in S3/Azure/GCS. Default: empty string.\n" +
      "Useful for multi-tenant bucket sharing.",
    example: "",
  },
  AWS_REGION: {
    group: "Blob storage",
    order: 3,
    description: "AWS region for S3 attachment bucket. Required when BLOB_BACKEND=s3.",
    example: "us-east-1",
  },
  S3_ATTACHMENTS_BUCKET: {
    group: "Blob storage",
    order: 4,
    description: "S3 bucket name for attachments. Required when BLOB_BACKEND=s3.",
    example: "my-passwd-sso-attachments",
  },
  S3_FORCE_PATH_STYLE: {
    group: "Blob storage",
    order: 5,
    description:
      "Send path-style S3 requests (https://host/bucket/key). Set to true for an S3-compatible " +
      "store (e.g. MinIO) reached through a custom endpoint (AWS_ENDPOINT_URL_S3) without " +
      "per-bucket DNS. Default: false (virtual-hosted requests, as AWS S3 expects).",
    example: "false",
  },
  AZURE_STORAGE_ACCOUNT: {
    group: "Blob storage",
    order: 6,
    description: "Azure Storage account name. Required when BLOB_BACKEND=azure.",
    example: "mystorageaccount",
  },
  AZURE_BLOB_CONTAINER: {
    group: "Blob storage",
    order: 7,
    description: "Azure Blob container name for attachments. Required when BLOB_BACKEND=azure.",
    example: "attachments",
  },
  AZURE_STORAGE_CONNECTION_STRING: {
    group: "Blob storage",
    order: 8,
    description:
      "Azure Storage connection string (includes account key).\n" +
      "Mutually exclusive with AZURE_STORAGE_SAS_TOKEN.",
    secret: true,
  },
  AZURE_STORAGE_SAS_TOKEN: {
    group: "Blob storage",
    order: 9,
    description:
      "Azure Shared Access Signature token for scoped blob access.\n" +
      "Mutually exclusive with AZURE_STORAGE_CONNECTION_STRING.",
    secret: true,
  },
  GCS_ATTACHMENTS_BUCKET: {
    group: "Blob storage",
    order: 10,
    description: "Google Cloud Storage bucket for attachments. Required when BLOB_BACKEND=gcs.",
    example: "my-passwd-sso-attachments",
  },

  // ── Email ─────────────────────────────────────────────────────────────────

  EMAIL_PROVIDER: {
    group: "Email",
    order: 1,
    description: "Email delivery provider. One of: resend, smtp.",
    example: "smtp",
  },
  EMAIL_FROM: {
    group: "Email",
    order: 2,
    description:
      "Sender address for transactional email. Default: noreply@localhost.\n" +
      "Used for Magic Link and notification emails.",
    example: "noreply@example.com",
  },
  RESEND_API_KEY: {
    group: "Email",
    order: 3,
    description:
      "Resend API key for transactional email. Required when EMAIL_PROVIDER=resend.",
    secret: true,
  },
  SMTP_HOST: {
    group: "Email",
    order: 4,
    description: "SMTP server hostname. Required when EMAIL_PROVIDER=smtp in production.",
    example: "smtp.example.com",
  },
  SMTP_PORT: {
    group: "Email",
    order: 5,
    description: "SMTP server port. Default: 587 (STARTTLS).",
    example: "587",
  },
  SMTP_USER: {
    group: "Email",
    order: 6,
    description: "SMTP authentication username.",
    example: "smtp-user@example.com",
  },
  SMTP_PASS: {
    group: "Email",
    order: 7,
    description: "SMTP authentication password.",
    secret: true,
  },

  // ── Logging ───────────────────────────────────────────────────────────────

  LOG_LEVEL: {
    group: "Logging",
    order: 1,
    description:
      "pino log level. Default: info.\n" +
      "Valid values: trace, debug, info, warn, error, fatal.",
    example: "info",
  },
  AUDIT_LOG_FORWARD: {
    group: "Logging",
    order: 2,
    description:
      "Forward audit log entries to an external sink (e.g. SIEM) via HTTP. Default: false.",
    example: "false",
  },
  AUDIT_LOG_APP_NAME: {
    group: "Logging",
    order: 3,
    description: "Application name tag embedded in forwarded audit log entries. Default: passwd-sso.",
    example: "passwd-sso",
  },
  AUDIT_IDENTIFIER_PEPPER: {
    group: "Logging",
    order: 4,
    description:
      "HMAC pepper for hashing the identifier recorded on AUTH_LOGIN_FAILURE\n" +
      "audit events. 64-character hex string (256 bits, npm run generate:key);\n" +
      "anything else is refused at boot — too short, too long, or the right\n" +
      "length but not hex. Changing this value changes the HMAC key, so hashes\n" +
      "written afterwards no longer correlate with existing audit rows.\n" +
      "Optional override — when unset, the pepper is derived from\n" +
      "AUTH_SECRET via HKDF, so production always has real key material. Only if\n" +
      "neither is available is no hash computed at all (identifierHash: null,\n" +
      "identifierHashScope: \"unkeyed\", warned once) — there is no empty-key\n" +
      "fallback, because an unkeyed hash over an email input space is a lookup,\n" +
      "not a protection.",
    secret: true,
  },

  // ── Health ────────────────────────────────────────────────────────────────

  HEALTH_REDIS_REQUIRED: {
    group: "Health",
    order: 1,
    description:
      "When true, the /api/health/ready probe returns 503 if Redis is unreachable.\n" +
      "Default: false (Redis failure → degraded but available).",
    example: "false",
  },

  // ── Redis ─────────────────────────────────────────────────────────────────

  REDIS_URL: {
    group: "Redis",
    order: 1,
    description:
      "Redis connection URL for rate limiting and session caching.\n" +
      "Required in production.",
    example: "redis://localhost:6379",
  },
  REDIS_SENTINEL: {
    group: "Redis",
    order: 2,
    description:
      "Enable Redis Sentinel high-availability mode. Default: false.\n" +
      "When true, REDIS_SENTINEL_HOSTS is required.",
    example: "false",
  },
  REDIS_SENTINEL_HOSTS: {
    group: "Redis",
    order: 3,
    description:
      "Comma-separated sentinel host:port pairs. Required when REDIS_SENTINEL=true.\n" +
      "Example: sentinel1:26379,sentinel2:26379",
    example: "sentinel1:26379,sentinel2:26379",
  },
  REDIS_SENTINEL_MASTER_NAME: {
    group: "Redis",
    order: 4,
    description: "Redis Sentinel master group name. Default: mymaster.",
    example: "mymaster",
  },
  REDIS_SENTINEL_PASSWORD: {
    group: "Redis",
    order: 5,
    description: "Password for Redis Sentinel authentication.",
    secret: true,
  },
  REDIS_SENTINEL_TLS: {
    group: "Redis",
    order: 6,
    description: "Enable TLS for Redis Sentinel connections. Default: false.",
    example: "false",
  },
  REDIS_PASSWORD: {
    group: "Redis",
    order: 7,
    description:
      "Password for Redis requirepass authentication (Sentinel data-node auth).\n" +
      "In non-Sentinel mode the password is embedded in REDIS_URL.\n" +
      "Must use URL-safe characters only (hex recommended).\n" +
      "NOTE: docker-compose deployments REQUIRE this variable — the compose files\n" +
      "use a :? guard that aborts startup when it is missing.",
    secret: true,
    requiredForCompose: true,
  },

  // ── Outbox worker ─────────────────────────────────────────────────────────

  OUTBOX_BATCH_SIZE: {
    group: "Outbox worker",
    order: 1,
    description: "Number of audit outbox rows processed per batch. Default: 500.",
    example: "500",
  },
  OUTBOX_POLL_INTERVAL_MS: {
    group: "Outbox worker",
    order: 2,
    description: "Interval between outbox drain polls in milliseconds. Default: 1000.",
    example: "1000",
  },
  OUTBOX_PROCESSING_TIMEOUT_MS: {
    group: "Outbox worker",
    order: 3,
    description:
      "Maximum processing time before a row is considered stalled (ms). Default: 300000.",
    example: "300000",
  },
  OUTBOX_MAX_ATTEMPTS: {
    group: "Outbox worker",
    order: 4,
    description: "Maximum delivery attempts before a row is marked FAILED. Default: 8.",
    example: "8",
  },
  OUTBOX_RETENTION_HOURS: {
    group: "Outbox worker",
    order: 5,
    description: "Hours to retain successfully processed outbox rows. Default: 24.",
    example: "24",
  },
  OUTBOX_FAILED_RETENTION_DAYS: {
    group: "Outbox worker",
    order: 6,
    description: "Days to retain FAILED outbox rows for inspection. Default: 90.",
    example: "90",
  },
  OUTBOX_READY_PENDING_THRESHOLD: {
    group: "Outbox worker",
    order: 7,
    description:
      "Alert threshold: number of PENDING rows before worker logs a warning. Default: 10000.",
    example: "10000",
  },
  OUTBOX_READY_OLDEST_THRESHOLD_SECS: {
    group: "Outbox worker",
    order: 8,
    description:
      "Alert threshold: age in seconds of the oldest PENDING row before warning. Default: 600.",
    example: "600",
  },
  OUTBOX_REAPER_INTERVAL_MS: {
    group: "Outbox worker",
    order: 9,
    description: "Interval for the reaper loop that purges old rows (ms). Default: 30000.",
    example: "30000",
  },

  // ── Key provider ─────────────────────────────────────────────────────────

  KEY_PROVIDER: {
    group: "Key provider",
    order: 1,
    description:
      "Secret key provider backend. Default: env (reads from environment variables).\n" +
      "Alternatives: azure-kv (Azure Key Vault), gcp-sm (GCP Secret Manager).",
    example: "env",
  },
  SM_CACHE_TTL_MS: {
    group: "Key provider",
    order: 2,
    description:
      "TTL in milliseconds for the cloud secret manager key cache.\n" +
      "Valid range: 10000–3600000. Optional — defaults to provider-internal value.",
    example: "300000",
  },
  AZURE_KV_URL: {
    group: "Key provider",
    order: 3,
    description:
      "Azure Key Vault base URL. Required when KEY_PROVIDER=azure-kv.\n" +
      "Format: https://<vault-name>.vault.azure.net",
    example: "https://my-vault.vault.azure.net",
  },
  GCP_PROJECT_ID: {
    group: "Key provider",
    order: 4,
    description:
      "Google Cloud project ID. Required when KEY_PROVIDER=gcp-sm.\n" +
      "Used to construct Secret Manager resource names.",
    example: "my-gcp-project",
  },

  // ── DB pool ───────────────────────────────────────────────────────────────

  DB_POOL_MAX: {
    group: "DB pool",
    order: 1,
    description: "Maximum pg.Pool connections. Default: 20.",
    example: "20",
  },
  DB_POOL_CONNECTION_TIMEOUT_MS: {
    group: "DB pool",
    order: 2,
    description: "Milliseconds before a connection attempt times out. Default: 5000.",
    example: "5000",
  },
  DB_POOL_IDLE_TIMEOUT_MS: {
    group: "DB pool",
    order: 3,
    description: "Milliseconds an idle connection is kept before release. Default: 30000.",
    example: "30000",
  },
  DB_POOL_MAX_LIFETIME_SECONDS: {
    group: "DB pool",
    order: 4,
    description: "Maximum lifetime of a pooled connection in seconds. Default: 1800.",
    example: "1800",
  },
  DB_POOL_STATEMENT_TIMEOUT_MS: {
    group: "DB pool",
    order: 5,
    description:
      "Per-query statement timeout in milliseconds. Default: 30000.\n" +
      "Set to 0 to disable.",
    example: "30000",
  },

  // ── Reverse proxy ─────────────────────────────────────────────────────────

  TRUSTED_PROXIES: {
    group: "Reverse proxy",
    order: 1,
    description:
      "Comma-separated list of trusted reverse-proxy CIDR ranges or IPs.\n" +
      "Used to extract the real client IP from X-Forwarded-For.",
    example: "10.0.0.0/8,172.16.0.0/12",
  },
  TRUST_PROXY_HEADERS: {
    group: "Reverse proxy",
    order: 2,
    description:
      "When true, trust X-Forwarded-For and related proxy headers. Default: false.\n" +
      "Only enable when the app is behind a trusted reverse proxy.",
    example: "false",
  },
  TRUST_TAILSCALE_SERVE_HEADERS: {
    group: "Reverse proxy",
    order: 3,
    description:
      "When true, trust Tailscale-* request headers to detect a tailscale-serve\n" +
      "ingress and normalize forwarded Host/X-Forwarded-* headers. Default: false.\n" +
      "Enable ONLY when every ingress path terminates at the local tailscaled\n" +
      "daemon (app not directly reachable) — otherwise clients can forge them.",
    example: "false",
  },

  // ── Public (client-inlined) ───────────────────────────────────────────────

  NEXT_PUBLIC_APP_NAME: {
    group: "Public (client-inlined)",
    order: 1,
    description:
      "Application display name, inlined into the client bundle at build time. Default: passwd-sso.",
    example: "passwd-sso",
    scope: "build",
  },
  NEXT_PUBLIC_BASE_PATH: {
    group: "Public (client-inlined)",
    order: 2,
    description:
      "Base path prefix for the app (e.g. /vault). Default: empty.\n" +
      "Inlined at build time; consumer-side fallback MUST be preserved.",
    example: "",
    scope: "build",
  },
  NEXT_PUBLIC_CHROME_STORE_URL: {
    group: "Public (client-inlined)",
    order: 3,
    description:
      "Chrome Web Store URL for the browser extension. Optional.\n" +
      "When set, the header shows an 'Install extension' link.",
    example: "https://chrome.google.com/webstore/detail/<ext-id>",
    scope: "build",
  },
  NEXT_PUBLIC_SENTRY_DSN: {
    group: "Public (client-inlined)",
    order: 4,
    description:
      "Sentry DSN for client-side (browser) error reporting. Optional.\n" +
      "Use a dedicated client-scope DSN; do NOT reuse SENTRY_DSN.",
    example: "https://public@sentry.example.com/2",
    scope: "build",
  },

  // ── Sentry ────────────────────────────────────────────────────────────────

  SENTRY_DSN: {
    group: "Sentry",
    order: 1,
    description:
      "Server-only Sentry DSN for server-side error reporting.\n" +
      "DO NOT reuse NEXT_PUBLIC_SENTRY_DSN — use a dedicated server DSN\n" +
      "with narrower scope for server error reporting (S17).",
    secret: true,
  },

  // ── Tailscale ─────────────────────────────────────────────────────────────

  TAILSCALE_API_BASE: {
    group: "Tailscale",
    order: 1,
    description:
      "Tailscale control-plane API base URL. Optional — used by the Tailscale client.\n" +
      "Default: https://api.tailscale.com",
    example: "https://api.tailscale.com",
  },
  TAILSCALE_SOCKET: {
    group: "Tailscale",
    order: 2,
    description:
      "Path to the Tailscale local API Unix socket. Optional.\n" +
      "Default: /var/run/tailscale/tailscaled.sock",
    example: "/var/run/tailscale/tailscaled.sock",
  },

  // ── Extension trust path ──────────────────────────────────────────────────

  EXTENSION_BRIDGE_CODE_ALLOWED_ORIGINS: {
    group: "Extension trust path",
    order: 1,
    description:
      "Allowlist of chrome-extension Origins permitted to POST /api/extension/bridge-code.\n" +
      "Required when the browser extension is deployed; the route fails closed (403) if unset.\n" +
      "CSV-separated for multi-environment deploys (dev unpacked, Web Store).\n" +
      "Each value MUST be 'chrome-extension://<32-char id>' where the id is [a-p]{32} (Chrome's encoding).",
    example: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
  },

  // ── Retention GC worker ───────────────────────────────────────────────────────

  RETENTION_GC_INTERVAL_MS: {
    group: "Retention GC worker",
    order: 1,
    description:
      "Interval between retention GC sweeps in milliseconds. Default: 3600000 (1 hour).\n" +
      "Minimum: 60000 (1 minute). Maximum: 86400000 (24 hours).",
    example: "3600000",
  },
  RETENTION_GC_BATCH_SIZE: {
    group: "Retention GC worker",
    order: 2,
    description:
      "Maximum number of expired rows deleted per table per sweep. Default: 1000.\n" +
      "Valid range: 1–10000.",
    example: "1000",
  },
  RETENTION_GC_EMIT_HEARTBEAT_AUDIT: {
    group: "Retention GC worker",
    order: 3,
    description:
      "When true, emit an audit row on every sweep even when all counts are zero. Default: false.\n" +
      "Useful for liveness verification in audit pipelines; increases audit_outbox volume.",
    example: "false",
  },
  RETENTION_GC_TEAM_KEY_PRUNE_ENABLED: {
    group: "Retention GC worker",
    order: 4,
    description:
      "When true, each sweep deletes team key versions (team_member_keys) that no entry, history row or\n" +
      "mode-0 attachment of the team references and that are below the team's current version. Irreversible.\n" +
      "Default: false. Enable after reviewing docs/security/key-retention-policy.md section 1.",
    example: "false",
  },
  RETENTION_GC_BLOB_SWEEP_MODE: {
    group: "Retention GC worker",
    order: 5,
    description:
      "Orphaned attachment-object sweep for an external BLOB_BACKEND: off | report | delete. Default: off.\n" +
      "report logs what it would delete; delete deletes. Either requires DEPLOYMENT_ID and a bucket marker\n" +
      "created with `node dist/retention-gc-worker.js --init-blob-marker`. Run report before delete.",
    example: "off",
  },
  RETENTION_GC_BLOB_ORPHAN_GRACE_MS: {
    group: "Retention GC worker",
    order: 6,
    description:
      "An unreferenced object younger than this is never deleted (uploads in flight). Range: 3600000 (1 hour)\n" +
      "to 3024000000 (35 days). REQUIRED when RETENTION_GC_BLOB_SWEEP_MODE=delete: set it to at least the\n" +
      "database backup / PITR retention window, or keep noncurrent bucket versions for that window\n" +
      "(docs/security/key-retention-policy.md section 4). report mode defaults to 86400000 (1 day).",
    example: "86400000",
  },
  RETENTION_GC_BLOB_SWEEP_MAX_OBJECTS: {
    group: "Retention GC worker",
    order: 7,
    description:
      "Objects the orphan sweep lists per tick; a larger bucket is covered over successive ticks.\n" +
      "Default: 10000. Range: 100-1000000.",
    example: "10000",
  },
  RETENTION_GC_BLOB_SWEEP_MAX_DELETES: {
    group: "Retention GC worker",
    order: 8,
    description:
      "Breaker: a tick with more unreferenced old objects than this deletes nothing. Default: 1000.\n" +
      "Range: 1-100000.",
    example: "1000",
  },
  RETENTION_GC_BLOB_SWEEP_MAX_DELETE_RATIO: {
    group: "Retention GC worker",
    order: 9,
    description:
      "Breaker: a tick with more than 20 unreferenced old objects AND more than this share of the tick's\n" +
      "attachment objects deletes nothing. Default: 0.5. Range: (0, 1].",
    example: "0.5",
  },

  // ── Audit anchor publisher ───────────────────────────────────────────────

  DEPLOYMENT_ID: {
    group: "Audit anchor publisher",
    order: 1,
    description:
      "Stable UUID identifying this deployment. NEVER rotate after first deploy —\n" +
      "changing this invalidates all existing audit-anchor manifests' deploymentId\n" +
      "claim and causes verifiers to flag as cross-deployment replay.\n" +
      "Stored in system_settings on first publisher boot; subsequent boots\n" +
      "fail-closed if env var diverges from stored value.\n" +
      "Also the retention GC worker's blob-bucket ownership marker: required when\n" +
      "RETENTION_GC_BLOB_SWEEP_MODE is not off. Must be unique per deployment —\n" +
      "give a cloned environment its own before it starts.",
    example: "550e8400-e29b-41d4-a716-446655440000",
  },
  AUDIT_ANCHOR_SIGNING_KEY: {
    group: "Audit anchor publisher",
    order: 2,
    description:
      "Ed25519 signing seed for audit-anchor manifests (32-byte hex = 64 chars).\n" +
      "Generate via: npm run generate:audit-anchor-signing-key\n" +
      "Read by the publisher worker only (not the app), which requires it\n" +
      "when AUDIT_ANCHOR_PUBLISHER_ENABLED=true.",
    secret: true,
  },
  AUDIT_ANCHOR_TAG_SECRET: {
    group: "Audit anchor publisher",
    order: 3,
    description:
      "HMAC-SHA256 secret for tenantTag derivation (32-byte hex = 64 chars).\n" +
      "Distributed to tenant administrators via dashboard kit + MFA challenge\n" +
      "so customers can compute their own tenantTag from their tenant UUID.\n" +
      "Generate via: npm run generate:audit-anchor-tag-secret\n" +
      "Read by the publisher worker only (not the app), which requires it\n" +
      "when AUDIT_ANCHOR_PUBLISHER_ENABLED=true.",
    secret: true,
  },
  AUDIT_ANCHOR_PUBLISHER_ENABLED: {
    group: "Audit anchor publisher",
    order: 4,
    description:
      "Master switch for the audit-anchor publisher worker: exactly \"true\" or\n" +
      "\"false\". Default: false. When true, the worker boots and publishes daily\n" +
      "manifests; when false, the worker process is a no-op (signing/tag keys not\n" +
      "validated). REQUIRED in production (NODE_ENV=production fails startup if\n" +
      "unset) — without external anchor publish, audit chain tampering is only\n" +
      "detectable within the database boundary. Pair with at least one\n" +
      "destination (S3 / GitHub / FS); the publisher also needs the signing key\n" +
      "and tag secret.",
    example: "false",
  },
  AUDIT_ANCHOR_PUBLISHER_DATABASE_URL: {
    group: "Audit anchor publisher",
    order: 5,
    description:
      "PostgreSQL connection URL for the audit-anchor publisher role\n" +
      "(passwd_anchor_publisher). Least privilege: SELECT on audit_chain_anchors\n" +
      "+ tenants, UPDATE on (publish_paused_until, last_published_at) only,\n" +
      "INSERT on audit_outbox, SELECT/INSERT/UPDATE on system_settings.\n" +
      "Required by the publisher in production (no DATABASE_URL fallback);\n" +
      "outside production it falls back to DATABASE_URL if unset.",
    example: "postgresql://passwd_anchor_publisher:pass@localhost:5432/passwd_sso",
  },
  AUDIT_ANCHOR_PUBLIC_KEY_ARCHIVE_URL: {
    group: "Audit anchor publisher",
    order: 6,
    description:
      "URL prefix the CLI uses to fetch the public signing key by kid.\n" +
      "Format: <base>/<kid>.pub. Operator-trusted (env var, not user input).\n" +
      "kid format is regex-validated to prevent path traversal.",
    example: "https://audit-anchors.example.com/public-keys",
  },
  AUDIT_ANCHOR_DESTINATION_S3_BUCKET: {
    group: "Audit anchor publisher",
    order: 7,
    description:
      "S3 bucket name for primary manifest publication (Object Lock COMPLIANCE\n" +
      "mode + 7-year retention applied per upload).",
    example: "passwd-sso-audit-anchors",
  },
  AUDIT_ANCHOR_DESTINATION_S3_PREFIX: {
    group: "Audit anchor publisher",
    order: 8,
    description:
      "S3 key prefix under which manifests are stored.\n" +
      "Final key: <prefix>/<date>.kid-<kid>.jws. Unset or empty writes at the\n" +
      "bucket root; otherwise one or more '/'-separated segments of\n" +
      "[A-Za-z0-9._-], none '.' or '..' (no leading, trailing or doubled '/').",
    example: "audit-anchors",
  },
  AUDIT_ANCHOR_DESTINATION_GH_REPO: {
    group: "Audit anchor publisher",
    order: 9,
    description:
      "GitHub repository for secondary mirror publication (owner/repo format).\n" +
      "Manifests are uploaded as release assets tagged audit-anchor-<date>.",
    example: "passwd-sso/audit-anchors",
  },
  AUDIT_ANCHOR_DESTINATION_GH_TOKEN: {
    group: "Audit anchor publisher",
    order: 10,
    description:
      "GitHub personal access token (or fine-grained token) with releases:write\n" +
      "permission on AUDIT_ANCHOR_DESTINATION_GH_REPO. Required when\n" +
      "AUDIT_ANCHOR_DESTINATION_GH_REPO is set.",
    secret: true,
  },
  AUDIT_ANCHOR_DESTINATION_FS_PATH: {
    group: "Audit anchor publisher",
    order: 11,
    description:
      "Local filesystem path for self-hosted operators without AWS/GitHub.\n" +
      "Must be absolute: manifests are bound to this path, so the publisher\n" +
      "refuses a relative one at boot. Operator's responsibility to mirror to\n" +
      "their own immutable store.",
    example: "/var/audit-anchors",
  },

  // ── Audit chain verify worker ────────────────────────────────────────────

  AUDIT_CHAIN_VERIFY_DATABASE_URL: {
    group: "Audit chain verify worker",
    order: 1,
    description:
      "PostgreSQL connection URL for the audit-chain verify worker role\n" +
      "(passwd_audit_chain_verifier). Least privilege: column-level SELECT on\n" +
      "tenants (id), audit_chain_anchors (tenant_id, chain_seq, prev_hash,\n" +
      "purged_up_to_seq, purged_up_to_hash) and\n" +
      "audit_logs (id, tenant_id, created_at, chain_seq, event_hash,\n" +
      "chain_prev_hash, metadata); no write to any application table or sequence.\n" +
      "Required by the worker in production (no DATABASE_URL fallback);\n" +
      "outside production it falls back to DATABASE_URL if unset.",
    example: "postgresql://passwd_audit_chain_verifier:pass@localhost:5432/passwd_sso",
  },

  // ── Break Glass ───────────────────────────────────────────────────────────

  BREAKGLASS_COOLING_OFF_SECONDS: {
    group: "Break Glass",
    order: 1,
    description:
      "Delay (seconds) before a first same-requester/target Break Glass grant\n" +
      "in a 24h window executes. Default: 3600. Set to 0 to disable.",
    example: "3600",
  },

  // ── iOS Universal Links ──────────────────────────────────────────────────

  IOS_APP_TEAM_ID: {
    group: "iOS Universal Links",
    order: 1,
    description:
      "Apple Developer Team ID (10-char string). Required for the AASA route\n" +
      "to serve iOS Universal Links; the route returns 503 when unset.",
    // No `example` on purpose: init:env offers it as the Enter-through
    // default, so a placeholder Team ID would be written to .env and the AASA
    // route would publish an appID no installed app owns — Universal Links
    // then fail silently instead of reporting "not configured" (round-1
    // Func F6).
  },
  IOS_APP_BUNDLE_ID: {
    group: "iOS Universal Links",
    order: 2,
    description:
      "iOS app bundle identifier. Default: jp.jpng.passwd-sso, matching\n" +
      "PRODUCT_BUNDLE_IDENTIFIER in ios/project.yml.",
    example: "jp.jpng.passwd-sso",
  },

  // ── Resource quotas ───────────────────────────────────────────────────────

  QUOTA_MAX_PASSWORDS_PER_USER: {
    group: "Resource quotas",
    order: 1,
    description: "Maximum password entries per user (C18 / OWASP A04-1). Default: 10000.",
    example: "10000",
  },
  QUOTA_MAX_ATTACHMENT_BYTES_PER_USER: {
    group: "Resource quotas",
    order: 2,
    description: "Maximum total attachment bytes per user. Default: 1073741824 (1 GiB).",
    example: "1073741824",
  },
  QUOTA_MAX_SHARE_LINKS_PER_USER: {
    group: "Resource quotas",
    order: 3,
    description: "Maximum active share links per user. Default: 1000.",
    example: "1000",
  },
  QUOTA_MAX_WEBHOOKS_PER_TENANT: {
    group: "Resource quotas",
    order: 4,
    description: "Maximum webhooks (tenant + team combined) per tenant. Default: 100.",
    example: "100",
  },

  // ── Operational ───────────────────────────────────────────────────────────
};
