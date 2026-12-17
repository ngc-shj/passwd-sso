/**
 * Sweep logic for the retention-GC worker.
 *
 * Exports one sweep per registry kind (sweepExpiryEntry, sweepGuardedExpiryEntry,
 * sweepAuditProvenanceEntry, sweepAuditLogs, sweepPerTenantAge, sweepTrashEntry),
 * the access-request status sweep (sweepExpiredAccessRequests), the team key
 * prune (sweepTeamMemberKeys), the orphan-blob sweep's row read
 * (readAttachmentRefs), the `--count-db-blobs` check (countDbStoredAttachments
 * and its reads), the worker-side audit enqueue (enqueueAuditInWorkerTx),
 * and sweepOnce, which orchestrates one full registry sweep, the two dedicated
 * sweeps, and the heartbeat audit.
 *
 * The RLS bypass is set only by the module-private inSweepTx, which opens each
 * sweep's transaction; every sweep that takes a tx asserts the bypass state its
 * entry declares instead of setting it (#874 — see "The RLS bypass" below).
 *
 * Each entry runs in its own transaction. The heartbeat runs in a final separate transaction
 * after all per-entry counts are collected (INV-C4a). A per-entry failure is
 * caught, logged {table, code} (the authoritative error record — F7), and the
 * sweep continues (INV-C4b).
 */

import { PrismaClient } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { getLogger } from "@/lib/logger";
import { errorLogFields } from "@/lib/logger/error-fields";
import {
  AUDIT_SCOPE,
  AUDIT_ACTION,
  ACTOR_TYPE,
  AUDIT_METADATA_KEY,
} from "@/lib/constants/audit/audit";
import { SYSTEM_ACTOR_ID, SYSTEM_TENANT_ID } from "@/lib/constants/app";
import type { AuditOutboxPayload } from "@/lib/audit/audit-outbox";
import { MS_PER_DAY } from "@/lib/constants/time";
import { AUDIT_LOG_RETENTION_MIN } from "@/lib/validations/common";
import { renderPredicate } from "./predicate";
import {
  sqlIdentifier,
  sqlTable,
  trustedSql,
  joinSql,
  renderSql,
  type SqlTable,
  type SqlFragment,
} from "@/lib/prisma/raw-sql";
import {
  RETENTION_REGISTRY,
  type ExpiryEntry,
  type GuardedExpiryEntry,
  type GuardName,
  type AuditProvenanceEntry,
  type PerTenantFnEntry,
  type PerTenantTrashEntry,
  type PerTenantAgeEntry,
  type RetentionEntry,
} from "./registry";
import { AUDIT_IP_MAX_LENGTH, USER_AGENT_MAX_LENGTH } from "@/lib/validations/common.server";
import { AUDIT_TARGET_TYPE } from "@/lib/constants/audit/audit-target";
import {
  BYPASS_GRANT,
  grantForTables,
  readBypassState,
  setBypassGucs,
  type BypassGrant,
} from "@/lib/tenant-rls-grants";
import { BYPASS_PURPOSE } from "@/lib/tenant-rls-purpose";
import {
  collectEntryAttachmentRefs,
  deleteAttachmentBlobs,
  type AttachmentBlobRef,
} from "@/lib/blob-store/cleanup";
import { BLOB_STORAGE, getAttachmentBlobStore } from "@/lib/blob-store";
import { BLOB_SWEEP_MODE } from "@/lib/blob-store/constants";
import { decodeObjectRef, MAX_OBJECT_REF_BYTES } from "@/lib/blob-store/object-ref";
import {
  BLOB_SWEEP_PAGE_SIZE,
  sweepOrphanBlobs,
  type AttachmentRefRow,
  type BlobCursor,
  type BlobSweepOptions,
} from "./sweep-blob-orphans";

/**
 * The error's code for the per-entry failure log (never its message), read
 * through errorLogFields so a raw-query failure reports the driver SQLSTATE
 * (42501 from the prune's bypass check) rather than Prisma's P2010 wrapper.
 */
function errCode(err: unknown): string {
  return errorLogFields(err).code;
}

/**
 * Fixed "no live dependents" guard SQL fragments, keyed by GuardName.
 *
 * These are compile-time literals — NOT registry data — so the NOT EXISTS
 * subqueries (which reference fixed child table/column names) never widen the
 * S1 SQL-injection containment boundary. Each fragment is AND-appended to the
 * guarded delete's WHERE clause; `<parent>` is the placeholder for the parent
 * table name (allowlist-validated) so the correlation predicate binds correctly.
 */
/** The RLS tables each guard's subqueries read, which the entry's bypass grant must name. */
const GUARD_TABLES: Record<GuardName, readonly string[]> = {
  MCP_TOKEN_FAMILY_DEAD: ["mcp_refresh_tokens", "delegation_sessions"],
  EMERGENCY_GRANT_DEAD: [],
};

const GUARD_SQL: Record<GuardName, (parent: SqlTable) => SqlFragment> = {
  // mcp_access_tokens: hold the delete until no live refresh token or delegation
  // session references this access token. The FK CASCADE then removes the dead
  // children. revoked tokens/sessions do NOT count as live (a fully-rotated-away
  // or revoked family GCs correctly).
  MCP_TOKEN_FAMILY_DEAD: (parent) =>
    trustedSql`AND NOT EXISTS (
       SELECT 1 FROM mcp_refresh_tokens r
       WHERE r.access_token_id = ${parent}.id
         AND r.revoked_at IS NULL AND r.expires_at > now()
     )
     AND NOT EXISTS (
       SELECT 1 FROM delegation_sessions d
       WHERE d.mcp_token_id = ${parent}.id
         AND d.revoked_at IS NULL AND d.expires_at > now()
     )`,
  // emergency_access_grants: token_expires_at is the 7-day INVITATION window, NOT
  // a death signal — an ACCEPTED/IDLE/ACTIVATED grant stays live past it. A grant
  // is dead only when terminal (REVOKED/REJECTED) or a never-accepted expired
  // invite (PENDING + token_expires_at past). STALE/IDLE are recoverable, NOT
  // included. Status literals are compile-time constants here (S1-safe).
  EMERGENCY_GRANT_DEAD: (parent) =>
    trustedSql`AND (
       ${parent}.status IN ('REVOKED', 'REJECTED')
       OR (${parent}.status = 'PENDING' AND ${parent}.token_expires_at < now())
     )`,
};

// Re-export EmitFn and enqueueAuditInWorkerTx so integration tests can target them.
export type EmitFn = (
  tx: Prisma.TransactionClient,
  tenantId: string,
  payload: AuditOutboxPayload,
) => Promise<void>;

/** The orphan-blob sweep's settings; mode `off` (the default) never runs it. */
export type BlobSweepSettings =
  | { mode: typeof BLOB_SWEEP_MODE.OFF }
  | (Omit<BlobSweepOptions, "pageSize"> & { pageSize?: number });

export interface SweepOpts {
  intervalMs: number;
  emitHeartbeatAudit: boolean;
  /**
   * Optional override for the audit-emit step in sweepOnce's heartbeat tx.
   * Used only in integration tests to simulate heartbeat-tx failures (C4 idempotency test).
   * Production callers omit this; sweepOnce defaults to enqueueAuditInWorkerTx.
   */
  _emitFn?: EmitFn;
  /**
   * Kill switch for the irreversible team key prune
   * (RETENTION_GC_TEAM_KEY_PRUNE_ENABLED). Absent or false: never runs.
   */
  teamKeyPrune?: boolean;
  /** RETENTION_GC_BLOB_SWEEP_*; absent or mode `off`: never runs. */
  blobSweep?: BlobSweepSettings;
  /**
   * The orphan-blob sweep's cursor. createWorker owns one for the process
   * lifetime and passes the same object every tick; a blob sweep without it
   * is refused (it could never get past the first `maxObjects` keys).
   */
  blobCursor?: BlobCursor;
}

/** At most this many holder ids per TEAM_MEMBER_KEY_PRUNED row; the rest are counted. */
export const PRUNE_AUDIT_MAX_HOLDERS = 100;

/**
 * Inline audit enqueue — mirrors enqueueAuditInTx from @/lib/audit/audit-outbox
 * but inlined here to avoid the transitive import of @/lib/prisma (the app
 * singleton), which would throw at module load time when DATABASE_URL is unset.
 * Unlike enqueueAuditInTx (C4), this keeps its tenant-existence probe on
 * purpose: every caller's grant is fixed in this same module and already
 * names `tenants` (grantForEntry, RETENTION_HEARTBEAT), so the probe never
 * runs outside a transaction that can see the row it checks.
 *
 * Exported so integration tests can stub it via the _emitFn override.
 */
export async function enqueueAuditInWorkerTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  payload: AuditOutboxPayload,
): Promise<void> {
  const ctx = await readBypassState(tx);
  if (!ctx || (ctx.bypassRls !== "on" && ctx.tenantId !== tenantId)) {
    throw new Error(
      `enqueueAuditInWorkerTx: called outside bypass_rls scope; ` +
        `bypass_rls=${ctx?.bypassRls}, tenant_id=${ctx?.tenantId}, expected=${tenantId}`,
    );
  }
  const [tenantExists] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM tenants WHERE id = ${tenantId}::uuid) AS ok`;
  if (!tenantExists?.ok) {
    throw new Error(
      `enqueueAuditInWorkerTx: tenantId ${tenantId} does not exist`,
    );
  }
  await tx.auditOutbox.create({
    data: {
      tenantId,
      payload: payload as unknown as Prisma.InputJsonValue,
    },
  });
}

// ── The RLS bypass: set by the dispatcher, asserted by each sweep ──
//
// `set_config(…, true)` is transaction-local, so a sweep that set the bypass on
// a transaction its caller handed it would leave it on for the rest of that
// caller's transaction. Instead the module-private inSweepTx — the only setter
// in this file — opens the transaction and sets it, and each sweep that takes a
// tx only asserts the state its entry declares (#874, the rule #873 applied to
// the audit-outbox seams). Neither helper is exported: an exported "open a
// bypass transaction and run this callback" would be a generic RLS bypass no
// gate covers.

/**
 * The bypass grant a registry entry's sweep runs under: the entry table, what
 * its kind and guard read, and the audit enqueue (audit_outbox, tenants). Null
 * for an entry-gated kind whose entry does not declare globalDelete — it runs
 * without the bypass. Exported so tests hold the production derivation.
 */
export function grantForEntry(entry: RetentionEntry): BypassGrant | null {
  const gated = entry.kind === "EXPIRY" || entry.kind === "EXPIRY_GUARDED" || entry.kind === "EXPIRY_AUDIT_PROVENANCE";
  if (gated && entry.globalDelete !== true) return null;
  const tables = [entry.table, "audit_outbox", "tenants"];
  if (entry.kind === "PER_TENANT_TRASH") tables.push("attachments");
  // audit_log_purge records the chain watermark on the tenant's anchor.
  if (entry.kind === "PER_TENANT_FN") tables.push("audit_chain_anchors");
  if ((entry.kind === "EXPIRY_GUARDED" || entry.kind === "EXPIRY_AUDIT_PROVENANCE") && entry.guard) {
    tables.push(...GUARD_TABLES[entry.guard]);
  }
  return grantForTables(BYPASS_PURPOSE.SYSTEM_MAINTENANCE, tables);
}

/**
 * Run `fn` in a new transaction, with the RLS bypass set first (tx-local) for
 * `grant`'s tables when a grant is given; a null grant runs without it.
 */
async function inSweepTx<T>(
  workerPrisma: PrismaClient,
  grant: BypassGrant | null,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return workerPrisma.$transaction(async (tx) => {
    if (grant) await setBypassGucs(tx, grant);
    return fn(tx);
  });
}

const RETENTION_GC_BYPASS_STATE_CODE = "RETENTION_GC_BYPASS_STATE";

/**
 * Fail closed unless the transaction's RLS bypass is in the state the sweep's
 * entry declares: `on` when `expected`, anything but `on` otherwise (so an
 * entry without globalDelete never runs under a caller's bypass). A missing
 * row denies either way; a failed read propagates.
 */
async function assertSweepBypass(tx: Prisma.TransactionClient, expected: boolean): Promise<void> {
  const state = await readBypassState(tx);
  if (!state || (state.bypassRls === "on") !== expected) {
    // The code is what sweepOnce's entry_failed record carries (it logs {table,
    // code} only), so a dispatcher or registry regression is distinguishable
    // from any other uncoded error.
    throw Object.assign(
      new Error("retention-gc sweep requires the RLS bypass state its entry declares"),
      { code: RETENTION_GC_BYPASS_STATE_CODE },
    );
  }
}

/**
 * Delete up to `batchSize` expired rows for one EXPIRY registry entry.
 *
 * Security:
 * - Identifiers (table, cutoffColumn, keyColumns) are validated at worker boot
 *   via sqlIdentifier / sqlTable in createWorker; called here defensively too.
 * - The dispatcher sets bypass_rls for every globalDelete entry (INV-C2b); this
 *   asserts the state the entry declares before touching a row.
 * - DELETE is batch-bounded via a `WITH picked AS MATERIALIZED (... LIMIT $1)`
 *   key set, read once by `(keys) IN (SELECT keys FROM picked)` (C1 — the
 *   subquery is evaluated exactly once per statement, so a rescanning plan
 *   cannot touch more than `batchSize` rows). The ONLY parameter bound is
 *   batchSize; all other tokens come from the registry (literal strings,
 *   allowlist-validated), never from runtime input.
 *
 * @returns Number of rows deleted.
 */
export async function sweepExpiryEntry(
  tx: Prisma.TransactionClient,
  entry: ExpiryEntry,
  batchSize: number,
): Promise<number> {
  // Defensive identifier validation at sweep time (boot validation is primary).
  const tableIdent = sqlTable(entry.table);
  const cutoffIdent = sqlIdentifier(entry.cutoffColumn);
  const keyIdents = entry.keyColumns.map((c) => sqlIdentifier(c));

  // globalDelete entries span all tenants under the existing RLS policies.
  await assertSweepBypass(tx, entry.globalDelete === true);

  // Build the predicate fragment (may be empty if no predicate).
  const predicateSql =
    entry.predicate && entry.predicate.length > 0
      ? trustedSql` AND ${renderPredicate(entry.predicate)}`
      : trustedSql``;

  // Row-value (keys) IN (SELECT keys ...) form works for both single-column
  // ("id") and composite ("identifier", "token") key sets.
  const keyList = joinSql(keyIdents, trustedSql`, `);

  return tx.$executeRawUnsafe<number>(
    renderSql(trustedSql`WITH picked AS MATERIALIZED (
      SELECT ${keyList} FROM ${tableIdent}
      WHERE ${cutoffIdent} < now()${predicateSql}
      LIMIT $1
    )
    DELETE FROM ${tableIdent}
    WHERE (${keyList}) IN (SELECT ${keyList} FROM picked)`),
    batchSize,
  );
}

/**
 * Batch-bounded DELETE for an EXPIRY_GUARDED entry — an expiry delete on a parent
 * table gated by a code-defined "no live dependents" guard (GUARD_SQL[entry.guard]).
 *
 * Same `WITH picked AS MATERIALIZED (... LIMIT $1) ... (keys) IN (SELECT keys
 * FROM picked)` shape as sweepExpiryEntry (C1), with the guard's WHERE clause
 * inside the materialized subquery. The guard's NOT EXISTS subqueries are
 * compile-time literals keyed by the closed GuardName enum — never registry
 * data (S1). With globalDelete the dispatcher sets bypass_rls, so the parent
 * delete AND the FK-cascade to child rows span all tenants under the existing
 * RLS policies; this asserts the declared state first.
 * batchSize is the only bound param.
 */
export async function sweepGuardedExpiryEntry(
  tx: Prisma.TransactionClient,
  entry: GuardedExpiryEntry,
  batchSize: number,
): Promise<number> {
  const tableIdent = sqlTable(entry.table);
  const cutoffIdent = sqlIdentifier(entry.cutoffColumn);
  const keyIdents = entry.keyColumns.map((c) => sqlIdentifier(c));

  await assertSweepBypass(tx, entry.globalDelete === true);

  const guardSql = GUARD_SQL[entry.guard](tableIdent);
  const keyList = joinSql(keyIdents, trustedSql`, `);

  return tx.$executeRawUnsafe<number>(
    renderSql(trustedSql`WITH picked AS MATERIALIZED (
      SELECT ${keyList} FROM ${tableIdent}
      WHERE ${cutoffIdent} < now()
      ${guardSql}
      LIMIT $1
    )
    DELETE FROM ${tableIdent}
    WHERE (${keyList}) IN (SELECT ${keyList} FROM picked)`),
    batchSize,
  );
}

/**
 * Delete-then-audit for an EXPIRY_AUDIT_PROVENANCE entry (SC4).
 *
 * For credential tables whose rows carry forensic provenance (lastUsedIp/At,
 * actor binding), this deletes each expired row FIRST — batch-bound via the
 * same `WITH picked AS MATERIALIZED (... LIMIT $1) ... (keys) IN (SELECT keys
 * FROM picked)` shape as sweepExpiryEntry (C1), with the provenance columns
 * added to the RETURNING projection — then emits the
 * audit event from the RETURNING rows, all in the same tx. Emitting from
 * rows the DELETE actually removed (rather than a prior SELECT) is what
 * makes this race-safe: two concurrent sweep instances can no longer both
 * capture the same row and both emit an audit for it (A2) — Postgres row
 * locking on the DELETE ensures each row is returned to exactly one racer.
 * Per row the audit is emitted under the row's OWN tenant_id, so it lands in
 * the owning tenant's audit log.
 *
 * No explicit row lock (FOR UPDATE) is needed before the DELETE: the DELETE
 * itself takes the row lock. A FOR UPDATE lock would additionally need
 * UPDATE privilege, which the GC role deliberately lacks.
 *
 * When entry.retentionDays is set (M2), the cutoff is pushed back by that
 * many days (`cutoffColumn < now() - retentionDays days`) instead of the
 * plain `< now()` — giving a status-flip interim on the same table (e.g.
 * access_requests' PENDING -> EXPIRED sweep) a visibility window before this
 * delete purges the row. retentionDays is bound as a parameter, not
 * interpolated — it is a value, not an identifier.
 *
 * @returns Rows deleted (and audited) this batch.
 */
export async function sweepAuditProvenanceEntry(
  tx: Prisma.TransactionClient,
  entry: AuditProvenanceEntry,
  batchSize: number,
): Promise<number> {
  const tableIdent = sqlTable(entry.table);
  const cutoffIdent = sqlIdentifier(entry.cutoffColumn);
  const provenanceIdents = entry.provenanceColumns.map((c) => sqlIdentifier(c));

  await assertSweepBypass(tx, entry.globalDelete === true);

  // Optional "this row is dead" guard (SC6b) — a compile-time-literal SQL fragment
  // from GUARD_SQL, appended to the WHERE. Used when cutoffColumn alone cannot
  // express GC-eligibility (e.g. emergency_access_grants).
  const guardSql = entry.guard ? trustedSql` ${GUARD_SQL[entry.guard](tableIdent)}` : trustedSql``;
  const projection = joinSql([sqlIdentifier("id"), ...provenanceIdents], trustedSql`, `);
  // Optional grace window (M2): when retentionDays is set, push the cutoff
  // back by that many days so a status-flip interim (e.g. access_requests'
  // PENDING -> EXPIRED sweep, sharing this cutoff column) stays visible before
  // this hard-delete purges it. The integer is bound as $2 — never
  // interpolated — so it stays a value, not part of the SQL text.
  const cutoffSql = entry.retentionDays
    ? trustedSql`${cutoffIdent} < now() - ($2 || ' days')::interval`
    : trustedSql`${cutoffIdent} < now()`;
  const params: unknown[] = entry.retentionDays
    ? [batchSize, entry.retentionDays]
    : [batchSize];
  // Batch-bounded WITH picked AS MATERIALIZED (... LIMIT $1) DELETE, RETURNING
  // the provenance projection so the audit can be emitted from what was
  // actually deleted — mirrors sweepExpiryEntry's shape (C1), extended with
  // RETURNING.
  const rows = await tx.$queryRawUnsafe<Record<string, unknown>[]>(
    renderSql(trustedSql`WITH picked AS MATERIALIZED (
         SELECT id FROM ${tableIdent}
         WHERE ${cutoffSql}${guardSql}
         LIMIT $1
       )
       DELETE FROM ${tableIdent}
       WHERE (id) IN (SELECT id FROM picked)
       RETURNING ${projection}`),
    ...params,
  );

  if (rows.length === 0) return 0;

  for (const row of rows) {
    const tenantId = String(row["tenant_id"]);
    const provenance: Record<string, unknown> = { table: entry.table };
    for (const col of entry.provenanceColumns) {
      const value = row[col] ?? null;
      // Defense-in-depth: cap the free-text user-agent in metadata too (the
      // source column is @db.Text; ingest caps it, but don't rely on that here).
      provenance[col] =
        col === "last_used_user_agent" && typeof value === "string"
          ? value.slice(0, USER_AGENT_MAX_LENGTH)
          : value;
    }
    // Emit AFTER delete, from the RETURNING row, in the same tx — the row is
    // already gone, so a racing instance cannot have captured (and will emit
    // an audit for) the same row (A2 fix).
    await enqueueAuditInWorkerTx(tx, tenantId, {
      scope: AUDIT_SCOPE.TENANT,
      action: AUDIT_ACTION[entry.auditAction],
      userId: SYSTEM_ACTOR_ID,
      actorType: ACTOR_TYPE.SYSTEM,
      serviceAccountId: null,
      teamId: null,
      targetType: entry.table,
      targetId: String(row["id"]),
      metadata: provenance,
      // Surface the credential's last-used network provenance in the dedicated
      // audit columns when the table carries them (extension_tokens).
      ip:
        row["last_used_ip"] != null
          ? String(row["last_used_ip"]).slice(0, AUDIT_IP_MAX_LENGTH)
          : null,
      userAgent:
        row["last_used_user_agent"] != null
          ? String(row["last_used_user_agent"]).slice(0, USER_AGENT_MAX_LENGTH)
          : null,
    });
  }

  return rows.length;
}

/**
 * Delete expired audit_logs rows for every tenant with a non-null retention setting.
 *
 * - Enumerates only tenants with auditLogRetentionDays IS NOT NULL.
 * - Clamps each tenant's retention to max(retention, AUDIT_LOG_RETENTION_MIN) (S4 floor).
 * - Deletion is routed through audit_log_purge(uuid, timestamptz), a SECURITY
 *   DEFINER function — the worker role has no direct DELETE grant on audit_logs (S5/F5).
 * - Runs under bypass_rls to read tenants across all tenant-id contexts (INV-C3c).
 * - audit_log_purge records the tenant's chain watermark itself; the
 *   AUDIT_LOG_PURGE row that names it is enqueued in the same transaction, so
 *   audit rows are never deleted without a record of the deletion.
 *
 * @returns Total rows deleted across all enumerated tenants.
 */
export async function sweepAuditLogs(
  tx: Prisma.TransactionClient,
  _entry: PerTenantFnEntry,
): Promise<number> {
  // bypass_rls is required to enumerate tenants (no app.tenant_id is set in the worker).
  await assertSweepBypass(tx, true);

  // Enumerate only tenants that have explicit retention configured.
  // NULL → no auto-deletion (FR4).
  const tenants = await tx.tenant.findMany({
    where: { auditLogRetentionDays: { not: null } },
    select: { id: true, auditLogRetentionDays: true },
  });

  let total = 0;
  for (const tenant of tenants) {
    const retention = tenant.auditLogRetentionDays!;
    // Clamp to the system minimum floor so a tenant cannot shorten retention below 30d.
    const effectiveDays = Math.max(retention, AUDIT_LOG_RETENTION_MIN);
    const cutoff = new Date(Date.now() - effectiveDays * MS_PER_DAY);

    const rows = await tx.$queryRaw<Array<{ rows_deleted: number }>>`
      SELECT audit_log_purge(${tenant.id}::uuid, ${cutoff}::timestamptz) AS rows_deleted
    `;
    const deleted = rows[0]?.rows_deleted ?? 0;
    if (deleted > 0) {
      const anchors = await tx.$queryRaw<Array<{ purged_up_to_seq: bigint }>>`
        SELECT purged_up_to_seq FROM audit_chain_anchors WHERE tenant_id = ${tenant.id}::uuid
      `;
      await enqueueAuditInWorkerTx(tx, tenant.id, {
        scope: AUDIT_SCOPE.TENANT,
        action: AUDIT_ACTION.AUDIT_LOG_PURGE,
        userId: SYSTEM_ACTOR_ID,
        actorType: ACTOR_TYPE.SYSTEM,
        serviceAccountId: null,
        teamId: null,
        targetType: "audit_logs",
        targetId: null,
        metadata: {
          table: "audit_logs",
          purgedCount: deleted,
          purgedUpToSeq: String(anchors[0]?.purged_up_to_seq ?? 0),
          retentionDays: effectiveDays,
          triggeredBy: "retention-gc-worker",
        },
        ip: null,
        userAgent: "retention-gc-worker",
      });
    }
    total += deleted;
  }

  return total;
}

/**
 * Plain per-tenant age-based DELETE (SC3): trims rows older than each tenant's
 * configured retention. Unlike sweepAuditLogs (definer fn for immutability),
 * these tables (entry history) are trimmed with a direct batch-bounded DELETE.
 *
 * Takes a `tx` (dispatched via inSweepTx with the bypass set, like sweepAuditLogs).
 * Asserts bypass_rls first; enumerates tenants with the retention column NOT NULL;
 * per tenant deletes `<table>` rows where `<cutoffColumn> < now() - retention`.
 * Emits a per-tenant audit (entry.auditAction) when a tenant has rows trimmed.
 *
 * @returns Total rows deleted across all enumerated tenants.
 */
export async function sweepPerTenantAge(
  tx: Prisma.TransactionClient,
  entry: PerTenantAgeEntry,
  batchSize: number,
): Promise<number> {
  const tableIdent = sqlTable(entry.table);
  const cutoffIdent = sqlIdentifier(entry.cutoffColumn);

  await assertSweepBypass(tx, true);

  // Enumerate only tenants with the retention column configured (NULL → skip).
  // The retention column is a dynamic (but closed-union) Prisma field name, so
  // type the rows explicitly — a computed `select` key defeats Prisma inference.
  const col = entry.tenantRetentionColumn;
  // A computed `select` key defeats Prisma's row-type inference (the return type
  // widens to a 50-model union), so narrow explicitly through `unknown`.
  const tenants = (await tx.tenant.findMany({
    where: { [col]: { not: null } },
    select: { id: true, [col]: true },
  })) as unknown as Array<{ id: string } & Record<typeof col, number | null>>;

  let total = 0;
  for (const tenant of tenants) {
    const retention = tenant[col] as number;
    const cutoff = new Date(Date.now() - retention * MS_PER_DAY);

    // Batch-bounded WITH picked AS MATERIALIZED (... LIMIT $3) ... (id) IN
    // (SELECT id FROM picked) (C1) — table/cutoffColumn are allowlist-validated;
    // tenant id, cutoff, batchSize are bound params.
    const deleted = await tx.$executeRawUnsafe<number>(
      renderSql(trustedSql`WITH picked AS MATERIALIZED (
           SELECT id FROM ${tableIdent}
           WHERE tenant_id = $1::uuid
             AND ${cutoffIdent} < $2::timestamptz
           LIMIT $3
         )
         DELETE FROM ${tableIdent}
         WHERE (id) IN (SELECT id FROM picked)`),
      tenant.id,
      cutoff,
      batchSize,
    );

    if (deleted > 0) {
      await enqueueAuditInWorkerTx(tx, tenant.id, {
        scope: AUDIT_SCOPE.TENANT,
        action: AUDIT_ACTION[entry.auditAction],
        userId: SYSTEM_ACTOR_ID,
        actorType: ACTOR_TYPE.SYSTEM,
        serviceAccountId: null,
        teamId: null,
        targetType: entry.table,
        targetId: null,
        metadata: {
          table: entry.table,
          purgedCount: deleted,
          triggeredBy: "retention-gc-worker",
        },
        ip: null,
        userAgent: "retention-gc-worker",
      });
    }

    total += deleted;
  }

  return total;
}

/**
 * The tenants with explicit trash retention configured (NULL skipped).
 * Asserts the bypass first, like every sweep that takes a tx. Declared and
 * exported rather than passed as an inline arrow so sweepTrashEntry can hand
 * inSweepTx a named function (the read-context gate's declared-function
 * form) and so sweep-bypass-assert.test.ts can run it through the same
 * per-member deny/allow pattern as the other tx-taking sweeps.
 */
export async function listTrashRetentionTenants(
  tx: Prisma.TransactionClient,
): Promise<Array<{ id: string; trashRetentionDays: number | null }>> {
  await assertSweepBypass(tx, true);
  return tx.tenant.findMany({
    where: { trashRetentionDays: { not: null } },
    select: { id: true, trashRetentionDays: true },
  });
}

/**
 * Auto-purge soft-deleted (trashed) vault entries past each tenant's configured
 * grace period (SC2). One PER_TENANT_TRASH entry per entry table.
 *
 * First, the tenant enumeration itself runs in its own bypass transaction
 * naming only `tenants` (listTrashRetentionTenants, via inSweepTx). `tenants`
 * carries the tenant_isolation policy like every other table, so a bare read
 * here would see no rows on a fresh connection and raise 22P02 on one whose
 * app.tenant_id was set and reverted.
 *
 * Per tenant, in its own transaction:
 *   1. inSweepTx sets bypass_rls FIRST (entry tables AND attachments are RLS-enabled).
 *   2. SELECT trashed entry ids past `now() - trashRetentionDays days` (LIMIT
 *      batchSize). For team_password_entries also select team_id.
 *   3. Collect external blob refs BEFORE the cascade destroys the Attachment
 *      rows. For team scope the ids are grouped by team_id and
 *      collectEntryAttachmentRefs is called once per team group (F4) — its team
 *      scope takes a single teamId. Refs are [] on the DB backend.
 *   4. deleteMany the entries by id (cascade removes attachments/history/
 *      favorites/tag-links; SetNull on password_shares).
 *   5. Emit a per-tenant TRASH_RETENTION_PURGED audit (only if rows deleted).
 *
 * AFTER the tx commits, the collected external blobs are deleted best-effort
 * (deleteAttachmentBlobs uses Promise.allSettled) — mirrors empty-trash: a
 * failed external delete orphans an object but never leaves a dangling DB row.
 *
 * Unlike the other sweepers this takes workerPrisma (not a tx): the external
 * blob delete must run after the DB tx commits, so this owns its own
 * transactions.
 *
 * @returns Total entries deleted across all enumerated tenants.
 */
export async function sweepTrashEntry(
  workerPrisma: PrismaClient,
  entry: PerTenantTrashEntry,
  batchSize: number,
): Promise<number> {
  sqlTable(entry.table);

  // Enumerate only tenants with explicit trash retention configured (NULL →
  // skip). `tenants` carries the same tenant_isolation policy as every other
  // table, so this read runs in its own bypass transaction naming only
  // `tenants` — unlike sweepAuditLogs/sweepPerTenantAge, which already
  // enumerate tenants on a tx inSweepTx opened with the entry's own grant
  // (which lists `tenants` too), sweepTrashEntry has no such tx yet at this
  // point: the per-tenant purge below opens one per tenant, after this.
  const tenants = await inSweepTx(
    workerPrisma,
    grantForTables(BYPASS_PURPOSE.SYSTEM_MAINTENANCE, ["tenants"]),
    listTrashRetentionTenants,
  );

  let total = 0;
  for (const tenant of tenants) {
    const retention = tenant.trashRetentionDays!;
    const cutoff = new Date(Date.now() - retention * MS_PER_DAY);

    // bypass_rls — both entry tables and attachments are RLS-enabled. The
    // wrapper resolves after the commit, so the blob delete below still runs
    // after it.
    const { deletedCount, refs } = await inSweepTx(
      workerPrisma,
      grantForEntry(entry),
      (tx) => sweepTrashTenant(tx, entry, tenant.id, cutoff, batchSize),
    );

    // Best-effort external blob delete AFTER the tx commits (mirrors empty-trash).
    await deleteAttachmentBlobs(refs);
    total += deletedCount;
  }

  return total;
}

/**
 * One tenant's trash purge, on a transaction inSweepTx opened with the bypass
 * set: select trashed entries past `cutoff`, collect their external blob refs,
 * delete them (the cascade removes attachments), and audit. Asserts the bypass
 * first, like every sweep that takes a tx. Returns the refs for the caller to
 * delete AFTER the commit.
 *
 * Exported because it is the function that holds the destructive deleteMany:
 * check-destructive-wrapper-derivation classifies exported direct wrappers, and
 * a non-exported one would drop out of that check silently. It asserts the
 * bypass and never sets it, so exporting it opens no bypass.
 */
export async function sweepTrashTenant(
  tx: Prisma.TransactionClient,
  entry: PerTenantTrashEntry,
  tenantId: string,
  cutoff: Date,
  batchSize: number,
): Promise<{ deletedCount: number; refs: AttachmentBlobRef[] }> {
  await assertSweepBypass(tx, true);

  // Select trashed entries past the cutoff. team scope also needs team_id
  // so the refs can be partitioned by team (F4).
  const rows =
    entry.scopeKind === "team"
      ? await tx.$queryRaw<Array<{ id: string; team_id: string }>>`
          SELECT id, team_id FROM team_password_entries
          WHERE tenant_id = ${tenantId}::uuid
            AND deleted_at IS NOT NULL
            AND deleted_at < ${cutoff}
          LIMIT ${batchSize}`
      : await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM password_entries
          WHERE tenant_id = ${tenantId}::uuid
            AND deleted_at IS NOT NULL
            AND deleted_at < ${cutoff}
          LIMIT ${batchSize}`;

  if (rows.length === 0) {
    return { deletedCount: 0, refs: [] as AttachmentBlobRef[] };
  }

  const ids = rows.map((r) => r.id);

  // Collect external blob refs BEFORE the cascade delete.
  const collected: AttachmentBlobRef[] = [];
  if (entry.scopeKind === "team") {
    // Group ids by team_id; one collectEntryAttachmentRefs call per team.
    const idsByTeam = new Map<string, string[]>();
    for (const row of rows as Array<{ id: string; team_id: string }>) {
      const list = idsByTeam.get(row.team_id) ?? [];
      list.push(row.id);
      idsByTeam.set(row.team_id, list);
    }
    for (const [teamId, teamEntryIds] of idsByTeam) {
      collected.push(
        ...(await collectEntryAttachmentRefs(tx, {
          kind: "team",
          teamId,
          entryIds: teamEntryIds,
        })),
      );
    }
    await tx.teamPasswordEntry.deleteMany({ where: { id: { in: ids } } });
  } else {
    collected.push(
      ...(await collectEntryAttachmentRefs(tx, {
        kind: "personal",
        entryIds: ids,
      })),
    );
    await tx.passwordEntry.deleteMany({ where: { id: { in: ids } } });
  }

  await enqueueAuditInWorkerTx(tx, tenantId, {
    scope: AUDIT_SCOPE.TENANT,
    action: AUDIT_ACTION.TRASH_RETENTION_PURGED,
    userId: SYSTEM_ACTOR_ID,
    actorType: ACTOR_TYPE.SYSTEM,
    serviceAccountId: null,
    teamId: null,
    targetType: entry.table,
    targetId: null,
    metadata: { table: entry.table, purgedCount: ids.length },
    ip: null,
    userAgent: "retention-gc-worker",
  });

  return { deletedCount: ids.length, refs: collected };
}

/**
 * Flip PENDING access_requests past their expiry to EXPIRED (external-review
 * 2026-07 remediation, C7 / 残3). This is a status TRANSITION, not a delete —
 * the existing EXPIRY_AUDIT_PROVENANCE registry entry for access_requests
 * (registry.ts, cutoff = expires_at, retentionDays grace) still hard-deletes
 * the row later, but with a grace offset on the SAME cutoff column (M2) — so
 * the EXPIRED state is actually visible to the tenant UI for that window
 * before the eventual purge, instead of being hard-deleted in the same
 * sweepOnce cycle it was flipped in. The day count lives ONLY on the
 * registry entry (single source of truth).
 *
 * State-machine cross-reference: PENDING -> EXPIRED by actor SYSTEM is the
 * MATRIX entry at src/lib/access-request/access-request-state.ts (MATRIX
 * [PENDING][EXPIRED] = [AR_ACTOR.SYSTEM]); access-request-state.test.ts pins
 * it green, and the SQL/MATRIX parity test below fails if that entry is ever
 * removed while this SQL stays.
 *
 * Raw SQL instead of bulkTransition(): bulkTransition's bypass-mode guard
 * (hasScopeUnderBypass) requires a tenantId predicate, which a global,
 * cross-tenant sweep does not have — widening the guard to carve out a
 * SYSTEM-sweep exception was rejected (plan C7) as risking route-path callers
 * inheriting the relaxed guard. The UPDATE is a static template (no
 * interpolated values — injection-free by construction) and idempotent
 * (re-running finds fewer or zero newly-expired rows). Batch-bounded via the
 * `WITH picked AS MATERIALIZED (... LIMIT $1) ... (id) IN (SELECT id FROM
 * picked)` key-set shape (C1) used by every other sweep in this file, so the
 * materialized CTE is evaluated exactly once per statement and one cycle
 * never flips more than `batchSize` rows, whatever plan PostgreSQL picks.
 * CAS by construction: the outer WHERE ALSO repeats `status = 'PENDING'`
 * (AND-appended after the key-set-IN clause, not just inside the inner
 * SELECT), so under READ COMMITTED's EvalPlanQual re-check a row concurrently
 * approved between the SELECT and the UPDATE is re-evaluated against the
 * outer predicate and skipped — it cannot flip APPROVED back to EXPIRED. The
 * key-set-IN clause stays a top-level AND conjunct reading from the `picked`
 * MATERIALIZED CTE, so it stays structurally recognizable to the static
 * sweepBounds check in worker-policy-manifest.test.ts, which requires
 * `(<keys>) IN (SELECT <keys> FROM <materialized cte>)` as a top-level AND
 * conjunct.
 *
 * Runs under the bypass_rls GUC the dispatcher sets (RLS-enabled table,
 * NOBYPASSRLS role), which it asserts first. Requires
 * the migration 20260722000100 GRANT UPDATE (status) ON access_requests.
 *
 * @returns Number of rows flipped to EXPIRED this batch.
 */
export async function sweepExpiredAccessRequests(
  tx: Prisma.TransactionClient,
  batchSize: number,
): Promise<number> {
  await assertSweepBypass(tx, true);

  return tx.$executeRawUnsafe<number>(
    `WITH picked AS MATERIALIZED (
       SELECT id FROM access_requests
       WHERE status = 'PENDING' AND expires_at < now()
       LIMIT $1
     )
     UPDATE access_requests
       SET status = 'EXPIRED'
       WHERE (id) IN (SELECT id FROM picked)
       AND status = 'PENDING'`,
    batchSize,
  );
}

/**
 * Prune a batch of unreferenced TeamMemberKey versions (#1009) through the
 * team_member_key_prune SECURITY DEFINER function — the worker role holds
 * EXECUTE on it and no grant on team_member_keys. The function chooses at
 * most 25 candidate teams without a lock, locks them (FOR NO KEY UPDATE SKIP
 * LOCKED: a team a writer holds is skipped) and then decides and deletes for
 * those teams in a later statement:
 * a version is deleted only when it is below the team's current version and
 * no entry, history row or mode-0 attachment of the team references it.
 * `batchSize` bounds the (team, version) pairs. The team locks are held until
 * this transaction commits, which is what keeps a copier of an old version
 * out until the deletion is final — so nothing slow may run in this
 * transaction after the call: every team writer waits for it at most
 * TEAM_KEY_LOCK_TIMEOUT_MS.
 *
 * Emits one TEAM_MEMBER_KEY_PRUNED row per (tenant, team) in the same
 * transaction, carrying the versions, the row count and the holders' user
 * ids (the evidence that replaces the deleted rows).
 *
 * @returns Number of team_member_keys rows deleted.
 */
export async function sweepTeamMemberKeys(
  tx: Prisma.TransactionClient,
  batchSize: number,
  emit: EmitFn,
): Promise<number> {
  await assertSweepBypass(tx, true);

  const pruned = await tx.$queryRaw<
    Array<{ pruned_tenant_id: string; pruned_team_id: string; pruned_key_version: number; pruned_user_ids: string[] }>
  >`SELECT pruned_tenant_id, pruned_team_id, pruned_key_version, pruned_user_ids
      FROM team_member_key_prune(${batchSize}::integer)`;

  const byTeam = new Map<string, { tenantId: string; keyVersions: number[]; rows: number; holders: Set<string> }>();
  for (const row of pruned) {
    const team = byTeam.get(row.pruned_team_id) ?? {
      tenantId: row.pruned_tenant_id,
      keyVersions: [],
      rows: 0,
      holders: new Set<string>(),
    };
    team.keyVersions.push(Number(row.pruned_key_version));
    team.rows += row.pruned_user_ids.length;
    for (const userId of row.pruned_user_ids) team.holders.add(userId);
    byTeam.set(row.pruned_team_id, team);
  }

  let total = 0;
  for (const [teamId, team] of byTeam) {
    const holders = [...team.holders].sort();
    await emit(tx, team.tenantId, {
      scope: AUDIT_SCOPE.TEAM,
      action: AUDIT_ACTION.TEAM_MEMBER_KEY_PRUNED,
      userId: SYSTEM_ACTOR_ID,
      actorType: ACTOR_TYPE.SYSTEM,
      serviceAccountId: null,
      teamId,
      targetType: AUDIT_TARGET_TYPE.TEAM,
      targetId: teamId,
      metadata: {
        keyVersions: team.keyVersions.sort((a, b) => a - b),
        rows: team.rows,
        holderUserIds: holders.slice(0, PRUNE_AUDIT_MAX_HOLDERS),
        holderUserIdsOmitted: Math.max(0, holders.length - PRUNE_AUDIT_MAX_HOLDERS),
      },
      ip: null,
      userAgent: "retention-gc-worker",
    });
    total += team.rows;
  }
  return total;
}

/**
 * The attachments rows with the given ids and their stored refs, for the
 * orphan-blob sweep (#1010). Asserts the bypass first: without it RLS would
 * return no rows, and an empty answer reads as "nothing references these
 * objects". The ids are UUID syntax (parseObjectKey), lowercased.
 */
export async function readAttachmentRefs(
  tx: Prisma.TransactionClient,
  ids: string[],
): Promise<AttachmentRefRow[]> {
  await assertSweepBypass(tx, true);
  if (ids.length === 0) return [];
  const rows = await tx.$queryRaw<Array<{ id: string; encrypted_data: Uint8Array }>>`
    SELECT id, encrypted_data FROM attachments WHERE id = ANY(${ids}::uuid[])`;
  return rows.map((row) => ({ id: row.id, encryptedData: row.encrypted_data }));
}

/** Rows per keyset page of `countDbStoredAttachments`; each page is at most this × MAX_OBJECT_REF_BYTES of data. */
export const COUNT_DB_BLOBS_PAGE_SIZE = 500;

/**
 * Every attachments row, and those whose stored value exceeds `bound` bytes —
 * attachment bytes by construction, since encodeObjectRef refuses a ref above
 * MAX_OBJECT_REF_BYTES. Counts only: no value is read.
 */
export async function countAttachmentRows(
  tx: Prisma.TransactionClient,
  bound: number,
): Promise<{ total: number; overBound: number }> {
  await assertSweepBypass(tx, true);
  const [row] = await tx.$queryRaw<Array<{ total: bigint; over_bound: bigint }>>`
    SELECT count(*) AS total,
           count(*) FILTER (WHERE octet_length(encrypted_data) > ${bound}::int) AS over_bound
    FROM attachments`;
  return { total: Number(row?.total ?? 0), overBound: Number(row?.over_bound ?? 0) };
}

/**
 * One keyset page of the attachments rows whose stored value is at most
 * `bound` bytes, in id order after `afterId` (null: from the start). The bound
 * keeps a page small however large the database-stored attachments are.
 */
export async function readSmallAttachmentPage(
  tx: Prisma.TransactionClient,
  afterId: string | null,
  bound: number,
  limit: number,
): Promise<AttachmentRefRow[]> {
  await assertSweepBypass(tx, true);
  const rows =
    afterId === null
      ? await tx.$queryRaw<Array<{ id: string; encrypted_data: Uint8Array }>>`
          SELECT id, encrypted_data FROM attachments
          WHERE octet_length(encrypted_data) <= ${bound}::int
          ORDER BY id LIMIT ${limit}::int`
      : await tx.$queryRaw<Array<{ id: string; encrypted_data: Uint8Array }>>`
          SELECT id, encrypted_data FROM attachments
          WHERE octet_length(encrypted_data) <= ${bound}::int AND id > ${afterId}::uuid
          ORDER BY id LIMIT ${limit}::int`;
  return rows.map((row) => ({ id: row.id, encryptedData: row.encrypted_data }));
}

/**
 * How many attachments rows there are, and how many keep their bytes in the
 * database rather than naming an external object (`--count-db-blobs`, #1020).
 * The operator reads db_stored = 0 before switching a stack to an external
 * backend, and again after the rollout. Rows over MAX_OBJECT_REF_BYTES are
 * counted by SQL alone; the rest are read in keyset pages, each in its own
 * transaction, and judged by decodeObjectRef. Under the orphan sweep's grant:
 * without the bypass RLS would show this role no rows, and 0 would read as
 * "nothing stored in the database".
 *
 * The count and the pages are separate transactions, so rows written while it
 * runs may be counted in one and not the other; the operator runs it with
 * uploads quiesced.
 */
export async function countDbStoredAttachments(
  workerPrisma: PrismaClient,
  pageSize: number = COUNT_DB_BLOBS_PAGE_SIZE,
): Promise<{ total: number; dbStored: number }> {
  // A page size below 1 would never end the paging loop.
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error("countDbStoredAttachments: pageSize must be a positive integer");
  const { total, overBound } = await inSweepTx(workerPrisma, BYPASS_GRANT.RETENTION_BLOB_ORPHAN_SWEEP, (tx) =>
    countAttachmentRows(tx, MAX_OBJECT_REF_BYTES),
  );
  let dbStored = overBound;
  let afterId: string | null = null;
  for (;;) {
    const cursor: string | null = afterId;
    const page: AttachmentRefRow[] = await inSweepTx(workerPrisma, BYPASS_GRANT.RETENTION_BLOB_ORPHAN_SWEEP, (tx) =>
      readSmallAttachmentPage(tx, cursor, MAX_OBJECT_REF_BYTES, pageSize),
    );
    for (const row of page) {
      if (decodeObjectRef(row.encryptedData) === null) dbStored++;
    }
    if (page.length < pageSize) break;
    afterId = page[page.length - 1].id;
  }
  return { total, dbStored };
}

const BLOB_CURSOR_MISSING_CODE = "RETENTION_GC_BLOB_CURSOR_MISSING";

/**
 * Run the orphan-blob sweep when it is configured and the backend is an
 * external store. Returns the count to record — `deleted` on a completed tick
 * (0 in report mode), -1 on a refusal — or null when it does not run.
 */
async function runBlobSweep(
  workerPrisma: PrismaClient,
  opts: SweepOpts,
  log: ReturnType<typeof getLogger>,
): Promise<number | null> {
  const settings = opts.blobSweep;
  if (!settings || settings.mode === BLOB_SWEEP_MODE.OFF) return null;
  const store = getAttachmentBlobStore();
  if (store.backend === BLOB_STORAGE.DB) return null;
  if (!opts.blobCursor) {
    throw Object.assign(new Error("retention-gc blob sweep requires the worker's cursor"), {
      code: BLOB_CURSOR_MISSING_CODE,
    });
  }
  const result = await sweepOrphanBlobs(
    {
      readRefs: (ids) => inSweepTx(workerPrisma, BYPASS_GRANT.RETENTION_BLOB_ORPHAN_SWEEP, (tx) => readAttachmentRefs(tx, ids)),
      store,
      now: () => new Date(),
      log,
    },
    { ...settings, pageSize: settings.pageSize ?? BLOB_SWEEP_PAGE_SIZE },
    opts.blobCursor,
  );
  return result.refused ? -1 : result.deleted;
}

/**
 * Run one full sweep across the RETENTION_REGISTRY.
 *
 * Each EXPIRY entry runs in its own $transaction (INV-C4a). A per-entry error
 * is caught, logged {table, code} (the authoritative error record — F7), and
 * the sweep continues (INV-C4b). After collecting all counts, a final separate
 * transaction emits one heartbeat audit row summarising the sweep.
 *
 * The heartbeat tx is NOT atomic with the delete txs (deliberate C4 deviation):
 * per-entry isolation requires separate txs, so atomicity is impossible. The
 * per-entry structured log line is the durable authoritative record; the
 * heartbeat is best-effort (same contract as logAuditAsync).
 *
 * @returns A map of table name → rows deleted (or -1 on per-entry error).
 */
export async function sweepOnce(
  workerPrisma: PrismaClient,
  batchSize: number,
  opts: SweepOpts,
): Promise<Record<string, number>> {
  const log = getLogger();
  const counts: Record<string, number> = {};

  // PENDING -> EXPIRED status sweep runs BEFORE registry processing (C7):
  // a per-entry registry failure below must not block this cheap, independent
  // status flip. Isolated in its own try/catch — same per-entry error
  // isolation contract as the registry loop (INV-C4b).
  try {
    const expiredCount = await inSweepTx(workerPrisma, BYPASS_GRANT.RETENTION_ACCESS_REQUEST_EXPIRY, (tx) =>
      sweepExpiredAccessRequests(tx, batchSize),
    );
    if (expiredCount > 0) {
      log.info({ count: expiredCount }, "retention-gc.access_requests_expired");
    }
  } catch (err) {
    const code = errCode(err);
    log.error({ table: "access_requests", code, _logType: "retention-gc.entry_failed" }, "retention-gc.entry_failed");
  }

  for (const entry of RETENTION_REGISTRY) {
    const tableName = entry.table;
    try {
      // Explicit per-kind dispatch (F1) — no elimination-else, so a future kind
      // cannot silently misroute into the wrong branch.
      if (entry.kind === "EXPIRY") {
        counts[tableName] = await inSweepTx(workerPrisma, grantForEntry(entry), (tx) =>
          sweepExpiryEntry(tx, entry, batchSize),
        );
      } else if (entry.kind === "EXPIRY_GUARDED") {
        counts[tableName] = await inSweepTx(workerPrisma, grantForEntry(entry), (tx) =>
          sweepGuardedExpiryEntry(tx, entry, batchSize),
        );
      } else if (entry.kind === "EXPIRY_AUDIT_PROVENANCE") {
        counts[tableName] = await inSweepTx(workerPrisma, grantForEntry(entry), (tx) =>
          sweepAuditProvenanceEntry(tx, entry, batchSize),
        );
      } else if (entry.kind === "PER_TENANT_FN") {
        counts[tableName] = await inSweepTx(workerPrisma, grantForEntry(entry), (tx) =>
          sweepAuditLogs(tx, entry),
        );
      } else if (entry.kind === "PER_TENANT_TRASH") {
        // Unlike other kinds, call sweepTrashEntry with workerPrisma DIRECTLY
        // (no outer $transaction): it owns its own per-tenant transactions
        // because the external blob delete must run after each DB tx commits.
        counts[tableName] = await sweepTrashEntry(workerPrisma, entry, batchSize);
      } else if (entry.kind === "PER_TENANT_AGE") {
        counts[tableName] = await inSweepTx(workerPrisma, grantForEntry(entry), (tx) =>
          sweepPerTenantAge(tx, entry, batchSize),
        );
      }
    } catch (err) {
      // Per-entry error isolation (INV-C4b): log {table, code} — authoritative error record (F7).
      // Never log err.message or the generated SQL (S6).
      const code =
        errCode(err);
      log.error({ table: tableName, code, _logType: "retention-gc.entry_failed" }, "retention-gc.entry_failed");
      counts[tableName] = -1;
    }
  }

  // The dedicated sweeps run after the registry, each in its own try/catch
  // (INV-C4b) under a fixed counts key. Both are off unless configured.
  if (opts.teamKeyPrune === true) {
    try {
      counts.team_member_keys = await inSweepTx(workerPrisma, BYPASS_GRANT.RETENTION_TEAM_KEY_PRUNE, (tx) =>
        sweepTeamMemberKeys(tx, batchSize, enqueueAuditInWorkerTx),
      );
    } catch (err) {
      const code = errCode(err);
      log.error({ table: "team_member_keys", code, _logType: "retention-gc.entry_failed" }, "retention-gc.entry_failed");
      counts.team_member_keys = -1;
    }
  }

  try {
    const blobCount = await runBlobSweep(workerPrisma, opts, log);
    if (blobCount !== null) counts.attachment_objects = blobCount;
  } catch (err) {
    const code = errCode(err);
    log.error({ table: "attachment_objects", code, _logType: "retention-gc.entry_failed" }, "retention-gc.entry_failed");
    counts.attachment_objects = -1;
  }

  // Emit a heartbeat audit row if any rows were deleted, or if always-on heartbeat is set.
  const anyDeleted = Object.values(counts).some((n) => n > 0);
  if (anyDeleted || opts.emitHeartbeatAudit) {
    const totalDeleted = Object.values(counts)
      .filter((n) => n > 0)
      .reduce((sum, n) => sum + n, 0);

    try {
      const emitFn = opts._emitFn ?? enqueueAuditInWorkerTx;
      // Heartbeat runs in its own bypass_rls context (SYSTEM_TENANT_ID exists
      // by design; INV-C3c — the anchor is system-scoped, not subject to
      // per-tenant purge).
      await inSweepTx(workerPrisma, BYPASS_GRANT.RETENTION_HEARTBEAT, async (tx) => {
        await emitFn(tx, SYSTEM_TENANT_ID, {
          scope: AUDIT_SCOPE.TENANT,
          action: AUDIT_ACTION.RETENTION_GC_SWEEP,
          userId: SYSTEM_ACTOR_ID,
          actorType: ACTOR_TYPE.SYSTEM,
          serviceAccountId: null,
          teamId: null,
          targetType: null,
          targetId: null,
          metadata: {
            [AUDIT_METADATA_KEY.PURGED_COUNT]: totalDeleted,
            perTable: counts,
            sweepIntervalMs: opts.intervalMs,
          },
          ip: null,
          userAgent: "retention-gc-worker",
        });
      });
    } catch (err) {
      // Heartbeat failure is non-fatal. The per-entry log lines are the
      // authoritative record (INV-C4b). Log {code} only (S6).
      const code =
        errCode(err);
      log.error({ code, _logType: "retention-gc.heartbeat_failed" }, "retention-gc.heartbeat_failed");
    }
  }

  return counts;
}
