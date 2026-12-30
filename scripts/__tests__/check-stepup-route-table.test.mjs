/**
 * Self-test for scripts/checks/check-stepup-route-table.mjs. Runs under both
 * `node --test` (the metric command) and vitest (the repo suite), so the
 * runner's describe/it come from whichever one is present.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { describe, it, beforeEach, afterEach } = globalThis.describe
  ? globalThis
  : await import("node:test");

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHECK = join(REPO_ROOT, "scripts/checks/check-stepup-route-table.mjs");

const DOC_HEAD = "# doc\n\n";
const TABLE_HEAD = "| Route | Method(s) | Class |\n|---|---|---|\n";
const STEPUP = "const e = await requireRecentCurrentAuthMethod(req, id); if (e) return e;";

function route(methods) {
  const lines = [];
  for (const [m, gated] of Object.entries(methods)) {
    lines.push(`async function handle${m}(req) { ${gated ? STEPUP : ""} return null; }`);
    lines.push(`export const ${m} = withRequestLog(handle${m});`);
  }
  return lines.join("\n");
}

let root;

function write(rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text, "utf8");
}

function doc({ tenantRows, deferredRows = "" }) {
  return (
    DOC_HEAD +
    `## Tenant routes (gated)\n\n${TABLE_HEAD}${tenantRows}\n` +
    `## Team routes (gated)\n\n${TABLE_HEAD}| \`/api/teams/[teamId]/policy\` | PUT | security policy |\n\n` +
    `## Vault-data permanent-delete routes (gated — class 7)\n\n${TABLE_HEAD}| \`/api/vault/reset\` | POST | x |\n\n` +
    `## Deferred / not-yet-gated (tracked)\n\n| Route | Method | Why |\n|---|---|---|\n${deferredRows}\n`
  );
}

const CLEAN_ROWS = "| `/api/tenant/webhooks` | POST, DELETE | external sink |\n";

function seedClean() {
  write("docs/security/step-up-reauth-routes.md", doc({ tenantRows: CLEAN_ROWS }));
  write("scripts/checks/stepup-delete-exempt.txt", "# none\n");
  write("scripts/checks/stepup-ungated-routes.txt", "# none\n");
  write("src/app/api/tenant/webhooks/route.ts", route({ POST: true, DELETE: true, GET: false }));
  write("src/app/api/teams/[teamId]/policy/route.ts", route({ PUT: true }));
}

function count(which) {
  const r = spawnSync("node", [CHECK, "--count", which], {
    encoding: "utf8",
    env: { ...process.env, STEPUP_TABLE_ROOT: root },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function run() {
  return spawnSync("node", [CHECK], { encoding: "utf8", env: { ...process.env, STEPUP_TABLE_ROOT: root } });
}

describe("check-stepup-route-table", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "stepup-table-"));
    seedClean();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("passes clean fixed data and prints bare numbers", () => {
    assert.equal(run().status, 0);
    assert.equal(count("gaps"), "0");
    assert.equal(count("contradictions"), "0");
    assert.equal(count("unlisted"), "0");
  });

  it("fails when one method of a multi-method route lacks the call", () => {
    write("src/app/api/tenant/webhooks/route.ts", route({ POST: true, DELETE: false }));
    assert.equal(count("gaps"), "1");
    assert.equal(run().status, 1);
  });

  it("does not count a step-up call that sits only in a comment", () => {
    write(
      "src/app/api/tenant/webhooks/route.ts",
      route({ POST: true }) +
        "\n// await requireRecentCurrentAuthMethod(req, id)\nasync function handleDELETE(req) { /* requireRecentCurrentAuthMethod( */ return null; }\nexport const DELETE = withRequestLog(handleDELETE);",
    );
    assert.equal(count("gaps"), "1");
  });

  it("accepts a call made through a same-file helper the handler calls", () => {
    write(
      "src/app/api/tenant/webhooks/route.ts",
      `async function guard(req) { ${STEPUP} return null; }
async function handlePOST(req) { const g = await guard(req); if (g) return g; return null; }
async function handleDELETE(req) { const g = await guard(req); if (g) return g; return null; }
export const POST = withRequestLog(handlePOST);
export const DELETE = withRequestLog(handleDELETE);`,
    );
    assert.equal(count("gaps"), "0");
  });

  it("fails when the helper a handler calls does not call step-up", () => {
    write(
      "src/app/api/tenant/webhooks/route.ts",
      route({ POST: true }) +
        "\nasync function noop() { return null; }\nasync function handleDELETE(req) { return noop(); }\nexport const DELETE = withRequestLog(handleDELETE);",
    );
    assert.equal(count("gaps"), "1");
  });

  it("does not count a step-up call inside a nested function nobody calls", () => {
    write(
      "src/app/api/tenant/webhooks/route.ts",
      route({ POST: true }) +
        `\nasync function handleDELETE(req) { async function guard() { ${STEPUP} } return null; }\nexport const DELETE = withRequestLog(handleDELETE);`,
    );
    assert.equal(count("gaps"), "1");
  });

  it("accepts a step-up call inside a nested function the handler calls", () => {
    write(
      "src/app/api/tenant/webhooks/route.ts",
      route({ POST: true }) +
        `\nasync function handleDELETE(req) { async function guard() { ${STEPUP} } await guard(); return null; }\nexport const DELETE = withRequestLog(handleDELETE);`,
    );
    assert.equal(count("gaps"), "0");
  });

  it("counts a mutating route at the scan root itself as unlisted", () => {
    write("src/app/api/teams/route.ts", route({ POST: false }));
    assert.equal(count("unlisted"), "1");
  });

  it("fails when a table row is deleted but the route still mutates", () => {
    write("docs/security/step-up-reauth-routes.md", doc({ tenantRows: "| `/api/tenant/webhooks` | POST | external sink |\n" }));
    assert.equal(count("unlisted"), "1");
    assert.equal(run().status, 1);
  });

  it("fails on a new mutating route in no table and no exception list", () => {
    write("src/app/api/teams/[teamId]/brand-new/route.ts", route({ POST: false }));
    assert.equal(count("unlisted"), "1");
  });

  it("accepts a new mutating route that has a reasoned ungated entry", () => {
    write("src/app/api/teams/[teamId]/brand-new/route.ts", route({ POST: false }));
    write("scripts/checks/stepup-ungated-routes.txt", "POST /api/teams/[teamId]/brand-new  # content CRUD, no key consequence\n");
    assert.equal(count("unlisted"), "0");
    assert.equal(run().status, 0);
  });

  it("counts a gated route that is also in the exempt file as a contradiction and not as a gap", () => {
    write("scripts/checks/stepup-delete-exempt.txt", "src/app/api/tenant/webhooks/route.ts  # dual-admin token ceremony\n");
    assert.equal(count("contradictions"), "1");
    assert.equal(count("gaps"), "0");
  });

  it("counts an exempt route with no step-up call as a contradiction only", () => {
    write("src/app/api/tenant/webhooks/route.ts", route({ POST: false, DELETE: false }));
    write("scripts/checks/stepup-delete-exempt.txt", "src/app/api/tenant/webhooks/route.ts  # dual-admin token ceremony\n");
    assert.equal(count("contradictions"), "1");
    assert.equal(count("gaps"), "0");
  });

  it("sees a route.tsx file as a route", () => {
    write("src/app/api/teams/[teamId]/tsx-route/route.tsx", route({ POST: false }));
    assert.equal(count("unlisted"), "1");
  });

  it("does not count a Deferred route as a gap or unlisted", () => {
    write("src/app/api/teams/[teamId]/invitations/route.ts", route({ POST: false }));
    write("docs/security/step-up-reauth-routes.md", doc({ tenantRows: CLEAN_ROWS, deferredRows: "| `/api/teams/[teamId]/invitations` | POST | precursor |\n" }));
    assert.equal(count("gaps"), "0");
    assert.equal(count("unlisted"), "0");
  });

  it("reports 0 for all three counts on the real tree", () => {
    for (const which of ["gaps", "contradictions", "unlisted"]) {
      const r = spawnSync("node", [CHECK, "--count", which], { encoding: "utf8", env: { ...process.env, STEPUP_TABLE_ROOT: "" } });
      assert.equal(r.stdout.trim(), "0", which);
    }
  });
});
