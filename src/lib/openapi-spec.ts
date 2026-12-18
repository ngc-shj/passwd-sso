/**
 * OpenAPI 3.1 specification for the passwd-sso public REST API.
 *
 * All data endpoints return E2E encrypted blobs — the server never sees plaintext.
 */

import { HEX_IV_LENGTH, HEX_AUTH_TAG_LENGTH } from "@/lib/validations/common";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { SA_GRANT_REASON, SA_GRANT_STATUS } from "@/lib/team/sa-grant-status";

export function buildOpenApiSpec(baseUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "passwd-sso Public API",
      version: "1.0.0",
      description:
        "REST API for programmatic access to passwd-sso vaults. " +
        "All password data is end-to-end encrypted; the API returns encrypted blobs that must be decrypted client-side.",
    },
    servers: [{ url: baseUrl }],
    security: [{ bearerAuth: [] }],
    paths: {
      "/api/v1/passwords": {
        get: {
          operationId: "listPasswords",
          summary: "List password entries",
          tags: ["Passwords"],
          parameters: [
            { name: "tag", in: "query", schema: { type: "string" }, description: "Filter by tag ID" },
            { name: "type", in: "query", schema: { type: "string" }, description: "Filter by entry type" },
            { name: "include", in: "query", schema: { type: "string", enum: ["blob"] }, description: "Include encrypted blob" },
            { name: "favorites", in: "query", schema: { type: "string", enum: ["true"] }, description: "Favorites only" },
            { name: "trash", in: "query", schema: { type: "string", enum: ["true"] }, description: "Trashed only" },
            { name: "archived", in: "query", schema: { type: "string", enum: ["true"] }, description: "Archived only" },
            { name: "folder", in: "query", schema: { type: "string" }, description: "Filter by folder ID" },
          ],
          responses: {
            "200": {
              description: "Array of encrypted password entries",
              content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/PasswordEntry" } } } },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
        post: {
          operationId: "createPassword",
          summary: "Create a password entry",
          tags: ["Passwords"],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/CreatePasswordInput" } } },
          },
          responses: {
            "201": { description: "Created", content: { "application/json": { schema: { $ref: "#/components/schemas/PasswordEntry" } } } },
            "400": { $ref: "#/components/responses/ValidationError" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/v1/passwords/{id}": {
        get: {
          operationId: "getPassword",
          summary: "Get a password entry with full blob",
          tags: ["Passwords"],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Password entry with encrypted blob", content: { "application/json": { schema: { $ref: "#/components/schemas/PasswordEntryDetail" } } } },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "404": { $ref: "#/components/responses/NotFound" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
        put: {
          operationId: "updatePassword",
          summary: "Update a password entry",
          tags: ["Passwords"],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/UpdatePasswordInput" } } },
          },
          responses: {
            "200": { description: "Updated", content: { "application/json": { schema: { $ref: "#/components/schemas/PasswordEntry" } } } },
            "400": { $ref: "#/components/responses/ValidationError" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "404": { $ref: "#/components/responses/NotFound" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
        delete: {
          operationId: "deletePassword",
          summary: "Soft-delete (trash) or permanently delete",
          tags: ["Passwords"],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "permanent", in: "query", schema: { type: "string", enum: ["true"] }, description: "Permanently delete" },
          ],
          responses: {
            "200": { description: "Deleted", content: { "application/json": { schema: { type: "object", properties: { success: { type: "boolean" } } } } } },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "404": { $ref: "#/components/responses/NotFound" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/v1/tags": {
        get: {
          operationId: "listTags",
          summary: "List tags",
          tags: ["Tags"],
          responses: {
            "200": {
              description: "Array of tags",
              content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Tag" } } } },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/tenant/operator-tokens": {
        get: {
          operationId: "listOperatorTokens",
          summary: "List operator tokens for the authenticated tenant",
          tags: ["Operator Tokens"],
          security: [{ cookieAuth: [] }],
          responses: {
            "200": {
              description: "Array of operator token summaries (no plaintext, no hash)",
              content: {
                "application/json": {
                  schema: {
                    type: "array",
                    items: { $ref: "#/components/schemas/OperatorTokenSummary" },
                  },
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/Forbidden" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
        post: {
          operationId: "createOperatorToken",
          summary: "Mint a new operator token (step-up: session must be ≤ 15 min old)",
          description:
            "Issues a per-operator bearer token for admin/maintenance routes. " +
            "The token plaintext is returned exactly once; store it securely. " +
            "Requires the caller's session to have been created within the last 15 minutes. " +
            "Response includes `Cache-Control: no-store`.",
          tags: ["Operator Tokens"],
          security: [{ cookieAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateOperatorTokenInput" },
              },
            },
          },
          responses: {
            "201": {
              description: "Token created. The `plaintext` field is shown exactly once.",
              headers: {
                "Cache-Control": {
                  schema: { type: "string", enum: ["no-store"] },
                  description: "Prevents caching of the token plaintext",
                },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/OperatorTokenCreated" },
                },
              },
            },
            "400": { $ref: "#/components/responses/ValidationError" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": {
              description: "Forbidden — stale session (re-authenticate within 15 min) or insufficient role",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ErrorResponse" },
                  examples: {
                    staleSession: { value: { error: "OPERATOR_TOKEN_STALE_SESSION" } },
                    insufficientRole: { value: { error: "FORBIDDEN_INSUFFICIENT_ROLE" } },
                  },
                },
              },
            },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/tenant/operator-tokens/{id}": {
        delete: {
          operationId: "revokeOperatorToken",
          summary: "Revoke an operator token",
          description:
            "Sets revokedAt on the token; the row is retained for audit purposes. " +
            "Tenant OWNER/ADMIN can revoke any token in their tenant. " +
            "Returns 404 (not 403) when the token does not belong to the caller's tenant.",
          tags: ["Operator Tokens"],
          security: [{ cookieAuth: [] }],
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" }, description: "Operator token ID" },
          ],
          responses: {
            "200": {
              description: "Revoked",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { success: { type: "boolean" } } },
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/Forbidden" },
            "404": { $ref: "#/components/responses/NotFound" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/v1/vault/status": {
        get: {
          operationId: "getVaultStatus",
          summary: "Check vault initialization status",
          tags: ["Vault"],
          responses: {
            "200": {
              description: "Vault status",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      initialized: { type: "boolean" },
                      keyVersion: { type: ["integer", "null"] },
                    },
                  },
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/v1/sa/grants": {
        get: {
          operationId: "listSaGrants",
          security: [{ saTokenAuth: [] }],
          summary: "List the calling service account's entry grants and their status",
          description: "Service account token with the `grants:read` scope. Every response is `Cache-Control: no-store`.",
          tags: ["Service Account Grants"],
          responses: {
            "200": {
              description: "Grants of the calling service account",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["serviceAccountId", "grants"],
                    properties: {
                      serviceAccountId: { type: "string", format: "uuid" },
                      grants: {
                        type: "array",
                        items: { $ref: "#/components/schemas/SaGrantSummary" },
                      },
                    },
                  },
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "429": { $ref: "#/components/responses/RateLimited" },
          },
        },
      },
      "/api/v1/sa/grants/{entryId}": {
        get: {
          operationId: "getSaGrant",
          security: [{ saTokenAuth: [] }],
          summary: "Fetch a granted team entry's ciphertext and the wrapped ItemKey",
          description:
            "Service account token with the `grants:read` scope. A live grant returns the entry blob ciphertext and the ItemKey wrapped to the account's public key; each fetch is durably audited and a failed audit write returns 503 with no ciphertext. A grant that is not live returns 409 `SA_GRANT_NOT_LIVE` with no ciphertext.",
          tags: ["Service Account Grants"],
          parameters: [
            { name: "entryId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          ],
          responses: {
            "200": {
              description: "Entry ciphertext and wrapped ItemKey",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["entry", "grant"],
                    properties: {
                      entry: {
                        type: "object",
                        properties: {
                          id: { type: "string", format: "uuid" },
                          teamId: { type: "string", format: "uuid" },
                          encryptedBlob: { type: "string", description: "Hex-encoded AES-256-GCM ciphertext" },
                          blobIv: { type: "string", minLength: HEX_IV_LENGTH, maxLength: HEX_IV_LENGTH },
                          blobAuthTag: { type: "string", minLength: HEX_AUTH_TAG_LENGTH, maxLength: HEX_AUTH_TAG_LENGTH },
                          aadVersion: { type: "integer" },
                          itemKeyVersion: { type: "integer" },
                          itemKeyId: { type: "string", format: "uuid" },
                        },
                      },
                      grant: {
                        type: "object",
                        properties: {
                          serviceAccountId: { type: "string", format: "uuid" },
                          itemKeyId: { type: "string", format: "uuid" },
                          ephemeralPublicKey: { type: "string", description: "Canonical P-256 public JWK" },
                          hkdfSalt: { type: "string", description: "Hex-encoded 32-byte salt" },
                          encryptedItemKey: { type: "string", description: "Hex-encoded wrapped ItemKey" },
                          itemKeyIv: { type: "string", minLength: HEX_IV_LENGTH, maxLength: HEX_IV_LENGTH },
                          itemKeyAuthTag: { type: "string", minLength: HEX_AUTH_TAG_LENGTH, maxLength: HEX_AUTH_TAG_LENGTH },
                          wrapVersion: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/V1Forbidden" },
            "404": { $ref: "#/components/responses/NotFound" },
            "409": {
              description: "The grant is not live (`SA_GRANT_NOT_LIVE`); the body carries `details: { status, reason }` and no ciphertext",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      error: { type: "string", enum: [API_ERROR.SA_GRANT_NOT_LIVE] },
                      details: {
                        type: "object",
                        properties: {
                          status: { type: "string", enum: [SA_GRANT_STATUS.INVALIDATED, SA_GRANT_STATUS.PAUSED] },
                          reason: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
            "429": { $ref: "#/components/responses/RateLimited" },
            "503": { description: "The access could not be audited, or the service is unavailable; nothing was served" },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "API key (prefixed with `api_`)",
        },
        saTokenAuth: {
          type: "http",
          scheme: "bearer",
          description: "Service account token (prefixed with `sa_`)",
        },
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "authjs.session-token",
          description: "Auth.js v5 session cookie (tenant OWNER/ADMIN role required for operator-token endpoints)",
        },
      },
      schemas: {
        SaGrantSummary: {
          type: "object",
          required: ["entryId", "teamId", "status", "reason"],
          properties: {
            entryId: { type: "string", format: "uuid" },
            teamId: { type: "string", format: "uuid" },
            status: { type: "string", enum: Object.values(SA_GRANT_STATUS) },
            reason: { type: ["string", "null"], enum: [...Object.values(SA_GRANT_REASON), null] },
          },
        },
        EncryptedField: {
          type: "object",
          required: ["ciphertext", "iv", "authTag"],
          properties: {
            ciphertext: { type: "string", description: "Hex-encoded AES-256-GCM ciphertext" },
            iv: { type: "string", description: "Hex-encoded 12-byte IV", minLength: HEX_IV_LENGTH, maxLength: HEX_IV_LENGTH },
            authTag: { type: "string", description: "Hex-encoded 16-byte auth tag", minLength: HEX_AUTH_TAG_LENGTH, maxLength: HEX_AUTH_TAG_LENGTH },
          },
        },
        PasswordEntry: {
          type: "object",
          properties: {
            id: { type: "string" },
            encryptedOverview: { $ref: "#/components/schemas/EncryptedField" },
            keyVersion: { type: "integer" },
            aadVersion: { type: "integer" },
            entryType: { type: "string" },
            isFavorite: { type: "boolean" },
            isArchived: { type: "boolean" },
            requireReprompt: { type: "boolean" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
            folderId: { type: ["string", "null"] },
            tagIds: { type: "array", items: { type: "string" } },
            createdAt: { type: "string", format: "date-time" },
            updatedAt: { type: "string", format: "date-time" },
            deletedAt: { type: ["string", "null"], format: "date-time" },
          },
        },
        PasswordEntryDetail: {
          allOf: [
            { $ref: "#/components/schemas/PasswordEntry" },
            {
              type: "object",
              properties: {
                encryptedBlob: { $ref: "#/components/schemas/EncryptedField" },
              },
            },
          ],
        },
        CreatePasswordInput: {
          type: "object",
          required: ["encryptedBlob", "encryptedOverview", "keyVersion"],
          properties: {
            id: { type: "string", format: "uuid", description: "Client-generated UUID" },
            encryptedBlob: { $ref: "#/components/schemas/EncryptedField" },
            encryptedOverview: { $ref: "#/components/schemas/EncryptedField" },
            keyVersion: { type: "integer", minimum: 1 },
            aadVersion: { type: "integer", minimum: 1, maximum: 1 },
            tagIds: { type: "array", items: { type: "string" } },
            folderId: { type: ["string", "null"] },
            isFavorite: { type: "boolean" },
            entryType: { type: "string" },
            requireReprompt: { type: "boolean" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
          },
        },
        UpdatePasswordInput: {
          type: "object",
          properties: {
            encryptedBlob: { $ref: "#/components/schemas/EncryptedField" },
            encryptedOverview: { $ref: "#/components/schemas/EncryptedField" },
            keyVersion: { type: "integer" },
            aadVersion: { type: "integer", minimum: 1, maximum: 1 },
            tagIds: { type: "array", items: { type: "string" } },
            folderId: { type: ["string", "null"] },
            isFavorite: { type: "boolean" },
            isArchived: { type: "boolean" },
            entryType: { type: "string" },
            requireReprompt: { type: "boolean" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
          },
        },
        Tag: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            color: { type: ["string", "null"] },
            parentId: { type: ["string", "null"] },
            passwordCount: { type: "integer" },
          },
        },
        CreateOperatorTokenInput: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 128, description: "Human-readable label, e.g. 'ngc-shj laptop 2026-04-27'" },
            expiresInDays: {
              type: "integer",
              minimum: 1,
              maximum: 90,
              default: 30,
              description: "Token lifetime in days (default: 30, max: 90)",
            },
            scope: {
              type: "string",
              enum: ["maintenance"],
              default: "maintenance",
              description: "Token scope (v1: only 'maintenance' is accepted)",
            },
          },
        },
        OperatorTokenSummary: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            prefix: { type: "string", description: "First 8 characters of the plaintext (op_ + 5 chars) for UI disambiguation" },
            name: { type: "string" },
            scope: { type: "string" },
            expiresAt: { type: "string", format: "date-time" },
            revokedAt: { type: ["string", "null"], format: "date-time" },
            lastUsedAt: { type: ["string", "null"], format: "date-time" },
            createdAt: { type: "string", format: "date-time" },
          },
        },
        OperatorTokenCreated: {
          allOf: [
            { $ref: "#/components/schemas/OperatorTokenSummary" },
            {
              type: "object",
              required: ["plaintext"],
              properties: {
                plaintext: {
                  type: "string",
                  pattern: "^op_[A-Za-z0-9_-]{43}$",
                  description: "Full token value — shown exactly once. Store securely; cannot be retrieved again.",
                },
              },
            },
          ],
        },
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "string",
              enum: Object.values(API_ERROR),
            },
            details: {
              description: "Validation tree from z.treeifyError() — present only on VALIDATION_ERROR",
            },
            lockedUntil: {
              type: ["string", "null"],
              format: "date-time",
              description: "Present only on ACCOUNT_LOCKED; null when expiry is unknown",
            },
            currentKeyVersion: {
              type: "integer",
              description: "Present only on CONFLICT (webauthn PRF CAS path)",
            },
            // No body context for RATE_LIMIT_EXCEEDED — Retry-After header carries wait duration.
          },
        },
      },
      responses: {
        Unauthorized: {
          description: "Missing or invalid API key",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
        },
        Forbidden: {
          description: "Insufficient API key scope",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
        },
        // v1-specific: every API key reaching a v1 route is gated per use for
        // the tenant's passkey requirement (PASSKEY_REQUIRED), on top of the
        // existing scope check. Service-account tokens are not user-bound and
        // are not gated. Session routes keep the shared
        // `Forbidden` response above — this gate does not apply to them.
        V1Forbidden: {
          description:
            "Insufficient API key scope, or the tenant requires a passkey the caller has not registered",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorResponse" },
              examples: {
                scopeInsufficient: { value: { error: API_ERROR.API_KEY_SCOPE_INSUFFICIENT } },
                passkeyRequired: { value: { error: API_ERROR.PASSKEY_REQUIRED } },
              },
            },
          },
        },
        NotFound: {
          description: "Resource not found",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
        },
        ValidationError: {
          description: "Validation error",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
        },
        RateLimited: {
          description: "Rate limit exceeded",
          headers: {
            "Retry-After": { schema: { type: "integer" }, description: "Seconds until rate limit resets" },
          },
          content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
        },
      },
    },
  };
}
