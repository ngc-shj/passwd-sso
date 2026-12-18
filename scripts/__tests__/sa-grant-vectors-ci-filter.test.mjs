/**
 * The SA-grant vector file lives under cli/ and is read by two suites: the
 * CLI's and the root parity test's (src/__tests__/sa-grant-parity.test.ts).
 * ci.yml decides which jobs a PR runs from path filters, and `app` — the
 * filter the server tests run under — lists no cli/ path but this one and the
 * audit-anchor vectors. Without it a PR that changes only the vectors runs the
 * CLI suite and skips the parity test, and the two implementations stop being
 * held to the same file.
 */
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";

const ROOT = process.cwd();
const VECTORS = "cli/src/__tests__/fixtures/sa-grant-vectors.json";
const ROOT_SUITE = "src/__tests__/sa-grant-parity.test.ts";
const CLI_SUITE = "cli/src/__tests__/unit/crypto-sa-grant.test.ts";

function pathFilters() {
  const workflow = load(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
  const step = workflow.jobs.changes.steps.find((s) => s.id === "filter");
  return load(step.with.filters);
}

describe("ci.yml path filters and the SA-grant vector file", () => {
  it("the file exists and both suites read it", () => {
    expect(existsSync(join(ROOT, VECTORS))).toBe(true);
    expect(readFileSync(join(ROOT, ROOT_SUITE), "utf8")).toContain("sa-grant-vectors.json");
    expect(readFileSync(join(ROOT, CLI_SUITE), "utf8")).toContain("sa-grant-vectors.json");
  });

  it("the app filter lists the vector file by its exact path", () => {
    expect(pathFilters().app).toContain(VECTORS);
  });

  it("the cli filter covers it through cli/**", () => {
    expect(pathFilters().cli).toContain("cli/**");
  });

  it("the only cli/ entries in the app filter are the vector files", () => {
    const cliEntries = pathFilters().app.filter((p) => p.startsWith("cli/") || p === "**");
    expect(cliEntries.sort()).toEqual([
      "cli/src/__tests__/fixtures/audit-anchor-vectors.json",
      VECTORS,
    ]);
  });
});
