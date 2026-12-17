/**
 * Shared real-DB helper: make the audit_outbox INSERT of one action raise, so a
 * test can show the business write sharing its transaction did not persist.
 * Extracted from departed-member-followups.integration.test.ts.
 */
import { randomBytes } from "node:crypto";

// Fixed name: check-bypass-rls allowlists exactly this routine in this file.
const PROBE_FN = "c1_audit_outbox_raise_probe";

/** The message the temporary trigger raises; assert a rejection carries it. */
export const FAILING_AUDIT_MARKER = "c1 audit outbox probe";

export type FailingAuditSql = (text: string, ...params: unknown[]) => Promise<unknown>;

/**
 * Runs `fn` while every audit_outbox INSERT for `tenantId` and `action` raises
 * (default SQLSTATE, FAILING_AUDIT_MARKER). The function is dropped in finally;
 * the trigger name is unique per call. `sql` runs a statement as the superuser.
 */
export async function withFailingAudit<T>(
  sql: FailingAuditSql,
  tenantId: string,
  action: string,
  fn: () => Promise<T>,
): Promise<T> {
  const trigger = `c1_probe_trg_${randomBytes(6).toString("hex")}`;
  await sql(`DROP FUNCTION IF EXISTS public.${PROBE_FN}() CASCADE`);
  await sql(`CREATE FUNCTION c1_audit_outbox_raise_probe() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${FAILING_AUDIT_MARKER}'; END $$`);
  try {
    await sql(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_outbox FOR EACH ROW
         WHEN (NEW.tenant_id = '${tenantId}'::uuid AND NEW.payload->>'action' = '${action}')
         EXECUTE FUNCTION public.${PROBE_FN}()`,
    );
    return await fn();
  } finally {
    await sql(`DROP TRIGGER IF EXISTS ${trigger} ON audit_outbox`);
    await sql(`DROP FUNCTION IF EXISTS public.${PROBE_FN}()`);
  }
}
