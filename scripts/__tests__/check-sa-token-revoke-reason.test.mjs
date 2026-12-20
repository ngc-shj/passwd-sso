import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "..", "checks", "check-sa-token-revoke-reason.mjs");

const SCHEMA = `model ServiceAccount {
  id     String                @id
  tokens ServiceAccountToken[]
}
model ServiceAccountToken {
  id String @id
}
`;

let root;

/** Each fixture holds one write site unless it says otherwise. */
function run(expected = { src: 1 }) {
  try {
    return {
      code: 0,
      out: execFileSync("node", [GATE], {
        encoding: "utf8",
        env: { ...process.env, SA_TOKEN_REVOKE_REASON_ROOT: root, SA_TOKEN_REVOKE_REASON_EXPECTED: JSON.stringify(expected) },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

function write(rel, body) {
  mkdirSync(join(root, dirname(rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
}

/** One fixture file under src/ plus a schema. */
function fixture(body) {
  write("prisma/schema.prisma", SCHEMA);
  write("src/lib/fixture.ts", body);
  return run();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sa-token-revoke-reason-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("check-sa-token-revoke-reason: passes", () => {
  it("an update that revokes with a reason", () => {
    const r = fixture(`export const f = (tx) => tx.serviceAccountToken.update({ where: { id: "x" }, data: { revokedAt: new Date(), revokedReason: "MANUAL" } });`);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("sites=1");
  });

  it("an update that does not revoke (lastUsedAt)", () => {
    const r = fixture(`export const f = (tx) => tx.serviceAccountToken.update({ where: { id: "x" }, data: { lastUsedAt: new Date() } });`);
    expect(r.code, r.out).toBe(0);
  });

  it("a nested write that revokes with a reason", () => {
    const r = fixture(`export const f = (tx) => tx.serviceAccount.update({ where: { id: "x" }, data: { tokens: { updateMany: { where: {}, data: { revokedAt: new Date(), revokedReason: "CONTAINED" } } } } });`);
    expect(r.code, r.out).toBe(0);
  });

  it("a raw read of revoked_at", () => {
    const r = fixture("export const f = (tx) => { tx.serviceAccountToken.update({ where: { id: 'x' }, data: {} }); return tx.$queryRaw`SELECT id FROM service_account_tokens WHERE revoked_at IS NULL`; };");
    expect(r.code, r.out).toBe(0);
  });
});

describe("check-sa-token-revoke-reason: refuses", () => {
  it.each(["update", "updateMany", "updateManyAndReturn"])("%s setting revokedAt without revokedReason", (method) => {
    const r = fixture(`export const f = (tx) => tx.serviceAccountToken.${method}({ where: {}, data: { revokedAt: new Date() } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`serviceAccountToken.${method}: data sets revokedAt without revokedReason`);
  });

  it("an upsert whose update arm revokes without a reason", () => {
    const r = fixture(`export const f = (tx) => tx.serviceAccountToken.upsert({ where: { id: "x" }, create: {}, update: { revokedAt: new Date() } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("update sets revokedAt without revokedReason");
  });

  it("a shorthand revokedAt without a reason", () => {
    const r = fixture(`export const f = (tx, revokedAt) => tx.serviceAccountToken.updateMany({ where: {}, data: { revokedAt } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("data sets revokedAt without revokedReason");
  });

  it("data built in a variable", () => {
    const r = fixture(`export const f = (tx) => { const data = { revokedAt: new Date(), revokedReason: "MANUAL" }; return tx.serviceAccountToken.update({ where: { id: "x" }, data }); };`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("data is not an object literal");
  });

  it("arguments built in a variable", () => {
    const r = fixture(`export const f = (tx, args) => tx.serviceAccountToken.update(args);`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("arguments are not an object literal");
  });

  it("a spread in data", () => {
    const r = fixture(`export const f = (tx, extra) => tx.serviceAccountToken.update({ where: { id: "x" }, data: { ...extra, lastUsedAt: null } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("data spreads a value");
  });

  it("a nested write that revokes without a reason", () => {
    const r = fixture(`export const f = (tx) => tx.serviceAccount.update({ where: { id: "x" }, data: { tokens: { updateMany: { where: {}, data: { revokedAt: new Date() } } } } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("tokens: nested updateMany: data sets revokedAt without revokedReason");
  });

  it("a raw UPDATE service_account_tokens SET revoked_at", () => {
    const r = fixture("export const f = (tx) => { tx.serviceAccountToken.update({ where: { id: 'x' }, data: {} }); return tx.$executeRaw`UPDATE service_account_tokens SET revoked_at = now(), revoked_reason = 'MANUAL' WHERE id = ${1}`; };");
    expect(r.code).toBe(1);
    expect(r.out).toContain("raw UPDATE service_account_tokens SET revoked_at");
  });

  it("an aliased delegate", () => {
    const r = fixture(`export const f = (tx) => { const d = tx.serviceAccountToken; return d.update({ where: { id: "x" }, data: { revokedAt: new Date() } }); };`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken reached through an alias");
  });

  it("a destructured delegate", () => {
    const r = fixture(`export const f = (tx) => { const { serviceAccountToken } = tx; return serviceAccountToken; };`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken destructured");
  });

  it("element access to the delegate", () => {
    const r = fixture(`export const f = (tx) => tx["serviceAccountToken"].update({ where: { id: "x" }, data: { revokedAt: new Date() } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken reached by element access");
  });

  const ONE_SITE = `export const f = (tx) => tx.serviceAccountToken.update({ where: { id: "x" }, data: { revokedAt: new Date(), revokedReason: "MANUAL" } });`;

  it("prints the site count per target against the pinned one", () => {
    write("prisma/schema.prisma", SCHEMA);
    write("src/lib/fixture.ts", ONE_SITE);
    const r = run({ src: 1 });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("src: 1 serviceAccountToken write site(s) (expected 1)");
  });

  it("a scan that finds one site fewer than pinned", () => {
    write("prisma/schema.prisma", SCHEMA);
    write("src/lib/fixture.ts", ONE_SITE);
    const r = run({ src: 2 });
    expect(r.code).toBe(1);
    expect(r.out).toContain("src: found 1 serviceAccountToken write site(s), fewer than the pinned 2");
  });

  it("a scan that finds one site more than pinned", () => {
    write("prisma/schema.prisma", SCHEMA);
    write("src/lib/fixture.ts", ONE_SITE);
    const r = run({ src: 0 });
    expect(r.code).toBe(1);
    expect(r.out).toContain("src: found 1 serviceAccountToken write site(s), more than the pinned 0");
  });

  it("a schema with no relation to ServiceAccountToken (derivation broke)", () => {
    write("prisma/schema.prisma", "model Other {\n  id String @id\n}\n");
    write("src/lib/fixture.ts", "export const x = 1;");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("derivation broke");
  });
});
