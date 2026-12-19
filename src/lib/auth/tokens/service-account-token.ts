import type { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getLogger } from "@/lib/logger";
import { isSaTokenCreatorAccepted, saTokenCreatorVerdicts } from "@/lib/tenant/sa-token-creator-authority";
import { hashToken } from "@/lib/crypto/crypto-server";
import { withBypassRls } from "@/lib/tenant-rls";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import {
  SA_TOKEN_PREFIX,
  SA_TOKEN_SCOPE,
  SA_TOKEN_LAST_USED_THROTTLE_MS,
  type SaTokenScope,
} from "@/lib/constants/auth/service-account";

// ─── Types ───────────────────────────────────────────────────

export interface ValidatedServiceAccountToken {
  tokenId: string;
  serviceAccountId: string;
  tenantId: string;
  scopes: SaTokenScope[];
}

export type SaTokenValidationError =
  | "INVALID_TOKEN_TYPE"
  | "SA_TOKEN_INVALID"
  | "SA_TOKEN_REVOKED"
  | "SA_TOKEN_EXPIRED"
  | "SA_INACTIVE";

export type SaTokenValidationResult =
  | { ok: true; data: ValidatedServiceAccountToken }
  | { ok: false; error: SaTokenValidationError };

// ─── Helpers ─────────────────────────────────────────────────

function extractBearer(req: NextRequest): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m?.[1]?.trim() ?? null;
}

const ALLOWED_SCOPES = new Set<string>(Object.values(SA_TOKEN_SCOPE));

/** Parse CSV scope string into typed array. Unknown scopes are dropped, duplicates deduped. */
export function parseSaTokenScopes(csv: string): SaTokenScope[] {
  const out = new Set<SaTokenScope>();
  for (const raw of csv.split(",")) {
    const s = raw.trim();
    if (s && ALLOWED_SCOPES.has(s)) {
      out.add(s as SaTokenScope);
    }
  }
  return [...out];
}

export function hasSaTokenScope(
  scopes: SaTokenScope[],
  required: SaTokenScope,
): boolean {
  return scopes.includes(required);
}

// ─── Validation ──────────────────────────────────────────────

/**
 * What the validator reads per token. The select is spelled inline at the read
 * (static checks follow its relations only there); the read is typed with this
 * row, so dropping a field there is a type error. Test fixtures are typed with it.
 */
type SaTokenValidateSelect = {
  id: true;
  serviceAccountId: true;
  tenantId: true;
  scope: true;
  expiresAt: true;
  revokedAt: true;
  lastUsedAt: true;
  createdById: true;
  createdAt: true;
  issuedVia: true;
  creatorUnrecorded: true;
  serviceAccount: { select: { isActive: true; tenantId: true; teamId: true } };
};

export type SaTokenValidateRow = Prisma.ServiceAccountTokenGetPayload<{ select: SaTokenValidateSelect }>;

/** The token's own state: revoked, expired, inactive SA or a tenant mismatch. */
function stateRefusal(token: SaTokenValidateRow): SaTokenValidationError | null {
  if (token.revokedAt) return "SA_TOKEN_REVOKED";
  if (!token.expiresAt || token.expiresAt.getTime() <= Date.now()) return "SA_TOKEN_EXPIRED";
  if (!token.serviceAccount.isActive) return "SA_INACTIVE";
  // Defensive tenant-boundary check: the token's tenantId and its parent SA's
  // own tenantId must agree. Normal issuance keeps them consistent; a mismatch
  // means a corrupted / migration-broken row. Fail closed (don't process the
  // request under the token's tenant for an SA owned by another tenant) and
  // collapse into SA_TOKEN_INVALID so callers cannot probe cross-tenant SA ids.
  if (token.serviceAccount.tenantId !== token.tenantId) return "SA_TOKEN_INVALID";
  return null;
}

/**
 * Validate a service account token from the Authorization header.
 * Only accepts tokens with the `sa_` prefix.
 * Also verifies that the parent ServiceAccount is active and that the token's
 * creator still holds the authority it was issued under
 * (saTokenCreatorVerdicts; team-admin-service-accounts plan C4).
 */
export async function validateServiceAccountToken(
  req: NextRequest,
): Promise<SaTokenValidationResult> {
  const plaintext = extractBearer(req);
  if (!plaintext) {
    return { ok: false, error: "INVALID_TOKEN_TYPE" };
  }

  if (!plaintext.startsWith(SA_TOKEN_PREFIX)) {
    return { ok: false, error: "INVALID_TOKEN_TYPE" };
  }

  const tokenHash = hashToken(plaintext);

  const found = await withBypassRls(prisma, async (tx) => {
    const token: SaTokenValidateRow | null = await tx.serviceAccountToken.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        serviceAccountId: true,
        tenantId: true,
        scope: true,
        expiresAt: true,
        revokedAt: true,
        lastUsedAt: true,
        createdById: true,
        createdAt: true,
        issuedVia: true,
        creatorUnrecorded: true,
        serviceAccount: {
          select: { isActive: true, tenantId: true, teamId: true },
        },
      },
    });
    const refusal = token ? stateRefusal(token) : "SA_TOKEN_INVALID";
    if (!token || refusal !== null) return { token, refusal, verdict: undefined };
    // The creator's authority, read only for a token that is otherwise usable.
    const verdicts = await saTokenCreatorVerdicts(tx, token.tenantId, [token]);
    return { token, refusal, verdict: verdicts.get(token.id) };
  },
  BYPASS_GRANT.SERVICE_ACCOUNT_TOKEN_VALIDATE);

  const { token } = found;
  if (!token || found.refusal !== null) {
    return { ok: false, error: found.refusal ?? "SA_TOKEN_INVALID" };
  }
  if (!isSaTokenCreatorAccepted(found.verdict)) {
    // Answered as a revoked token: the caller learns nothing about why. No
    // audit row and no lastUsedAt write; the log names the token, not its
    // prefix or hash.
    getLogger().warn(
      { tokenId: token.id, reason: found.verdict ?? "missing_verdict" },
      "sa_token.creator_unauthorized",
    );
    return { ok: false, error: "SA_TOKEN_REVOKED" };
  }

  // Throttled lastUsedAt update (non-blocking)
  const shouldUpdate =
    !token.lastUsedAt ||
    Date.now() - token.lastUsedAt.getTime() > SA_TOKEN_LAST_USED_THROTTLE_MS;
  if (shouldUpdate) {
    void withBypassRls(prisma, async (tx) =>
      tx.serviceAccountToken.update({
        where: { id: token.id },
        data: { lastUsedAt: new Date() },
      }),
    BYPASS_GRANT.SERVICE_ACCOUNT_TOKEN_VALIDATE).catch(() => {});
  }

  return {
    ok: true,
    data: {
      tokenId: token.id,
      serviceAccountId: token.serviceAccountId,
      tenantId: token.tenantId,
      scopes: parseSaTokenScopes(token.scope),
    },
  };
}
