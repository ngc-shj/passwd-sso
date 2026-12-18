import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import {
  activeTeamRole,
  hasTeamPermission,
  requireTeamPermission,
} from "@/lib/auth/access/team-auth";
import { logAuditInTx, teamAuditBase } from "@/lib/audit/audit";
import { API_ERROR, type ApiErrorCode } from "@/lib/http/api-error-codes";
import { parseBody } from "@/lib/http/parse-body";
import { withRequestLog } from "@/lib/http/with-request-log";
import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";
import { AUDIT_ACTION, AUDIT_TARGET_TYPE, TEAM_PERMISSION } from "@/lib/constants";
import { withTeamTenantRls } from "@/lib/tenant-context";
import {
  errorResponse,
  errorResponseWithMessage,
  handleAuthError,
  notFound,
  rateLimited,
  unauthorized,
} from "@/lib/http/api-response";
import { saGrantReadLimiter, saGrantWriteLimiter } from "@/lib/security/rate-limiters";
import { hexAuthTag, hexIv, hexSalt, hexString } from "@/lib/validations/common";
import {
  canonicalEcPublicJwk,
  CURRENT_SA_GRANT_WRAP_VERSION,
  InvalidPublicKeyError,
  PrivateKeySuppliedError,
} from "@/lib/crypto/crypto-sa-grant";
import { itemKeyIdsMatch } from "@/lib/team/team-item-key";
import { classifySaGrant, teamGrantView, type SaGrantStatus } from "@/lib/team/sa-grant-status";

type RouteContext = { params: Promise<{ teamId: string; id: string }> };

const uuidSchema = z.string().uuid();

/** Wrap versions the server accepts for a stored grant. */
const SUPPORTED_SA_GRANT_WRAP_VERSIONS: ReadonlySet<number> = new Set([CURRENT_SA_GRANT_WRAP_VERSION]);

// ─── GET: the entry's grants with their status ─────────────────────────────

// GET /api/teams/[teamId]/passwords/[id]/sa-grants
async function handleGET(req: NextRequest, { params }: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }
  const userId = session.user.id;
  const { teamId, id: entryId } = await params;

  try {
    await requireTeamPermission(userId, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }

  const rl = await saGrantReadLimiter.check(`rl:team_sa_grant_read:${teamId}:${userId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  if (!uuidSchema.safeParse(entryId).success) return notFound();

  const found = await withTeamTenantRls(teamId, async (tenantId, tx) => {
    const entry = await tx.teamPasswordEntry.findUnique({
      where: { id: entryId },
      select: { teamId: true, itemKeyId: true, deletedAt: true },
    });
    if (!entry || entry.teamId !== teamId) return null;
    // No creator relation: a grant's creator is not part of this response, and
    // a required User relation reads null under a departed member's RLS.
    const grants = await tx.serviceAccountEntryGrant.findMany({
      where: { entryId, teamId, tenantId },
      select: {
        id: true,
        serviceAccountId: true,
        itemKeyId: true,
        recipientKeyFingerprint: true,
        invalidatedAt: true,
        invalidatedReason: true,
        createdAt: true,
        refreshedAt: true,
        serviceAccount: {
          select: { name: true, isActive: true, ecdhPublicKeyFingerprint: true },
        },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return { entry, grants };
  });
  if (!found) return notFound();

  return NextResponse.json({
    grants: found.grants.map((g) => teamGrantView(g, found.entry)),
  });
}

// ─── POST: create or refresh a grant ───────────────────────────────────────

// The wrap the browser computed (crypto-sa-grant.ts wrapItemKeyForServiceAccount):
// a 32-byte ItemKey sealed under the ECDH+HKDF key, so the ciphertext is 32
// bytes of hex.
const createGrantSchema = z.object({
  serviceAccountId: uuidSchema,
  itemKeyId: uuidSchema,
  recipientKeyFingerprint: hexString(32),
  ephemeralPublicKey: z.string().min(1).max(1024),
  hkdfSalt: hexSalt,
  encryptedItemKey: hexString(32),
  itemKeyIv: hexIv,
  itemKeyAuthTag: hexAuthTag,
  wrapVersion: z.number().int().refine((v) => SUPPORTED_SA_GRANT_WRAP_VERSIONS.has(v), {
    message: "unsupported wrapVersion",
  }),
}).strict();

/** A refusal raised inside the transaction (nothing is written). */
class GrantRefusal extends Error {
  constructor(readonly code: ApiErrorCode) {
    super(code);
    this.name = "GrantRefusal";
  }
}

type LockedEntryRow = { item_key_version: number; item_key_id: string | null; deleted_at: Date | null };
type LockedAccountRow = {
  is_active: boolean;
  ecdh_public_key_fingerprint: string | null;
};

// POST /api/teams/[teamId]/passwords/[id]/sa-grants
async function handlePOST(req: NextRequest, { params }: RouteContext) {
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorized();
  }
  const userId = session.user.id;
  const { teamId, id: entryId } = await params;

  try {
    await requireTeamPermission(userId, teamId, TEAM_PERMISSION.TEAM_UPDATE, req);
  } catch (e) {
    return handleAuthError(e);
  }

  // @stepup id:team-entry-sa-grant-post method:POST
  const stepUpError = await requireRecentCurrentAuthMethod(req, userId);
  if (stepUpError) return stepUpError;

  const rl = await saGrantWriteLimiter.check(`rl:team_sa_grant_write:${teamId}:${userId}`);
  if (!rl.allowed) return rateLimited(rl.retryAfterMs);

  if (!uuidSchema.safeParse(entryId).success) return notFound();

  const parsed = await parseBody(req, createGrantSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // The ephemeral key is stored in canonical form; a private key or a
  // malformed point is a 400 whose message never carries the input.
  let ephemeralPublicKey: string;
  try {
    ephemeralPublicKey = await canonicalEcPublicJwk(body.ephemeralPublicKey);
  } catch (err) {
    if (err instanceof PrivateKeySuppliedError) {
      return errorResponseWithMessage(API_ERROR.VALIDATION_ERROR, "PrivateKeySupplied");
    }
    if (err instanceof InvalidPublicKeyError) {
      return errorResponseWithMessage(API_ERROR.VALIDATION_ERROR, "InvalidPublicKey");
    }
    throw err;
  }
  const fingerprint = body.recipientKeyFingerprint.toLowerCase();

  let outcome: { id: string; created: boolean; status: SaGrantStatus };
  try {
    outcome = await withTeamTenantRls(teamId, async (tenantId, tx) => {
      // Lock order: entry FOR UPDATE (serialises with every item_key_id writer),
      // then the SA FOR SHARE (a concurrent key re-registration either commits
      // first, and the fingerprint check below sees it, or waits for this
      // transaction and its trigger then sees the committed grant).
      const [entry] = await tx.$queryRaw<LockedEntryRow[]>`
        SELECT item_key_version, item_key_id, deleted_at
          FROM team_password_entries
         WHERE id = ${entryId}::uuid AND team_id = ${teamId}::uuid
         FOR UPDATE
      `;
      if (!entry) throw new GrantRefusal(API_ERROR.NOT_FOUND);

      const [account] = await tx.$queryRaw<LockedAccountRow[]>`
        SELECT is_active, ecdh_public_key_fingerprint
          FROM service_accounts
         WHERE id = ${body.serviceAccountId}::uuid
           AND team_id = ${teamId}::uuid
           AND tenant_id = ${tenantId}::uuid
         FOR SHARE
      `;
      if (!account) throw new GrantRefusal(API_ERROR.NOT_FOUND);

      // The actor's authority under the locks: a demotion committed since
      // requireTeamPermission must not let the write through.
      const role = await activeTeamRole(tx, teamId, userId);
      if (!role || !hasTeamPermission(role, TEAM_PERMISSION.TEAM_UPDATE)) {
        throw new GrantRefusal(API_ERROR.ACTOR_NOT_PERMITTED);
      }

      if (entry.item_key_version < 1) throw new GrantRefusal(API_ERROR.ENTRY_UPGRADE_REQUIRED);
      if (!account.is_active) throw new GrantRefusal(API_ERROR.SA_INACTIVE);
      // A rekey or key re-registration since the client read them: a 409 here,
      // not a raw 23514 from the guard trigger.
      if (
        !itemKeyIdsMatch(entry.item_key_id, body.itemKeyId) ||
        account.ecdh_public_key_fingerprint === null ||
        account.ecdh_public_key_fingerprint.toLowerCase() !== fingerprint
      ) {
        throw new GrantRefusal(API_ERROR.SA_GRANT_STALE_INPUT);
      }

      // The written grant judged by the single adjudicator under the locks: a
      // grant on a trashed entry is stored but paused until the entry is
      // restored.
      const { status } = classifySaGrant(
        {
          itemKeyId: body.itemKeyId,
          recipientKeyFingerprint: fingerprint,
          invalidatedAt: null,
          invalidatedReason: null,
        },
        { itemKeyId: entry.item_key_id, deletedAt: entry.deleted_at },
        { isActive: account.is_active, ecdhPublicKeyFingerprint: account.ecdh_public_key_fingerprint },
      );

      const wrap = {
        itemKeyId: body.itemKeyId,
        recipientKeyFingerprint: fingerprint,
        ephemeralPublicKey,
        hkdfSalt: body.hkdfSalt.toLowerCase(),
        encryptedItemKey: body.encryptedItemKey.toLowerCase(),
        itemKeyIv: body.itemKeyIv.toLowerCase(),
        itemKeyAuthTag: body.itemKeyAuthTag.toLowerCase(),
        wrapVersion: body.wrapVersion,
      };

      const existing = await tx.serviceAccountEntryGrant.findUnique({
        where: { serviceAccountId_entryId: { serviceAccountId: body.serviceAccountId, entryId } },
        select: { id: true, recipientKeyFingerprint: true },
      });

      if (existing) {
        await tx.serviceAccountEntryGrant.update({
          where: { id: existing.id },
          data: {
            ...wrap,
            invalidatedAt: null,
            invalidatedReason: null,
            refreshedAt: new Date(),
            refreshedById: userId,
          },
          select: { id: true },
        });
        await logAuditInTx(tx, tenantId, {
          ...teamAuditBase(req, userId, teamId),
          action: AUDIT_ACTION.SA_ENTRY_GRANT_REFRESH,
          targetType: AUDIT_TARGET_TYPE.TEAM_PASSWORD_ENTRY,
          targetId: entryId,
          metadata: {
            grantId: existing.id,
            serviceAccountId: body.serviceAccountId,
            fingerprint,
            ...(existing.recipientKeyFingerprint.toLowerCase() !== fingerprint
              ? { previousFingerprint: existing.recipientKeyFingerprint }
              : {}),
          },
        });
        return { id: existing.id, created: false, status };
      }

      const created = await tx.serviceAccountEntryGrant.create({
        data: {
          tenantId,
          teamId,
          serviceAccountId: body.serviceAccountId,
          entryId,
          createdById: userId,
          ...wrap,
        },
        select: { id: true },
      });
      await logAuditInTx(tx, tenantId, {
        ...teamAuditBase(req, userId, teamId),
        action: AUDIT_ACTION.SA_ENTRY_GRANT_CREATE,
        targetType: AUDIT_TARGET_TYPE.TEAM_PASSWORD_ENTRY,
        targetId: entryId,
        metadata: { grantId: created.id, serviceAccountId: body.serviceAccountId, fingerprint },
      });
      return { id: created.id, created: true, status };
    });
  } catch (e) {
    if (e instanceof GrantRefusal) {
      return errorResponse(e.code);
    }
    throw e;
  }

  return NextResponse.json(
    { id: outcome.id, serviceAccountId: body.serviceAccountId, status: outcome.status },
    { status: outcome.created ? 201 : 200 },
  );
}

export const GET = withRequestLog(handleGET);
export const POST = withRequestLog(handlePOST);
