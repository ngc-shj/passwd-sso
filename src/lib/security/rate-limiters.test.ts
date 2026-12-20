/**
 * Tests for the shared rate limiter instances exported from rate-limiters.ts.
 *
 * The module exposes pre-configured limiter singletons (no factory params).
 * v1ApiKeyLimiter is configured `failClosedOnRedisError: true` (M1): when Redis
 * is unreachable it must signal `redisErrored` (→ 503 at the route) instead of
 * falling back to the per-process in-memory Map (the cross-pod bypass this
 * remediates). The budget / clear / per-key mechanics of the Redis path are
 * covered at the factory level in rate-limit.test.ts; here we assert the
 * singleton's configured contract (fail-closed + Redis delegation).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { assertRedisFailClosedResult } from "@/__tests__/helpers/fail-closed";

const mockGetRedis = vi.hoisted(() => vi.fn());
vi.mock("@/lib/redis", () => ({
  getRedis: mockGetRedis,
}));

import {
  teamAttachmentMigrateLimiter,
  teamEntryRekeyLimiter,
  saGrantFetchLimiter,
  teamRekeyReadLimiter,
  teamSaManageReadKey,
  teamSaManageReadLimiter,
  v1ApiKeyLimiter,
} from "./rate-limiters";
import { MAX_ATTACHMENTS_PER_ENTRY, TEAM_ROTATE_ENTRIES_MAX } from "@/lib/validations/common";

type PipelineResult = [Error | null, number][];
function makePipeline(results: PipelineResult) {
  const pipeline = {
    incr: vi.fn().mockReturnThis(),
    pexpire: vi.fn().mockReturnThis(),
    pttl: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue(results),
  };
  return pipeline;
}

describe("rate-limiters", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("v1ApiKeyLimiter", () => {
    it("exposes check + clear surface", () => {
      expect(typeof v1ApiKeyLimiter.check).toBe("function");
      expect(typeof v1ApiKeyLimiter.clear).toBe("function");
    });

    it("fails closed (redisErrored) when Redis is unreachable — no in-memory fallback (M1)", async () => {
      mockGetRedis.mockReturnValue(null);
      await assertRedisFailClosedResult({
        limiter: v1ApiKeyLimiter,
        key: "test:v1:fail-closed",
      });
    });

    it("allows via the Redis path when INCR count <= max", async () => {
      const pipeline = makePipeline([
        [null, 1], // incr
        [null, 1], // pexpire
        [null, 60_000], // pttl
      ]);
      mockGetRedis.mockReturnValue({ pipeline: () => pipeline });

      const result = await v1ApiKeyLimiter.check("test:v1:redis-allow");
      expect(result.allowed).toBe(true);
      expect(result.redisErrored).toBeUndefined();
      expect(pipeline.incr).toHaveBeenCalledWith("test:v1:redis-allow");
    });

    it("rejects (429-signal) via the Redis path when INCR count > max", async () => {
      const pipeline = makePipeline([
        [null, 101], // incr — over the 100 budget
        [null, 0],
        [null, 5_000], // pttl
      ]);
      mockGetRedis.mockReturnValue({ pipeline: () => pipeline });

      const result = await v1ApiKeyLimiter.check("test:v1:redis-reject");
      expect(result.allowed).toBe(false);
      expect(result.redisErrored).toBeUndefined();
      expect(result.retryAfterMs).toBe(5_000);
    });
  });

  describe("teamSaManageReadLimiter", () => {
    it("keys the team admins' SA reads by team and user, one key for all three routes", () => {
      expect(teamSaManageReadKey("team-1", "user-1")).toBe("rl:team_sa_manage_read:team-1:user-1");
    });

    it("allows 60 reads a minute and refuses the 61st (Redis path)", async () => {
      const pipeline = makePipeline([[null, 61], [null, 1], [null, 30_000]]);
      mockGetRedis.mockReturnValue({ pipeline: () => pipeline });
      const refused = await teamSaManageReadLimiter.check("test:team-sa-read:61");
      expect(refused.allowed).toBe(false);
      mockGetRedis.mockReturnValue({ pipeline: () => makePipeline([[null, 60], [null, 1], [null, 30_000]]) });
      expect((await teamSaManageReadLimiter.check("test:team-sa-read:60")).allowed).toBe(true);
    });
  });

  describe("saGrantFetchLimiter", () => {
    it("fails closed (redisErrored) when Redis is unreachable — no in-memory fallback", async () => {
      mockGetRedis.mockReturnValue(null);
      await assertRedisFailClosedResult({
        limiter: saGrantFetchLimiter,
        key: "test:sa-grant:fail-closed",
      });
    });
  });

  // A re-key pass over the largest rotatable team must fit in one window:
  // each limiter allows the pass's own request count and refuses past its
  // derived budget.
  describe("team re-key pass limiters", () => {
    const fullTeamAttachments = TEAM_ROTATE_ENTRIES_MAX * MAX_ATTACHMENTS_PER_ENTRY;
    const atCount = async (limiter: typeof teamEntryRekeyLimiter, count: number) => {
      mockGetRedis.mockReturnValue({ pipeline: () => makePipeline([[null, count], [null, 0], [null, 60_000]]) });
      return (await limiter.check("test:team:rekey")).allowed;
    };

    it.each([
      ["migrate: every legacy attachment of a full team, plus one retry per entry", teamAttachmentMigrateLimiter, fullTeamAttachments + TEAM_ROTATE_ENTRIES_MAX],
      ["re-key POST: every entry of a full team, plus one retry each", teamEntryRekeyLimiter, 2 * TEAM_ROTATE_ENTRIES_MAX],
      ["reads: 3 entry reads and 1 page read per entry, plus one per migrated attachment", teamRekeyReadLimiter, 4 * TEAM_ROTATE_ENTRIES_MAX + fullTeamAttachments],
    ])("%s", async (_label, limiter, budget) => {
      expect(await atCount(limiter, budget)).toBe(true);
      expect(await atCount(limiter, budget + 1)).toBe(false);
    });
  });
});
