/**
 * Real-DB tests for the retention purge watermark and the purge's own audit row.
 *
 * - audit_log_purge deletes a prefix of the chain and records, on the anchor,
 *   the last seq it removed and that row's event_hash — under the production
 *   grants of both callers (the retention worker and the maintenance route).
 * - Both callers enqueue AUDIT_LOG_PURGE in the purging transaction: when the
 *   audit row cannot be written, the deletion rolls back with it.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import {
  createTestContext,
  expectBypassRefusal,
  inRetentionSweepTx,
  setBypassRlsGucs,
  type TestContext,
} from "./helpers";
import { buildChainInput, computeCanonicalBytes, computeEventHash } from "@/lib/audit/audit-chain";
import { sweepAuditLogs, grantForEntry } from "@/workers/retention-gc-worker/sweep";
import { RETENTION_REGISTRY, type PerTenantFnEntry } from "@/workers/retention-gc-worker/registry";
import { BYPASS_GRANT } from "@/lib/tenant-rls-grants";

let currentTenantId = "";
let currentUserId = "";

const { failAuditInTx } = vi.hoisted(() => ({ failAuditInTx: { on: false } }));

vi.mock("@/lib/auth/tokens/admin-token", () => ({
  verifyAdminToken: vi.fn(async () => ({
    ok: true,
    auth: { subjectUserId: currentUserId, tenantId: currentTenantId, tokenId: "op-it", scopes: ["maintenance"] },
  })),
}));
vi.mock("@/lib/auth/access/maintenance-auth", () => ({
  requireMaintenanceOperator: vi.fn(async () => ({
    ok: true,
    operator: { tenantId: currentTenantId, role: "ADMIN" },
  })),
}));
vi.mock("@/lib/security/rate-limit", () => ({
  createRateLimiter: () => ({ check: async () => ({ allowed: true }), clear: () => {} }),
}));
// The real logAuditInTx, with a switch that makes it throw after the purge ran
// in the same transaction — the crash the in-transaction audit exists for.
vi.mock("@/lib/audit/audit", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown> & {
    logAuditInTx: (...args: unknown[]) => Promise<void>;
  };
  return {
    ...actual,
    logAuditInTx: async (...args: unknown[]) => {
      if (failAuditInTx.on) throw new Error("simulated outbox failure");
      return actual.logAuditInTx(...args);
    },
  };
});

import { POST } from "@/app/api/maintenance/purge-audit-logs/route";

const auditLogsEntry = RETENTION_REGISTRY.find((e): e is PerTenantFnEntry => e.kind === "PER_TENANT_FN")!;
const DAY_MS = 86_400_000;

interface Anchor {
  chain_seq: string;
  prev_hash: Uint8Array;
  purged_up_to_seq: string;
  purged_up_to_hash: Uint8Array | null;
}

describe("audit_log_purge watermark and purge audit atomicity", () => {
  let ctx: TestContext;
  let tenantId: string;
  let userId: string;

  beforeAll(async () => {
    ctx = await createTestContext();
  });
  afterAll(async () => {
    await ctx.cleanup();
  });
  beforeEach(async () => {
    failAuditInTx.on = false;
    tenantId = await ctx.createTenant();
    userId = await ctx.createUser(tenantId);
    currentTenantId = tenantId;
    currentUserId = userId;
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(
        `UPDATE tenants SET audit_chain_enabled = true, audit_log_retention_days = 30 WHERE id = $1::uuid`,
        tenantId,
      );
    });
  });
  afterEach(async () => {
    await ctx.deleteTestData(tenantId);
  });

  /** Chained SYSTEM rows, one per age (days ago), seq 1..n; returns their event hashes. */
  async function insertChain(agesInDays: number[]): Promise<Buffer[]> {
    const hashes: Buffer[] = [];
    let prevHash: Buffer = Buffer.from([0x00]);
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(
        `INSERT INTO audit_chain_anchors (tenant_id, chain_seq, prev_hash, updated_at)
         VALUES ($1::uuid, 0, '\\x00'::bytea, now())`,
        tenantId,
      );
      for (const [index, days] of agesInDays.entries()) {
        const id = randomUUID();
        const seq = BigInt(index + 1);
        const createdAt = new Date(Date.now() - days * DAY_MS);
        const metadata = { seq: index + 1 };
        const eventHash = computeEventHash(
          prevHash,
          computeCanonicalBytes(buildChainInput({ id, createdAt, chainSeq: seq, prevHash, payload: metadata })),
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO audit_logs (id, tenant_id, scope, action, user_id, actor_type, metadata, created_at,
                                   chain_seq, event_hash, chain_prev_hash)
           VALUES ($1::uuid, $2::uuid, 'TENANT', 'AUTH_LOGIN', $3::uuid, 'SYSTEM', $4::jsonb, $5::timestamptz,
                   $6, $7, $8)`,
          id,
          tenantId,
          userId,
          JSON.stringify(metadata),
          createdAt.toISOString(),
          seq,
          eventHash,
          prevHash,
        );
        hashes.push(eventHash);
        prevHash = eventHash;
      }
      await tx.$executeRawUnsafe(
        `UPDATE audit_chain_anchors SET chain_seq = $1, prev_hash = $2 WHERE tenant_id = $3::uuid`,
        BigInt(agesInDays.length),
        prevHash,
        tenantId,
      );
    });
    return hashes;
  }

  async function readAnchor(): Promise<Anchor> {
    const rows = await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<Anchor[]>(
        `SELECT chain_seq, prev_hash, purged_up_to_seq, purged_up_to_hash FROM audit_chain_anchors WHERE tenant_id = $1::uuid`,
        tenantId,
      );
    });
    return rows[0];
  }

  async function chainedSeqs(): Promise<number[]> {
    const rows = await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<{ chain_seq: bigint }[]>(
        `SELECT chain_seq FROM audit_logs WHERE tenant_id = $1::uuid AND chain_seq IS NOT NULL ORDER BY chain_seq`,
        tenantId,
      );
    });
    return rows.map((r) => Number(r.chain_seq));
  }

  async function purgeAuditRows(): Promise<Array<{ metadata: Record<string, unknown>; actorType: string }>> {
    const rows = await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      return tx.$queryRawUnsafe<{ payload: { metadata: Record<string, unknown>; actorType: string } }[]>(
        `SELECT payload FROM audit_outbox WHERE tenant_id = $1::uuid AND payload->>'action' = 'AUDIT_LOG_PURGE'`,
        tenantId,
      );
    });
    return rows.map((r) => r.payload);
  }

  function purgeRequest(): NextRequest {
    return new NextRequest("http://localhost/api/maintenance/purge-audit-logs", {
      method: "POST",
      headers: { authorization: "Bearer op_it", "content-type": "application/json", "x-forwarded-for": "10.0.0.1" },
      body: JSON.stringify({ retentionDays: 30 }),
    });
  }

  it("worker: purges the chain prefix, records the watermark and writes AUDIT_LOG_PURGE naming it", async () => {
    const hashes = await insertChain([60, 50, 40, 5, 1]);

    const deleted = await inRetentionSweepTx(ctx.su.prisma, (tx) => sweepAuditLogs(tx, auditLogsEntry), grantForEntry(auditLogsEntry));

    expect(deleted).toBe(3);
    expect(await chainedSeqs()).toEqual([4, 5]);
    const anchor = await readAnchor();
    expect(anchor.purged_up_to_seq).toBe(3n);
    expect(Buffer.from(anchor.purged_up_to_hash!).equals(hashes[2])).toBe(true);
    const audits = await purgeAuditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0].actorType).toBe("SYSTEM");
    expect(audits[0].metadata).toMatchObject({ purgedCount: 3, purgedUpToSeq: "3", triggeredBy: "retention-gc-worker" });
  });

  it("keeps an old chained row that sits after a newer one, so the retained chain has no hole", async () => {
    // seq 2 is recent; seq 3 is old but after it. Only seq 1 may go.
    await insertChain([60, 5, 40, 1]);

    const deleted = await inRetentionSweepTx(ctx.su.prisma, (tx) => sweepAuditLogs(tx, auditLogsEntry), grantForEntry(auditLogsEntry));

    expect(deleted).toBe(1);
    expect(await chainedSeqs()).toEqual([2, 3, 4]);
    expect((await readAnchor()).purged_up_to_seq).toBe(1n);
  });

  it("takes the watermark from the first kept row, so a row a pre-watermark purge removed does not stop it", async () => {
    // Before the watermark existed, a purge deleted by age alone; seq 3 is gone.
    const hashes = await insertChain([60, 50, 40, 1]);
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(`DELETE FROM audit_logs WHERE tenant_id = $1::uuid AND chain_seq = 3`, tenantId);
    });

    const deleted = await inRetentionSweepTx(ctx.su.prisma, (tx) => sweepAuditLogs(tx, auditLogsEntry), grantForEntry(auditLogsEntry));

    expect(deleted).toBe(2);
    expect(await chainedSeqs()).toEqual([4]);
    const anchor = await readAnchor();
    expect(anchor.purged_up_to_seq).toBe(3n);
    expect(Buffer.from(anchor.purged_up_to_hash!).equals(hashes[2])).toBe(true);
  });

  it("purges a tenant whose chain head an earlier purge removed, and the other tenants in the same sweep", async () => {
    // Tenant 1: seq 1-2 were deleted before the watermark existed, nothing new has expired.
    const hashes = await insertChain([60, 50, 5]);
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(`DELETE FROM audit_logs WHERE tenant_id = $1::uuid AND chain_seq <= 2`, tenantId);
    });
    // Tenant 2: an ordinary expired row in the same sweep.
    const otherTenantId = await ctx.createTenant();
    try {
      await ctx.su.prisma.$transaction(async (tx) => {
        await setBypassRlsGucs(tx);
        await tx.$executeRawUnsafe(`UPDATE tenants SET audit_log_retention_days = 30 WHERE id = $1::uuid`, otherTenantId);
        await tx.$executeRawUnsafe(
          `INSERT INTO audit_logs (id, tenant_id, scope, action, user_id, actor_type, created_at)
           VALUES ($1::uuid, $2::uuid, 'TENANT', 'AUTH_LOGIN', $3::uuid, 'SYSTEM', now() - interval '60 days')`,
          randomUUID(),
          otherTenantId,
          randomUUID(),
        );
      });

      await inRetentionSweepTx(ctx.su.prisma, (tx) => sweepAuditLogs(tx, auditLogsEntry), grantForEntry(auditLogsEntry));

      const anchor = await readAnchor();
      expect(anchor.purged_up_to_seq).toBe(2n);
      expect(Buffer.from(anchor.purged_up_to_hash!).equals(hashes[1])).toBe(true);
      const otherLeft = await ctx.su.prisma.$transaction(async (tx) => {
        await setBypassRlsGucs(tx);
        return tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM audit_logs WHERE tenant_id = $1::uuid`, otherTenantId);
      });
      expect(otherLeft).toEqual([]);
    } finally {
      await ctx.deleteTestData(otherTenantId);
    }
  });

  it("refuses a cutoff inside the tenant's retention, whoever calls the function", async () => {
    await insertChain([60, 20, 1]);
    const callDirectly = (daysAgo: number) =>
      inRetentionSweepTx(
        ctx.su.prisma,
        (tx) => tx.$queryRaw`SELECT audit_log_purge(${tenantId}::uuid, ${new Date(Date.now() - daysAgo * DAY_MS)}::timestamptz)`,
        BYPASS_GRANT.AUDIT_LOG_PURGE,
      );

    await expect(callDirectly(10)).rejects.toThrow(/AUDIT_PURGE_CUTOFF_TOO_RECENT/);
    expect(await chainedSeqs()).toEqual([1, 2, 3]);
    // The floor applies when the tenant's own setting is shorter.
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(`UPDATE tenants SET audit_log_retention_days = 5 WHERE id = $1::uuid`, tenantId);
    });
    await expect(callDirectly(29)).rejects.toThrow(/AUDIT_PURGE_CUTOFF_TOO_RECENT/);
    // Allow side: at the floor the purge runs.
    await callDirectly(30);
    expect(await chainedSeqs()).toEqual([2, 3]);
  });

  it("refuses a tenant that keeps audit logs indefinitely", async () => {
    await insertChain([60, 1]);
    await ctx.su.prisma.$transaction(async (tx) => {
      await setBypassRlsGucs(tx);
      await tx.$executeRawUnsafe(`UPDATE tenants SET audit_log_retention_days = NULL WHERE id = $1::uuid`, tenantId);
    });

    await expect(
      inRetentionSweepTx(
        ctx.su.prisma,
        (tx) => tx.$queryRaw`SELECT audit_log_purge(${tenantId}::uuid, ${new Date(Date.now() - 365 * DAY_MS)}::timestamptz)`,
        BYPASS_GRANT.AUDIT_LOG_PURGE,
      ),
    ).rejects.toThrow(/AUDIT_PURGE_RETENTION_INDEFINITE/);
    expect(await chainedSeqs()).toEqual([1, 2]);
  });

  it("worker: a failed audit write rolls the deletion and the watermark back", async () => {
    await insertChain([60, 50, 5]);
    // Refuse outbox inserts for this tenant only, so concurrent files are
    // unaffected. NOT VALID: existing rows are not checked, new ones are.
    const constraint = `it_refuse_outbox_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await ctx.su.prisma.$executeRawUnsafe(
      `ALTER TABLE audit_outbox ADD CONSTRAINT ${constraint} CHECK (tenant_id <> '${tenantId}'::uuid) NOT VALID`,
    );
    try {
      await expect(
        inRetentionSweepTx(ctx.su.prisma, (tx) => sweepAuditLogs(tx, auditLogsEntry), grantForEntry(auditLogsEntry)),
      ).rejects.toThrow(new RegExp(constraint));
    } finally {
      await ctx.su.prisma.$executeRawUnsafe(`ALTER TABLE audit_outbox DROP CONSTRAINT ${constraint}`);
    }

    expect(await chainedSeqs()).toEqual([1, 2, 3]);
    expect((await readAnchor()).purged_up_to_seq).toBe(0n);
  });

  it("refuses a caller whose bypass does not admit the anchor (the route's former grant)", async () => {
    await insertChain([60, 1]);
    const logsOnly = BYPASS_GRANT.AUDIT_LOG_MAINTENANCE_ACCESS;

    const { table } = await expectBypassRefusal(() =>
      inRetentionSweepTx(
        ctx.su.prisma,
        (tx) => tx.$queryRaw`SELECT audit_log_purge(${tenantId}::uuid, ${new Date(Date.now() - 30 * DAY_MS)}::timestamptz)`,
        logsOnly,
      ),
    );
    expect(table).toBe("audit_chain_anchors");
    expect(await chainedSeqs()).toEqual([1, 2]);
  });

  it("route: purges, records the watermark and enqueues AUDIT_LOG_PURGE in one transaction", async () => {
    await insertChain([60, 50, 5]);

    const res = await POST(purgeRequest());

    expect(res.status).toBe(200);
    expect((await res.json()).purged).toBe(2);
    expect((await readAnchor()).purged_up_to_seq).toBe(2n);
    const audits = await purgeAuditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata).toMatchObject({ purgedCount: 2, purgedUpToSeq: "2", scopedTenantId: tenantId });
  });

  it("route: a failed audit write rolls the deletion and the watermark back", async () => {
    await insertChain([60, 50, 5]);
    failAuditInTx.on = true;

    await expect(POST(purgeRequest())).rejects.toThrow("simulated outbox failure");

    expect(await chainedSeqs()).toEqual([1, 2, 3]);
    expect((await readAnchor()).purged_up_to_seq).toBe(0n);
    expect(await purgeAuditRows()).toHaveLength(0);
  });

  it("the route's grant names every table its transaction reaches", () => {
    expect(BYPASS_GRANT.AUDIT_LOG_PURGE.tables).toBe("audit_chain_anchors,audit_logs,audit_outbox,tenants");
  });
});
