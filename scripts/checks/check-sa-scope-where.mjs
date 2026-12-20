#!/usr/bin/env node
/**
 * CI guard for invariant I1 of docs/archive/review/team-admin-service-accounts-plan.md
 * (C2): in the service layer and under src/app/api/teams/**, every predicate
 * over a service account or its tokens comes from a helper in
 * src/lib/services/service-account-scope.ts, so the team scope's `teamId`
 * (and every scope's `tenantId`) cannot be dropped at one site.
 *
 * ─── Member set, derived by AST ───
 *
 *  1. Every call `<client>.serviceAccount.<method>(…)` /
 *     `<client>.serviceAccountToken.<method>(…)` whose method takes a `where`
 *     (find*, update*, delete*, upsert, count, aggregate, groupBy): its
 *     argument is an object literal with no spread, and its `where` is a
 *     DIRECT call of that model's helpers, or `{ AND: [<helper call>, …] }`
 *     (an AND can only narrow the helper's rows). Creates take no predicate
 *     and are not sites.
 *  2. Every relation filter onto ServiceAccount inside a call's `where` tree
 *     (relation names read from prisma/schema.prisma: every field whose type
 *     is ServiceAccount): its value is a direct saWhere / saWhereUnique /
 *     saListWhere call, or for a list relation `{ some | every | none: <that> }`.
 *     A relation SELECT or INCLUDE is not a predicate and is not a site.
 *  3. Raw SQL naming service_accounts / service_account_tokens as a table
 *     (after FROM, JOIN, UPDATE, INTO or DELETE FROM) in any string or template
 *     literal: refused. lockServiceAccount is the one raw lock; its calls are
 *     counted as sites.
 *
 * Refused as undecidable: a `where` built in a variable, a spread beside a
 * helper call (a sibling key can override the helper's), an aliased,
 * destructured or element-accessed delegate.
 *
 * The helper module itself is the one place the predicates are spelled out and
 * is not scanned (service-account-scope.test.ts pins its shapes).
 *
 * KNOWN LIMIT: names are read from syntax (no Program). A helper imported
 * under another name, or a local function named like a helper, is taken at its
 * name; the import of each helper from the scope module is checked to close
 * the second.
 *
 * Site counts per target are pinned in EXPECTED (exact, both directions).
 *
 * Exit 0 = OK. Exit 1 = a violation, a site count that differs from EXPECTED,
 * or a scan target is missing.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Node, SyntaxKind } from "ts-morph";
import { createAstProject, sourceFilesFrom } from "./lib/ast-project.mjs";
import { TOKEN, nameOf, sqlInputFromNode, tokenizeSql } from "./lib/sql-scan.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SA_SCOPE_WHERE_ROOT ?? join(__dirname, "..", "..");
const TARGETS = ["src/lib/services", "src/app/api/teams"];
const HELPER_MODULE_PATH = "src/lib/services/service-account-scope.ts";
const HELPER_MODULE = "@/lib/services/service-account-scope";
/**
 * Sites per scan target in the real tree, pinned exactly. A count that moves in
 * either direction fails: fewer means the scan stopped matching a site, more
 * means a new site to review. Update after reviewing the listed sites. The env
 * override (a JSON object of the same shape) is for the self-test fixtures.
 */
const EXPECTED = JSON.parse(process.env.SA_SCOPE_WHERE_EXPECTED ?? "null") ?? {
  "src/lib/services": 22,
  "src/app/api/teams": 2,
};

const HELPERS = {
  serviceAccount: new Set(["saWhere", "saWhereUnique", "saListWhere"]),
  serviceAccountToken: new Set(["saTokenWhere", "saTokenUnrevokedWhere", "saTokenListWhere"]),
};
const ALL_HELPERS = new Set([...HELPERS.serviceAccount, ...HELPERS.serviceAccountToken]);
const LOCK_HELPER = "lockServiceAccount";
const TABLES = new Set(["service_accounts", "service_account_tokens"]);
const WHERE_METHODS = new Set([
  "findFirst", "findFirstOrThrow", "findMany", "findUnique", "findUniqueOrThrow",
  "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany",
  "count", "aggregate", "groupBy",
]);
const CREATE_METHODS = new Set(["create", "createMany", "createManyAndReturn"]);
const CLIENT_RECEIVER = /(^|\.)(tx|prisma|db|client|\w*Prisma|\w*Tx)$/;
const LIST_FILTER_KEYS = new Set(["some", "every", "none"]);

/** Relation fields typed ServiceAccount: `{ name, list }`. */
function relationFields(schemaText) {
  const out = new Map();
  for (const block of schemaText.matchAll(/^model\s+\w+\s*\{([\s\S]*?)^\}/gm)) {
    for (const line of block[1].split("\n")) {
      const m = line.trim().match(/^(\w+)\s+ServiceAccount(\[\])?\??(\s|$)/);
      if (m) out.set(m[1], { list: m[2] === "[]" });
    }
  }
  return out;
}

const missing = TARGETS.filter((t) => !existsSync(join(ROOT, t)));
if (missing.length > 0) {
  console.error(`FAIL: check-sa-scope-where: scan target(s) missing under ${ROOT}: ${missing.join(", ")}`);
  process.exit(1);
}
const RELATIONS = relationFields(readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8"));
if (RELATIONS.size === 0) {
  console.error("FAIL: check-sa-scope-where: no relation field of type ServiceAccount in prisma/schema.prisma (derivation broke)");
  process.exit(1);
}

const lineOf = (rel, node) => `${rel}:${node.getStartLineNumber()}`;

const calleeName = (node) =>
  Node.isCallExpression(node) && Node.isIdentifier(node.getExpression()) ? node.getExpression().getText() : null;

/** Whether `node` is a direct call of one of `helpers`. */
const isHelperCall = (node, helpers) => node !== undefined && helpers.has(calleeName(node) ?? "");

/** A `where` value that takes its rows from a helper: the call, or an AND whose first element is one. */
function wherePasses(value, helpers) {
  if (isHelperCall(value, helpers)) return true;
  if (!value || !Node.isObjectLiteralExpression(value)) return false;
  const props = value.getProperties();
  if (props.length !== 1 || !Node.isPropertyAssignment(props[0]) || props[0].getName() !== "AND") return false;
  const and = props[0].getInitializer();
  return !!and && Node.isArrayLiteralExpression(and) && isHelperCall(and.getElements()[0], helpers);
}

function propOf(obj, name) {
  return obj.getProperties().find((p) => (Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p)) && p.getName() === name);
}

/**
 * Relation filters onto ServiceAccount under a `where` value: how many, and
 * the problems. A helper call is not entered (its output is the helper's).
 */
function relationFilters(where, rel) {
  const out = [];
  let found = 0;
  if (!where || !Node.isObjectLiteralExpression(where)) return { found, problems: out };
  const visit = (obj) => {
    for (const p of obj.getProperties()) {
      if (Node.isSpreadAssignment(p)) continue;
      if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) continue;
      const name = p.getName();
      const value = Node.isPropertyAssignment(p) ? p.getInitializer() : p;
      const relation = RELATIONS.get(name);
      if (relation) {
        found++;
        const ok = relation.list
          ? value && Node.isObjectLiteralExpression(value) && value.getProperties().length > 0
            && value.getProperties().every((q) => Node.isPropertyAssignment(q) && LIST_FILTER_KEYS.has(q.getName())
              && isHelperCall(q.getInitializer(), HELPERS.serviceAccount))
          : isHelperCall(value, HELPERS.serviceAccount);
        if (!ok) out.push(`${lineOf(rel, p)}  relation filter ${name} is not a direct saWhere / saWhereUnique / saListWhere call`);
        continue;
      }
      if (value && Node.isObjectLiteralExpression(value)) visit(value);
      if (value && Node.isArrayLiteralExpression(value)) {
        for (const el of value.getElements()) if (Node.isObjectLiteralExpression(el)) visit(el);
      }
    }
  };
  visit(where);
  return { found, problems: out };
}

/** Whether a literal names a covered table after FROM / JOIN / UPDATE / INTO (DELETE FROM included). */
function namesTable(lit) {
  const input = sqlInputFromNode(lit);
  if (input === null) return null;
  const tokens = tokenizeSql(input);
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    if (t.type !== TOKEN.WORD || !["FROM", "JOIN", "UPDATE", "INTO"].includes(t.upper)) continue;
    let j = i + 1;
    if (tokens[j]?.type === TOKEN.WORD && tokens[j].upper === "ONLY") j++;
    // [schema.]table
    if (tokens[j + 1]?.type === TOKEN.DOT) j += 2;
    const name = tokens[j];
    if (name && (name.type === TOKEN.WORD || name.type === TOKEN.QIDENT) && TABLES.has(nameOf(name))) return nameOf(name);
  }
  return null;
}

const project = createAstProject();
const violations = [];
const siteCounts = Object.fromEntries(TARGETS.map((t) => [t, 0]));
let scanned = 0;

for (const { rel, sf } of sourceFilesFrom(project, TARGETS, ROOT)) {
  if (rel === HELPER_MODULE_PATH) continue;
  scanned++;
  const target = TARGETS.find((t) => rel === t || rel.startsWith(`${t}/`));
  let sites = 0;

  // A helper name must come from the scope module, unaliased.
  for (const d of sf.getImportDeclarations()) {
    for (const n of d.getNamedImports()) {
      if (!ALL_HELPERS.has(n.getName()) && n.getName() !== LOCK_HELPER) continue;
      if (d.getModuleSpecifierValue() !== HELPER_MODULE || n.getAliasNode()) {
        violations.push(`${lineOf(rel, n)}  ${n.getName()} is not imported unaliased from ${HELPER_MODULE}`);
      }
    }
  }
  // The raw lock's sites: counted, as the one raw SQL over these tables.
  sites += sf.getDescendantsOfKind(SyntaxKind.CallExpression).filter((c) => calleeName(c) === LOCK_HELPER).length;
  for (const fn of sf.getDescendants().filter((n) => Node.isFunctionDeclaration(n) || Node.isVariableDeclaration(n))) {
    const name = fn.getName?.();
    if (name && (ALL_HELPERS.has(name) || name === LOCK_HELPER)) violations.push(`${lineOf(rel, fn)}  local declaration named like the scope helper ${name}`);
  }

  for (const access of sf.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    const model = access.getName();
    if (!(model in HELPERS) || !CLIENT_RECEIVER.test(access.getExpression().getText())) continue;
    const parent = access.getParent();
    const method = Node.isPropertyAccessExpression(parent) && parent.getExpression() === access ? parent.getName() : null;
    const call = method ? parent.getParent() : null;
    if (method === "fields") continue;
    if (!method || !Node.isCallExpression(call) || call.getExpression() !== parent) {
      violations.push(`${lineOf(rel, access)}  ${model} reached through an alias`);
      continue;
    }
    if (CREATE_METHODS.has(method)) continue;
    if (!WHERE_METHODS.has(method)) {
      violations.push(`${lineOf(rel, call)}  ${model}.${method} is not a method this guard can read`);
      continue;
    }
    sites++;
    const args = call.getArguments()[0];
    if (!args || !Node.isObjectLiteralExpression(args) || args.getProperties().some((p) => Node.isSpreadAssignment(p))) {
      violations.push(`${lineOf(rel, call)}  ${model}.${method}: arguments are not an object literal without spreads`);
      continue;
    }
    const whereProp = propOf(args, "where");
    const where = whereProp && Node.isPropertyAssignment(whereProp) ? whereProp.getInitializer() : whereProp;
    if (!wherePasses(where, HELPERS[model])) {
      violations.push(`${lineOf(rel, call)}  ${model}.${method}: where is not a direct ${[...HELPERS[model]].join(" / ")} call`);
    }
  }

  for (const el of sf.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)) {
    const arg = el.getArgumentExpression();
    const literal = arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)) ? arg.getLiteralText() : null;
    if (literal !== null && literal in HELPERS) violations.push(`${lineOf(rel, el)}  ${literal} reached by element access`);
  }
  for (const be of sf.getDescendantsOfKind(SyntaxKind.BindingElement)) {
    const name = (be.getPropertyNameNode() ?? be.getNameNode()).getText();
    if (!(name in HELPERS)) continue;
    const owner = be.getParent()?.getParent();
    const init = owner && Node.isVariableDeclaration(owner) ? owner.getInitializer()?.getText() : undefined;
    if (init && CLIENT_RECEIVER.test(init)) violations.push(`${lineOf(rel, be)}  ${name} destructured from a client`);
  }

  // Relation filters onto ServiceAccount, in every call's where tree.
  for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const args = call.getArguments()[0];
    if (!args || !Node.isObjectLiteralExpression(args)) continue;
    const whereProp = propOf(args, "where");
    const where = whereProp && Node.isPropertyAssignment(whereProp) ? whereProp.getInitializer() : undefined;
    const { found, problems } = relationFilters(where, rel);
    sites += found;
    violations.push(...problems);
  }

  const literals = [
    ...sf.getDescendantsOfKind(SyntaxKind.StringLiteral),
    ...sf.getDescendantsOfKind(SyntaxKind.NoSubstitutionTemplateLiteral),
    ...sf.getDescendantsOfKind(SyntaxKind.TemplateExpression),
  ].filter((n) => !Node.isImportDeclaration(n.getParent()) && !Node.isExportDeclaration(n.getParent()));
  for (const lit of literals) {
    const table = namesTable(lit);
    if (table) violations.push(`${lineOf(rel, lit)}  raw SQL over ${table} (use lockServiceAccount or a Prisma call on a helper predicate)`);
  }
  siteCounts[target] += sites;
}

const sites = Object.values(siteCounts).reduce((a, b) => a + b, 0);
console.log(`check-sa-scope-where: ROOT=${ROOT} files=${scanned} sites=${sites} relations=${[...RELATIONS.keys()].sort().join(",")}`);
for (const t of TARGETS) console.log(`  ${t}: ${siteCounts[t]} site(s) (expected ${EXPECTED[t]})`);
let failed = false;
if (violations.length > 0) {
  console.error(`\nFAIL: service-account predicates must come from ${HELPER_MODULE_PATH}:\n${violations.map((v) => `  ${v}`).join("\n")}`);
  failed = true;
}
const mismatched = TARGETS.filter((t) => siteCounts[t] !== EXPECTED[t]);
if (mismatched.length > 0) {
  for (const t of mismatched) {
    const way = siteCounts[t] < EXPECTED[t] ? "fewer" : "more";
    console.error(`\nFAIL: ${t}: found ${siteCounts[t]} site(s), ${way} than the pinned ${EXPECTED[t]}: review the sites that appeared or disappeared, then update EXPECTED.`);
  }
  failed = true;
}
if (failed) process.exit(1);
console.log("check-sa-scope-where: OK");
