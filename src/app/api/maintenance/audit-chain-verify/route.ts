/**
 * GET /api/maintenance/audit-chain-verify?tenantId=<uuid>&from=<date>&to=<date>
 *
 * Walks the audit hash chain for a tenant and verifies integrity.
 * Detects tampered rows and chain_seq gaps.
 * Authenticated via per-operator op_* token (mint via /dashboard/tenant/operator-tokens).
 *
 * The query `tenantId` is the TARGET tenant being chain-verified. The
 * operator must be admin in that target tenant (their token's tenant binding
 * is independent — multi-tenant operators mint a token per tenant).
 *
 * See docs/security/audit-chain-threat-model.md#retention-purge-interaction:
 * a retention purge removes a prefix of the chain and records
 * on the anchor the last seq it removed and that row's hash. The default walk
 * starts after that watermark, seeded from the recorded hash, so a purged chain
 * verifies; rows deleted any other way still break the walk (broken link, gap,
 * coverage shortfall), and chained rows surviving at or below the watermark are
 * reported as PURGE_WATERMARK_INCONSISTENT.
 *
 * A walk that covers less than the range it was asked to verify never reports
 * ok:true: `incomplete` compares how far the walk actually got against toSeq
 * unconditionally, and a missing anchor is only benign when no chained row
 * survives.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { verifyAdminToken } from "@/lib/auth/tokens/admin-token";
import { createRateLimiter } from "@/lib/security/rate-limit";
import { checkRateLimitOrFail } from "@/lib/security/rate-limit-audit";
import { logAuditAsync, tenantAuditBase } from "@/lib/audit/audit";
import { AUDIT_ACTION, ACTOR_TYPE } from "@/lib/constants/audit/audit";
import { withBypassRls } from "@/lib/tenant-rls";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";
import { requireMaintenanceOperator } from "@/lib/auth/access/maintenance-auth";
import { withRequestLog } from "@/lib/http/with-request-log";
import { errorResponse, forbidden } from "@/lib/http/api-response";
import { API_ERROR } from "@/lib/http/api-error-codes";
import { parseQuery } from "@/lib/http/parse-body";
import {
  verifyChainRows,
  chainWalkStart,
  CHAIN_VERIFY_REASON,
  type ChainVerifyReason,
} from "@/lib/audit/audit-chain-verify";
import { MS_PER_DAY } from "@/lib/constants/time";
import { RATE_WINDOW_MS } from "@/lib/validations/common.server";

// Fail-closed on Redis error; the tenant-scoped key uses the operator-token's
// bound tenant (auth.tenantId), not the caller-supplied query param.
const rateLimiter = createRateLimiter({
  windowMs: RATE_WINDOW_MS,
  max: 3,
  failClosedOnRedisError: true,
});

const FIVE_YEARS_MS = 5 * 365 * MS_PER_DAY;
const MAX_ROWS_PER_REQUEST = 10_000;

function buildQuerySchema() {
  const now = new Date();
  return z
    .object({
      tenantId: z.string().uuid(),
      from: z.coerce
        .date()
        .min(new Date(now.getTime() - FIVE_YEARS_MS), { message: "from is too far in the past" })
        .optional(),
      to: z.coerce.date().max(now, { message: "to must not be in the future" }).optional(),
    })
    .refine(
      (data) => {
        if (data.from && data.to) return data.from < data.to;
        return true;
      },
      { message: "from must be before to" },
    );
}

interface ChainRowRaw {
  id: string;
  created_at: Date;
  chain_seq: string;
  event_hash: Uint8Array;
  chain_prev_hash: Uint8Array;
  metadata: unknown;
}

interface ChainRow {
  id: string;
  created_at: Date;
  chain_seq: string;
  event_hash: Buffer;
  chain_prev_hash: Buffer;
  metadata: unknown;
}

function toChainRow(raw: ChainRowRaw): ChainRow {
  return {
    ...raw,
    event_hash: Buffer.from(raw.event_hash),
    chain_prev_hash: Buffer.from(raw.chain_prev_hash),
  };
}

interface AnchorRow {
  chain_seq: string;
  // The chain head as recorded when the last row was appended. This is the one
  // value an attacker who rewrites every row and re-hashes the chain from
  // genesis does not get to move by editing audit_logs alone.
  prev_hash: Uint8Array;
  purged_up_to_seq: string;
  purged_up_to_hash: Uint8Array | null;
}

interface SeqBoundRow {
  chain_seq: string | null;
}

async function handleGET(req: NextRequest) {
  const authResult = await verifyAdminToken(req);
  if (!authResult.ok) {
    return authResult.response;
  }
  const { auth } = authResult;

  const blocked = await checkRateLimitOrFail({
    req,
    limiter: rateLimiter,
    key: `rl:maintenance:chain-verify:${auth.tenantId}`,
    scope: "maintenance.chain_verify",
    userId: auth.subjectUserId,
    tenantId: auth.tenantId,
  });
  if (blocked) return blocked;

  const querySchema = buildQuerySchema();
  const result = parseQuery(req, querySchema);
  if (!result.ok) return result.response;
  const { tenantId, from, to } = result.data;

  // Operator-token boundary: a token is bound to a single tenant. Reject
  // cross-tenant chain-verify requests; multi-tenant operators must mint
  // a separate token per tenant they need to verify.
  if (auth.tenantId !== tenantId) {
    return forbidden();
  }

  // Operator must be admin in the (token's) target tenant being verified
  const op = await requireMaintenanceOperator(auth.subjectUserId, { tenantId });
  if (!op.ok) return op.response;
  const membership = op.operator;

  // A verdict reached before any walk: audited and answered the same way.
  const failBeforeWalk = async (reason: ChainVerifyReason) => {
    await logAuditAsync({
      ...tenantAuditBase(req, auth.subjectUserId, membership.tenantId),
      actorType: ACTOR_TYPE.HUMAN,
      action: AUDIT_ACTION.AUDIT_CHAIN_VERIFY,
      metadata: {
        tokenSubjectUserId: auth.subjectUserId,
        tokenId: auth.tokenId,
        targetTenantId: tenantId,
        ok: false,
        reason,
        totalVerified: 0,
      },
    });
    return NextResponse.json({
      ok: false,
      reason,
      truncated: false,
      walkedThrough: 0,
      firstTamperedSeq: null,
      firstGapAfterSeq: null,
      firstTimestampViolationSeq: null,
      totalVerified: 0,
    });
  };

  // Every read the walk depends on. Each runs in its own transaction, so a
  // retention purge committing between them can leave the anchor read before
  // the purge and the rows after it; the caller re-reads when the watermark moved.
  const readWalkInputs = async () => {
    // Read the anchor row to get the snapshot upper bound
    const anchors = await withBypassRls(
      prisma,
      async (tx) =>
        tx.$queryRawUnsafe<AnchorRow[]>(
          `SELECT chain_seq, prev_hash, purged_up_to_seq, purged_up_to_hash
           FROM audit_chain_anchors WHERE tenant_id = $1`,
          tenantId,
        ),
      BYPASS_GRANT.AUDIT_CHAIN_VERIFY_ANCHOR_READ,
    );

    if (!anchors.length) {
      // No anchor is only benign when the tenant has no chained rows at all.
      // An anchor that vanished while chained rows survive is indistinguishable
      // from "never anchored" on the anchor read alone, and answering ok:true
      // there would report VALID having verified nothing.
      const chainedRows = await withBypassRls(
        prisma,
        async (tx) =>
          tx.$queryRawUnsafe<{ count: bigint }[]>(
            `SELECT COUNT(*) AS count
             FROM audit_logs
             WHERE tenant_id = $1
               AND chain_seq IS NOT NULL`,
            tenantId,
          ),
        BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS,
      );
      if (Number(chainedRows[0]?.count ?? 0) > 0) {
        return failBeforeWalk(CHAIN_VERIFY_REASON.ANCHOR_MISSING);
      }
      return NextResponse.json({ ok: true, totalVerified: 0 });
    }

    const anchorSeq = Number(anchors[0].chain_seq);
    const anchorPrevHash = anchors[0].prev_hash;
    const purgedUpToSeq = Number(anchors[0].purged_up_to_seq);

    // The retained chain starts after the purge watermark. The retention purge
    // deletes the whole prefix it records, so a chained row at or below the
    // watermark means the watermark was moved by something else.
    const start = chainWalkStart({ seq: purgedUpToSeq, hash: anchors[0].purged_up_to_hash });
    if (start === null) {
      return failBeforeWalk(CHAIN_VERIFY_REASON.PURGE_WATERMARK_INCONSISTENT);
    }
    if (purgedUpToSeq > 0) {
      const belowWatermark = await withBypassRls(
        prisma,
        async (tx) =>
          tx.$queryRawUnsafe<{ count: bigint }[]>(
            `SELECT COUNT(*) AS count
             FROM audit_logs
             WHERE tenant_id = $1
               AND chain_seq IS NOT NULL
               AND chain_seq <= $2`,
            tenantId,
            BigInt(purgedUpToSeq),
          ),
        BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS,
      );
      if (Number(belowWatermark[0]?.count ?? 0) > 0) {
        return failBeforeWalk(CHAIN_VERIFY_REASON.PURGE_WATERMARK_INCONSISTENT);
      }
    }

    // Determine the from_seq boundary
    let fromSeq = start.fromSeq;
    if (from) {
      const fromRows = await withBypassRls(
        prisma,
        async (tx) =>
          tx.$queryRawUnsafe<SeqBoundRow[]>(
            `SELECT MIN(chain_seq) AS chain_seq
             FROM audit_logs
             WHERE tenant_id = $1
               AND chain_seq IS NOT NULL
               AND created_at >= $2`,
            tenantId,
            from,
          ),
        BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS,
      );
      const minSeq = fromRows[0]?.chain_seq;
      if (minSeq != null) {
        fromSeq = Math.max(Number(minSeq), start.fromSeq);
      }
    }

    // Determine the to_seq boundary
    let toSeq = anchorSeq;
    if (to) {
      const toRows = await withBypassRls(
        prisma,
        async (tx) =>
          tx.$queryRawUnsafe<SeqBoundRow[]>(
            `SELECT MAX(chain_seq) AS chain_seq
             FROM audit_logs
             WHERE tenant_id = $1
               AND chain_seq IS NOT NULL
               AND created_at <= $2`,
            tenantId,
            to,
          ),
        BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS,
      );
      const maxSeq = toRows[0]?.chain_seq;
      if (maxSeq != null) {
        toSeq = Math.min(toSeq, Number(maxSeq));
      }
    }

    // Load the prevHash seed for partial walks (a walk starting past the retained
    // chain's first row needs the hash of seq - 1)
    let seedPrevHash: Buffer = start.seedPrevHash;
    if (fromSeq > start.fromSeq) {
      const seedRows = await withBypassRls(
        prisma,
        async (tx) =>
          tx.$queryRawUnsafe<{ event_hash: Uint8Array }[]>(
            `SELECT event_hash
             FROM audit_logs
             WHERE tenant_id = $1
               AND chain_seq = $2`,
            tenantId,
            BigInt(fromSeq - 1),
          ),
        BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS,
      );
      if (!seedRows[0]?.event_hash) {
        return errorResponse(API_ERROR.AUDIT_CHAIN_SEED_NOT_FOUND);
      }
      seedPrevHash = Buffer.from(seedRows[0].event_hash);
    }

    const rows = await withBypassRls(
      prisma,
      async (tx) =>
        tx.$queryRawUnsafe<ChainRowRaw[]>(
          `SELECT id, tenant_id, created_at,
                  chain_seq, event_hash, chain_prev_hash, metadata
           FROM audit_logs
           WHERE tenant_id = $1
             AND chain_seq IS NOT NULL
             AND chain_seq >= $2
             AND chain_seq <= $3
           ORDER BY chain_seq ASC
           LIMIT $4`,
          tenantId,
          BigInt(fromSeq),
          BigInt(toSeq),
          MAX_ROWS_PER_REQUEST,
        ).then((rawRows) => rawRows.map(toChainRow)),
      BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS,
    );

    return { anchorSeq, anchorPrevHash, purgedUpToSeq, start, fromSeq, toSeq, seedPrevHash, rows };
  };

  const readWatermark = async () => {
    const [row] = await withBypassRls(
      prisma,
      async (tx) =>
        tx.$queryRawUnsafe<Array<{ purged_up_to_seq: string }>>(
          `SELECT purged_up_to_seq FROM audit_chain_anchors WHERE tenant_id = $1`,
          tenantId,
        ),
      BYPASS_GRANT.AUDIT_CHAIN_VERIFY_ANCHOR_READ,
    );
    return row === undefined ? undefined : Number(row.purged_up_to_seq);
  };

  let inputs = await readWalkInputs();
  for (let reread = 0; !(inputs instanceof Response) && reread < 2; reread++) {
    if ((await readWatermark()) === inputs.purgedUpToSeq) break;
    inputs = await readWalkInputs();
  }
  if (inputs instanceof Response) return inputs;
  const { anchorSeq, anchorPrevHash, purgedUpToSeq, start, fromSeq, toSeq, seedPrevHash, rows } = inputs;

  // The walk lives in @/lib/audit/audit-chain-verify so the periodic worker
  // reaches the same verdict from the same code. One predicate with two
  // implementations gets decided by whichever one you happen to ask.
  const {
    ok,
    reason,
    totalVerified,
    walkedThrough,
    verifiedUpToSeq,
    truncated,
    anchorChecked,
    firstTamperedSeq,
    firstGapAfterSeq,
    firstTimestampViolationSeq,
    firstBrokenLinkSeq,
  } = verifyChainRows({
    rows,
    seedPrevHash,
    fromSeq,
    toSeq,
    anchorPrevHash,
    // The anchor's head hash attests to the retained chain up to anchorSeq, so
    // only a walk spanning exactly that range is expected to end on it.
    anchorComparable: fromSeq === start.fromSeq && toSeq === anchorSeq,
    rowCap: MAX_ROWS_PER_REQUEST,
  });


  await logAuditAsync({
    ...tenantAuditBase(req, auth.subjectUserId, membership.tenantId),
    actorType: ACTOR_TYPE.HUMAN,
    action: AUDIT_ACTION.AUDIT_CHAIN_VERIFY,
    metadata: {
      tokenSubjectUserId: auth.subjectUserId,
      tokenId: auth.tokenId,
      targetTenantId: tenantId,
      ok,
      reason,
      totalVerified,
      truncated,
      verifiedUpToSeq,
      firstTamperedSeq,
      firstGapAfterSeq,
      firstTimestampViolationSeq,
      firstBrokenLinkSeq,
      anchorChecked,
      purgedUpToSeq,
    },
  });

  return NextResponse.json({
    ok,
    truncated,
    walkedThrough,
    ...(reason ? { reason } : {}),
    ...(verifiedUpToSeq !== undefined ? { verifiedUpToSeq } : {}),
    firstTamperedSeq,
    firstGapAfterSeq,
    firstTimestampViolationSeq,
    firstBrokenLinkSeq,
    // Tells an operator whether the head-hash comparison actually ran: a
    // partial range cannot end on the anchor, so a green result from one says
    // less than a green result from a full walk.
    anchorChecked,
    // Rows up to here were removed by retention; the walk starts after them.
    purgedUpToSeq,
    totalVerified,
  });
}

export const GET = withRequestLog(handleGET);
