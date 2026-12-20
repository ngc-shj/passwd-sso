import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "..", "checks", "check-sa-scope-where.mjs");

const SCHEMA = `model Team {
  id              String           @id
  serviceAccounts ServiceAccount[]
}
model ServiceAccount {
  id String @id
}
model ServiceAccountEntryGrant {
  id             String         @id
  serviceAccount ServiceAccount @relation(fields: [serviceAccountId], references: [id])
}
`;
const IMPORT = `import { saWhere, saWhereUnique, saListWhere, saTokenWhere, saTokenListWhere, saTokenUnrevokedWhere, lockServiceAccount } from "@/lib/services/service-account-scope";\n`;
const ROUTE = "src/app/api/teams/[teamId]/service-accounts/route.ts";

let root;

/** Each fixture holds one site, in the teams route, unless it says otherwise. */
const ONE_TEAM_SITE = { "src/lib/services": 0, "src/app/api/teams": 1 };

function run(expected = ONE_TEAM_SITE) {
  try {
    return {
      code: 0,
      out: execFileSync("node", [GATE], {
        encoding: "utf8",
        env: { ...process.env, SA_SCOPE_WHERE_ROOT: root, SA_SCOPE_WHERE_EXPECTED: JSON.stringify(expected) },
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

/** The schema, both scan roots, and one fixture file. */
function fixture(body, rel = ROUTE, expected = ONE_TEAM_SITE) {
  write("prisma/schema.prisma", SCHEMA);
  write("src/lib/services/keep.ts", "export {};\n");
  write("src/app/api/teams/keep.ts", "export {};\n");
  write(rel, body);
  return run(expected);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sa-scope-where-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("check-sa-scope-where: passes", () => {
  it("the migrated collection GET: findMany on saListWhere", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccount.findMany({ where: saListWhere(s), select: { id: true } });`);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("sites=1");
  });

  it("the migrated grant POST lock: lockServiceAccount(..., \"share\")", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s, id) => lockServiceAccount(tx, s, id, "share");`);
    expect(r.code, r.out).toBe(0);
  });

  it("a token lookup on saTokenWhere, and an AND that narrows a helper", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => [
      tx.serviceAccountToken.findFirst({ where: saTokenWhere(s, "sa", "tok") }),
      tx.serviceAccountToken.count({ where: { AND: [saTokenListWhere(s, "sa"), { revokedAt: null }] } }),
    ];`, ROUTE, { "src/lib/services": 0, "src/app/api/teams": 2 });
    expect(r.code, r.out).toBe(0);
  });

  it("the manual revokers' CAS: updateMany on saTokenUnrevokedWhere", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccountToken.updateMany({ where: saTokenUnrevokedWhere(s, "sa", "tok"), data: {} });`);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("sites=1");
  });

  it("a relation filter on saWhere, and a relation select (no predicate)", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccountEntryGrant.findMany({
      where: { teamId: "t", serviceAccount: saWhere(s, "sa") },
      select: { serviceAccount: { select: { name: true } } },
    });`);
    expect(r.code, r.out).toBe(0);
  });

  it("a list relation filter whose some is a helper", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.team.findMany({ where: { serviceAccounts: { some: saListWhere(s) } } });`);
    expect(r.code, r.out).toBe(0);
  });

  it("a create (no predicate)", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => [tx.serviceAccount.create({ data: {} }), tx.serviceAccount.findMany({ where: saListWhere(s) })];`);
    expect(r.code, r.out).toBe(0);
  });
});

describe("check-sa-scope-where: refuses", () => {
  it("the collection GET before migration: an inline { teamId, tenantId }", () => {
    const r = fixture(`export const f = (tx, teamId, tenantId) => tx.serviceAccount.findMany({ where: { teamId, tenantId } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccount.findMany: where is not a direct");
  });

  it("a dropped teamId (tenant-only inline predicate)", () => {
    const r = fixture(`export const f = (tx, id, tenantId) => tx.serviceAccount.findFirst({ where: { id, tenantId } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccount.findFirst: where is not a direct");
  });

  it("a token lookup by bare tokenId", () => {
    const r = fixture(`export const f = (tx, tokenId) => tx.serviceAccountToken.update({ where: { id: tokenId }, data: {} });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken.update: where is not a direct");
  });

  it("a token lookup on an SA helper (wrong model's helper)", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccountToken.findFirst({ where: saWhere(s, "x") });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken.findFirst: where is not a direct");
  });

  it("a spread beside a helper call", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccount.findFirst({ where: { ...saWhere(s, "x"), teamId: undefined } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("where is not a direct");
  });

  it("the CAS spelled inline: a token helper spread beside revokedAt", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccountToken.updateMany({ where: { ...saTokenWhere(s, "sa", "tok"), revokedAt: null }, data: {} });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken.updateMany: where is not a direct");
  });

  it("a token helper on a service-account write", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccount.updateMany({ where: saTokenUnrevokedWhere(s, "sa", "tok"), data: {} });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccount.updateMany: where is not a direct");
  });

  it("a where held in a variable", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => { const where = saWhere(s, "x"); return tx.serviceAccount.findFirst({ where }); };`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("where is not a direct");
  });

  it("a missing where", () => {
    const r = fixture(`export const f = (tx) => tx.serviceAccount.findMany({ select: { id: true } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("where is not a direct");
  });

  it("an inline relation filter (the sa-grants routes' shape)", () => {
    const r = fixture(`export const f = (tx, teamId) => tx.serviceAccountEntryGrant.findMany({ where: { teamId, serviceAccount: { teamId, isActive: true } } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("relation filter serviceAccount is not a direct");
  });

  it("an inline list relation filter", () => {
    const r = fixture(`export const f = (tx, teamId) => tx.team.findMany({ where: { serviceAccounts: { some: { teamId } } } });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("relation filter serviceAccounts is not a direct");
  });

  it("a raw lock (the grant POST before migration)", () => {
    const r = fixture("export const f = (tx, id, teamId) => tx.$queryRaw`SELECT is_active FROM service_accounts WHERE id = ${id}::uuid AND team_id = ${teamId}::uuid FOR SHARE`;");
    expect(r.code).toBe(1);
    expect(r.out).toContain("raw SQL over service_accounts");
  });

  it("a raw token UPDATE", () => {
    const r = fixture("export const f = (tx) => tx.$executeRaw`UPDATE service_account_tokens SET revoked_at = now()`;");
    expect(r.code).toBe(1);
    expect(r.out).toContain("raw SQL over service_account_tokens");
  });

  it("an aliased delegate", () => {
    const r = fixture(`export const f = (tx) => { const d = tx.serviceAccount; return d.findMany({}); };`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccount reached through an alias");
  });

  it("a destructured delegate", () => {
    const r = fixture(`export const f = (tx) => { const { serviceAccountToken } = tx; return serviceAccountToken; };`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccountToken destructured from a client");
  });

  it("a helper imported from elsewhere or aliased", () => {
    const r = fixture(`import { saWhere } from "./local";\nimport { saListWhere as w } from "@/lib/services/service-account-scope";\nexport const f = (tx, s) => tx.serviceAccount.findFirst({ where: saWhere(s, "x") });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("saWhere is not imported unaliased from");
    expect(r.out).toContain("saListWhere is not imported unaliased from");
  });

  it("a local function named like a helper", () => {
    const r = fixture(`function saWhere() { return {}; }\nexport const f = (tx) => tx.serviceAccount.findFirst({ where: saWhere() });`);
    expect(r.code).toBe(1);
    expect(r.out).toContain("local declaration named like the scope helper saWhere");
  });

  it("a service-layer file, too", () => {
    const r = fixture(`export const f = (tx, id) => tx.serviceAccount.delete({ where: { id } });`, "src/lib/services/service-account-service.ts");
    expect(r.code).toBe(1);
    expect(r.out).toContain("serviceAccount.delete: where is not a direct");
  });

  it("prints the site count per target against the pinned one", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccount.findMany({ where: saListWhere(s) });`);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("src/app/api/teams: 1 site(s) (expected 1)");
    expect(r.out).toContain("src/lib/services: 0 site(s) (expected 0)");
  });

  it("a scan that finds one site fewer than pinned", () => {
    const r = fixture(`${IMPORT}export const f = (tx, s) => tx.serviceAccount.findMany({ where: saListWhere(s) });`, ROUTE, {
      "src/lib/services": 0,
      "src/app/api/teams": 2,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("src/app/api/teams: found 1 site(s), fewer than the pinned 2");
  });

  it("a scan that finds one site more than pinned, per target", () => {
    const r = fixture(
      `${IMPORT}export const f = (tx, s) => tx.serviceAccount.findMany({ where: saListWhere(s) });`,
      "src/lib/services/service-account-service.ts",
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("src/lib/services: found 1 site(s), more than the pinned 0");
    expect(r.out).toContain("src/app/api/teams: found 0 site(s), fewer than the pinned 1");
  });

  it("a missing scan target", () => {
    write("prisma/schema.prisma", SCHEMA);
    write(ROUTE, "export {};\n");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("scan target(s) missing");
  });
});
