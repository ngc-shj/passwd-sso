import { describe, it, expect, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { withMemberDepartureMark } from "./member-departure-mark";

/** A transaction holding one transaction-local setting, as Postgres would. */
function markTx(initial: string | null = null) {
  let setting: string | null = initial;
  const writes: string[] = [];
  const sqls: string[] = [];
  const $queryRaw = vi.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    sqls.push(sql);
    if (sql.includes("current_setting('app.member_departure_users', true)")) return [{ mark: setting }];
    throw new Error(`unexpected: ${sql}`);
  });
  const $executeRaw = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    sqls.push(sql);
    if (sql.includes("set_config('app.member_departure_users', ?, true)")) {
      setting = values[0] as string;
      writes.push(setting);
      return 1;
    }
    throw new Error(`unexpected: ${sql}`);
  });
  return {
    tx: { $queryRaw, $executeRaw } as unknown as Prisma.TransactionClient,
    $queryRaw,
    $executeRaw,
    writes,
    sqls,
    current: () => setting,
  };
}

const A = "AAAAAAAA-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";

describe("withMemberDepartureMark", () => {
  it("sets the users, lowercase, transaction-local, for the duration of fn, then restores", async () => {
    const { tx, sqls, current } = markTx();
    let during: string | null = null;

    const result = await withMemberDepartureMark(tx, [A, B], async () => {
      during = current();
      return "done";
    });

    expect(result).toBe("done");
    expect(during).toBe(`${A.toLowerCase()},${B}`);
    expect(current()).toBe("");
    // Transaction-local: is_local = true on every write.
    const sets = sqls.filter((q) => q.includes("set_config("));
    expect(sets).toHaveLength(2);
    expect(sets.every((q) => q.includes("set_config('app.member_departure_users', ?, true)"))).toBe(true);
  });

  it("adds to an existing mark, so nested and repeated calls compose", async () => {
    const { tx, current } = markTx();
    const seen: (string | null)[] = [];

    await withMemberDepartureMark(tx, [A], async () => {
      await withMemberDepartureMark(tx, [B, A], async () => {
        seen.push(current());
      });
      seen.push(current());
    });

    expect(seen).toEqual([`${A.toLowerCase()},${B}`, A.toLowerCase()]);
    expect(current()).toBe("");
  });

  it("rethrows fn's error unchanged and does not touch the database after it", async () => {
    const { tx, writes } = markTx();
    const p2002 = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "7" });

    const thrown = await withMemberDepartureMark(tx, [A], async () => {
      throw p2002;
    }).catch((e: unknown) => e);

    expect(thrown).toBe(p2002);
    // Only the mark itself was written: a restore in an aborted transaction
    // would fail with 25P02 and replace the original error.
    expect(writes).toEqual([A.toLowerCase()]);
  });

  it("runs fn without touching the setting when no user is given", async () => {
    const { tx, $queryRaw, $executeRaw } = markTx();
    await expect(withMemberDepartureMark(tx, [], async () => 1)).resolves.toBe(1);
    expect($queryRaw).not.toHaveBeenCalled();
    expect($executeRaw).not.toHaveBeenCalled();
  });
});

describe("writeMemberDepartureMark", () => {
  it("refuses a value that is not a list of lowercase uuids", async () => {
    const { writeMemberDepartureMark } = await import("@/lib/tenant-rls-grants");
    const { tx, $executeRaw } = markTx();
    await expect(writeMemberDepartureMark(tx, "x'); SELECT 1; --")).rejects.toThrow(/lowercase ids/);
    await expect(writeMemberDepartureMark(tx, A)).rejects.toThrow(/lowercase ids/);
    expect($executeRaw).not.toHaveBeenCalled();
    await writeMemberDepartureMark(tx, `${A.toLowerCase()},${B}`);
    await writeMemberDepartureMark(tx, "");
    expect($executeRaw).toHaveBeenCalledTimes(2);
  });
});
