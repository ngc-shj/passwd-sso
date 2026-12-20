import type { Prisma } from "@prisma/client";
import { readMemberDepartureMark, writeMemberDepartureMark } from "@/lib/tenant-rls-grants";

/**
 * The transaction-local departure mark the C9 role triggers read
 * (docs/archive/review/team-admin-service-accounts-plan.md C9; migration
 * 20261220000000). A departure's own helper (endCreatorFootholdsInTx) revokes
 * the departing users' tokens with per-token audit rows, so the triggers skip
 * the users named here rather than revoke the same tokens a second time with a
 * different reason.
 *
 * Only the departure paths call this helper, and only it reads or writes the
 * mark (check-team-rotation-input-lock.mjs rule 9).
 */

/**
 * Run `fn` — the departure's membership writes — with `userIds` added to the
 * mark, as lowercase uuids (the triggers cast to uuid, so case never matters
 * to them; lowercase keeps the list free of duplicates). Adds rather than
 * overwrites, so nested and repeated calls in one transaction compose, and
 * restores the previous value once `fn` succeeds. When `fn` throws, the
 * original error is rethrown without touching the database. A failed
 * statement aborts the transaction, which discards the setting, and a restore
 * would fail with 25P02 and mask the error. A JS-level throw before any
 * statement (e.g. TeamRotationInProgressError from withBoundedLockWait)
 * leaves the transaction healthy with the mark still set: a caller that
 * catches such an error inside the transaction and goes on writing would run
 * with the triggers skipping these users. Every current caller catches
 * outside the transaction.
 *
 * Pass exactly the users the departure transitions and will revoke. Takes a
 * TransactionClient on purpose: in autocommit the setting would last for one
 * statement only.
 */
export async function withMemberDepartureMark<T>(
  tx: Prisma.TransactionClient,
  userIds: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (userIds.length === 0) return fn();
  const previous = await readMemberDepartureMark(tx);
  const marked = [...new Set([...previous.split(",").filter((id) => id !== ""), ...userIds.map((id) => id.toLowerCase())])];
  await writeMemberDepartureMark(tx, marked.join(","));
  const result = await fn();
  await writeMemberDepartureMark(tx, previous);
  return result;
}
