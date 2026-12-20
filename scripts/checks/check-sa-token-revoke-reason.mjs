#!/usr/bin/env node
/**
 * CI guard: every service-account-token write that revokes (its data sets
 * `revokedAt`) also names `revokedReason`
 * (docs/archive/review/team-admin-service-accounts-plan.md C4).
 *
 * A BEFORE UPDATE trigger (migration 20261220000000) fills `MANUAL` when a
 * revocation names no reason. It fills rather than refuses because old pods
 * keep revoking without a reason during the rollout window; this gate keeps
 * the fill for old pods only, so no current writer's revocation is recorded
 * as a manual one.
 *
 * ─── Member set, derived ───
 *
 * Every call `<receiver>.serviceAccountToken.<method>(…)` whose method writes
 * (update, updateMany, updateManyAndReturn, upsert), and every nested write
 * reached through a relation field whose type is ServiceAccountToken — the
 * relation names are read from prisma/schema.prisma, not listed here. It does
 * not anchor on the revokers the plan names.
 *
 * A site passes when its argument is an object literal, and each payload arm
 * (`data`; an upsert's `update` and `create`) is an object literal with no
 * spread whose `revokedAt`, when present and not the literal `null`, has a
 * `revokedReason` beside it. Refused as undecidable: arguments or a payload
 * built in a variable or a call, a spread in a payload, a delegate reached
 * through an alias, destructuring or element access, and any raw
 * `UPDATE service_account_tokens … SET revoked_at` (or one the SQL scanner
 * cannot place beside that table) in a string or template literal.
 *
 * NOT seen: the C9 triggers, which are SQL in a migration (their reasons are
 * pinned by integration cells), and `*Unsafe` raw calls built from a variable.
 *
 * Scanned: src/ (.ts/.tsx; tests excluded by the walker). The site count per
 * target is pinned in EXPECTED, exactly: a scan that matched less than the
 * tree holds, or a new writer nobody reviewed, both fail.
 *
 * Exit 0 = OK. Exit 1 = a violation, or a site count that differs from EXPECTED.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Node, SyntaxKind } from "ts-morph";
import { createAstProject, sourceFilesFrom } from "./lib/ast-project.mjs";
import { TOKEN, analyzeSql, nameOf, sqlInputFromNode } from "./lib/sql-scan.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.SA_TOKEN_REVOKE_REASON_ROOT ?? join(__dirname, "..", "..");
const TARGETS = ["src"];
/**
 * Write sites per scan target in the real tree, pinned exactly. A count that
 * moves in either direction fails: fewer means the scan stopped matching a
 * writer, more means a new writer to review. Update after reviewing the listed
 * sites. The env override (a JSON object of the same shape) is for the
 * self-test fixtures.
 */
const EXPECTED = JSON.parse(process.env.SA_TOKEN_REVOKE_REASON_EXPECTED ?? "null") ?? { src: 6 };

const MODEL = "ServiceAccountToken";
const DELEGATE = "serviceAccountToken";
const TABLE = "service_account_tokens";
const WRITE_METHODS = new Set(["update", "updateMany", "updateManyAndReturn", "upsert"]);
const DELEGATE_METHODS = new Set([...WRITE_METHODS, "create", "createMany", "createManyAndReturn", "findFirst",
  "findFirstOrThrow", "findMany", "findUnique", "findUniqueOrThrow", "delete", "deleteMany", "count", "aggregate", "groupBy"]);
const NESTED_WRITE_KEYS = new Set(["update", "updateMany", "upsert"]);
const SET_LIST_ENDS = new Set(["FROM", "WHERE", "RETURNING"]);

/** Relation fields of any model whose type is ServiceAccountToken (list or not). */
function relationFieldsToModel(schemaText) {
  const fields = new Set();
  for (const block of schemaText.matchAll(/^model\s+\w+\s*\{([\s\S]*?)^\}/gm)) {
    for (const line of block[1].split("\n")) {
      const m = line.trim().match(/^(\w+)\s+(\w+)(\[\])?\??(\s|$)/);
      if (m && m[2] === MODEL) fields.add(m[1]);
    }
  }
  return fields;
}

const RELATIONS = relationFieldsToModel(readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8"));
if (RELATIONS.size === 0) {
  console.error(`FAIL: check-sa-token-revoke-reason: no relation field of type ${MODEL} in prisma/schema.prisma (derivation broke)`);
  process.exit(1);
}

const lineOf = (rel, node) => `${rel}:${node.getStartLineNumber()}`;

/** Problems with one payload arm (`data`, `update`, `create`), or [] when it passes. */
function payloadProblems(arm, label) {
  if (arm === undefined) return [];
  if (!Node.isObjectLiteralExpression(arm)) return [`${label} is not an object literal`];
  if (arm.getProperties().some((p) => Node.isSpreadAssignment(p))) return [`${label} spreads a value`];
  const prop = (name) => arm.getProperties().find((p) =>
    (Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p)) && p.getName() === name);
  const revokedAt = prop("revokedAt");
  if (!revokedAt) return [];
  if (Node.isPropertyAssignment(revokedAt) && revokedAt.getInitializer()?.getKind() === SyntaxKind.NullKeyword) return [];
  if (arm.getProperties().some((p) => Node.isPropertyAssignment(p) && Node.isComputedPropertyName(p.getNameNode()))) {
    return [`${label} has a computed key`];
  }
  return prop("revokedReason") ? [] : [`${label} sets revokedAt without revokedReason`];
}

/**
 * The value of property `name` of an object literal, or undefined when absent.
 * A shorthand (`{ data }`) answers the shorthand node itself, which is no
 * object literal and so is refused.
 */
function initOf(obj, name) {
  const p = obj.getProperties().find((q) =>
    (Node.isPropertyAssignment(q) || Node.isShorthandPropertyAssignment(q)) && q.getName() === name);
  if (!p) return undefined;
  return Node.isPropertyAssignment(p) ? p.getInitializer() : p;
}

/** Problems with a write's argument object (direct or nested). */
function argProblems(args, method) {
  if (!args || !Node.isObjectLiteralExpression(args)) return ["arguments are not an object literal"];
  if (args.getProperties().some((p) => Node.isSpreadAssignment(p))) return ["arguments spread a value"];
  if (method === "upsert") {
    return [...payloadProblems(initOf(args, "update"), "update"), ...payloadProblems(initOf(args, "create"), "create")];
  }
  return payloadProblems(initOf(args, "data"), "data");
}

/** Problems with a nested write value under a relation key: `{ update: … | [ … ], updateMany: … }`. */
function nestedProblems(value) {
  if (!Node.isObjectLiteralExpression(value)) return ["nested write is not an object literal"];
  const out = [];
  for (const p of value.getProperties()) {
    if (Node.isSpreadAssignment(p)) {
      out.push("nested write spreads a value");
      continue;
    }
    if (!Node.isPropertyAssignment(p) || !NESTED_WRITE_KEYS.has(p.getName())) continue;
    const init = p.getInitializer();
    const items = init && Node.isArrayLiteralExpression(init) ? init.getElements() : [init];
    for (const item of items) out.push(...argProblems(item, p.getName()).map((m) => `nested ${p.getName()}: ${m}`));
  }
  return out;
}

/** Why a raw literal revokes service-account tokens unreadably, from sql-scan tokens. */
function rawProblems(lit) {
  const input = sqlInputFromNode(lit);
  if (input === null) return [];
  const { tokens, writes, unrecognisedWrites } = analyzeSql(input);
  const out = [];
  for (const w of writes) {
    if (w.target.name !== TABLE || w.kind !== "UPDATE") continue;
    const set = tokens.findIndex((t, k) => k > w.token && k < w.end && t.depth === w.depth && t.type === TOKEN.WORD && t.upper === "SET");
    if (set === -1) {
      out.push(`raw UPDATE ${TABLE} with no readable SET list`);
      continue;
    }
    for (let j = set + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.depth < w.depth || (t.depth === w.depth && (t.type === TOKEN.SEMI || (t.type === TOKEN.WORD && SET_LIST_ENDS.has(t.upper))))) break;
      if (t.depth === w.depth && (t.type === TOKEN.WORD || t.type === TOKEN.QIDENT) && nameOf(t) === "revoked_at"
        && tokens[j + 1]?.type === TOKEN.OP && tokens[j + 1].text === "=") {
        out.push(`raw UPDATE ${TABLE} SET revoked_at (revoke through Prisma with revokedReason)`);
        break;
      }
    }
  }
  if (unrecognisedWrites.length > 0 && tokens.some((t) => (t.type === TOKEN.WORD || t.type === TOKEN.QIDENT) && nameOf(t) === TABLE)) {
    out.push(`${unrecognisedWrites.map((u) => u.word).join("/")} the scanner cannot place, beside ${TABLE}`);
  }
  return out;
}

const project = createAstProject();
const violations = [];
const siteCounts = Object.fromEntries(TARGETS.map((t) => [t, 0]));
let scanned = 0;

for (const { rel, sf } of sourceFilesFrom(project, TARGETS, ROOT)) {
  scanned++;
  const target = TARGETS.find((t) => rel === t || rel.startsWith(`${t}/`));
  let sites = 0;
  for (const access of sf.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)) {
    if (access.getName() !== DELEGATE) continue;
    const parent = access.getParent();
    const method = Node.isPropertyAccessExpression(parent) && parent.getExpression() === access ? parent.getName() : null;
    if (method === "fields") continue;
    if (method === null || !DELEGATE_METHODS.has(method)) {
      violations.push(`${lineOf(rel, access)}  ${DELEGATE} reached through an alias (a write through it cannot be read)`);
      continue;
    }
    if (!WRITE_METHODS.has(method)) continue;
    const call = parent.getParent();
    if (!Node.isCallExpression(call) || call.getExpression() !== parent) {
      violations.push(`${lineOf(rel, access)}  ${DELEGATE}.${method} not called directly`);
      continue;
    }
    sites++;
    for (const p of argProblems(call.getArguments()[0], method)) violations.push(`${lineOf(rel, call)}  ${DELEGATE}.${method}: ${p}`);
  }

  for (const el of sf.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)) {
    const arg = el.getArgumentExpression();
    const literal = arg && (Node.isStringLiteral(arg) || Node.isNoSubstitutionTemplateLiteral(arg)) ? arg.getLiteralText() : null;
    if (literal === DELEGATE) violations.push(`${lineOf(rel, el)}  ${DELEGATE} reached by element access`);
  }
  for (const be of sf.getDescendantsOfKind(SyntaxKind.BindingElement)) {
    if ((be.getPropertyNameNode() ?? be.getNameNode()).getText() === DELEGATE) {
      violations.push(`${lineOf(rel, be)}  ${DELEGATE} destructured`);
    }
  }

  // Nested writes: a relation key of type ServiceAccountToken inside a write's
  // payload, holding update / updateMany / upsert.
  for (const prop of sf.getDescendantsOfKind(SyntaxKind.PropertyAssignment)) {
    if (!RELATIONS.has(prop.getName())) continue;
    const value = prop.getInitializer();
    if (!value || !Node.isObjectLiteralExpression(value)) continue;
    const writes = value.getProperties().some((p) => Node.isPropertyAssignment(p) && NESTED_WRITE_KEYS.has(p.getName()));
    if (!writes) continue;
    sites++;
    for (const p of nestedProblems(value)) violations.push(`${lineOf(rel, prop)}  ${prop.getName()}: ${p}`);
  }

  const literals = [
    ...sf.getDescendantsOfKind(SyntaxKind.StringLiteral),
    ...sf.getDescendantsOfKind(SyntaxKind.NoSubstitutionTemplateLiteral),
    ...sf.getDescendantsOfKind(SyntaxKind.TemplateExpression),
  ].filter((n) => !Node.isImportDeclaration(n.getParent()) && !Node.isExportDeclaration(n.getParent()));
  for (const lit of literals) {
    for (const p of rawProblems(lit)) violations.push(`${lineOf(rel, lit)}  ${p}`);
  }
  siteCounts[target] += sites;
}

const sites = Object.values(siteCounts).reduce((a, b) => a + b, 0);
console.log(`check-sa-token-revoke-reason: ROOT=${ROOT} files=${scanned} sites=${sites} relations=${[...RELATIONS].sort().join(",")}`);
for (const t of TARGETS) console.log(`  ${t}: ${siteCounts[t]} ${DELEGATE} write site(s) (expected ${EXPECTED[t]})`);
let failed = false;
if (violations.length > 0) {
  console.error(`\nFAIL: service-account-token writes that revoke must name revokedReason:\n${violations.map((v) => `  ${v}`).join("\n")}`);
  failed = true;
}
const mismatched = TARGETS.filter((t) => siteCounts[t] !== EXPECTED[t]);
if (mismatched.length > 0) {
  for (const t of mismatched) {
    const way = siteCounts[t] < EXPECTED[t] ? "fewer" : "more";
    console.error(`\nFAIL: ${t}: found ${siteCounts[t]} ${DELEGATE} write site(s), ${way} than the pinned ${EXPECTED[t]}: review the sites that appeared or disappeared, then update EXPECTED.`);
  }
  failed = true;
}
if (failed) process.exit(1);
console.log("check-sa-token-revoke-reason: OK");
