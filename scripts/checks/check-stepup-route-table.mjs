#!/usr/bin/env node
/**
 * CI gate: docs/security/step-up-reauth-routes.md and the route handlers must
 * agree on step-up METHOD BY METHOD, and every mutation must be classified.
 *
 * check-permanent-delete-stepup.sh accepts a file when any method in it calls
 * `requireRecentCurrentAuthMethod`, and reads only the vault-delete class. This
 * gate reads every table of the doc and every route file under src/app/api:
 *
 *   GATED_WITHOUT_STEPUP   a gated row whose handler does not enforce step-up
 *   STEPUP_NOT_IN_TABLE    a handler that enforces step-up and has no gated row
 *   UNCLASSIFIED_MUTATION  a POST/PUT/PATCH/DELETE with no step-up that is in
 *                          no Deferred row, stepup-delete-exempt.txt or
 *                          stepup-ungated-routes.txt
 *   CONTRADICTION          a method in a gated table and a not-gated list, or
 *                          in two not-gated lists
 *   STALE_ENTRY            a listed route or method that does not exist
 *   STEPUP_NOT_ENFORCED    the helper is named outside the shape below
 *   ROUTE_UNREADABLE       a route file whose methods cannot be determined
 *   DOC_FORMAT             a table this gate cannot read
 *   LIST_FORMAT            a malformed, reasonless or repeated list entry
 *   INPUT_MISSING          the doc or a list file does not exist
 *   NO_ROUTES              no route file was found
 *
 * "Enforces step-up" is one shape, the one every route uses, written in the
 * exported handler itself:
 *
 *   const stepUpError = await requireRecentCurrentAuthMethod(req, ...);
 *   if (stepUpError) return stepUpError;   // or `stepUpError && ...`; the body
 *                                          // may do more before it returns
 *
 * A call through a helper, a dropped result or an alias is reported rather
 * than followed: no route needs one, and following calls is what lets a guard
 * accept a call that never runs.
 *
 * NOT checked — left to route tests and review:
 *   - that the call precedes the mutation, and that a conditional gate
 *     (`?permanent=true`) sits in the right branch;
 *   - that the `if` returns on every path, and that `stepUpError && ...` still
 *     refuses a stale session (mcp/authorize/consent lets the 403 through that
 *     `if` and refuses it further down);
 *   - that the second argument is the actor;
 *   - a GET that changes state, unless it is listed or enforces step-up.
 *
 * check-step-up-client-coverage.sh is the neighbour: it ties each step-up call
 * to a client that recovers from the 403, and does not read the doc.
 *
 * Usage: check-stepup-route-table.mjs [root]   (root: self-test fixtures)
 */
import { Node, SyntaxKind } from "ts-morph";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAstProject, walkSourceFiles } from "./lib/ast-project.mjs";
import { parseReasonedAllowlist } from "./lib/reasoned-allowlist.mjs";

const DOC = "docs/security/step-up-reauth-routes.md";
const EXEMPT = "scripts/checks/stepup-delete-exempt.txt";
const UNGATED = "scripts/checks/stepup-ungated-routes.txt";
const API_DIR = "src/app/api";

const STEPUP_FN = "requireRecentCurrentAuthMethod";
const STEPUP_MODULE = "@/lib/auth/session/recent-current-auth-method";
const MUTATING = ["POST", "PUT", "PATCH", "DELETE"];
const METHODS = ["GET", "HEAD", "OPTIONS", ...MUTATING];

const apiPathOf = (rel) => `/${rel.replace(/^src\/app\//, "").replace(/\/route\.tsx?$/, "")}`;

// ─── The doc ──────────────────────────────────────────────────

/**
 * Every route row of the doc, by section kind. A row the gate cannot place is a
 * DOC_FORMAT finding: skipped quietly, it would read as "not listed".
 */
function parseRouteTables(markdown) {
  const gated = new Set();
  const deferred = new Set();
  const findings = [];
  const bad = (line, why) => findings.push(`DOC_FORMAT: ${DOC}:${line} ${why}`);
  let heading = "";
  let target = null;
  let sawDeferred = false;
  markdown.split("\n").forEach((text, index) => {
    const line = index + 1;
    if (text.startsWith("## ")) {
      heading = text.slice(3).trim();
      target = null;
      if (heading.startsWith("Deferred")) {
        target = deferred;
        sawDeferred = true;
      } else if (heading.includes("routes (gated")) {
        target = gated;
      }
      return;
    }
    if (!/^\s*\|.*\/api\//.test(text)) return;
    const row = text.match(/^\| `(\/api\/[^`\s]+)` \| ([^|]+) \|/);
    if (!row) return bad(line, "is a table row naming an API route but not \"| `/api/...` | METHOD, METHOD | ... |\"");
    if (!target) return bad(line, `lists a route under "${heading}", which is neither a "... routes (gated)" nor the "Deferred" section`);
    const methods = row[2].trim().split(", ");
    const unknown = methods.filter((m) => !METHODS.includes(m));
    if (unknown.length > 0) return bad(line, `has a method cell that is not a list of HTTP methods: "${row[2].trim()}"`);
    for (const method of methods) target.add(`${method} ${row[1]}`);
  });
  if (gated.size === 0) bad(1, "has no gated route rows");
  if (!sawDeferred) bad(1, 'has no "## Deferred" section');
  return { gated, deferred, findings };
}

// ─── The lists ────────────────────────────────────────────────

/** Entries of a `<entry>  # reason` list, with every malformed line reported. */
function readList(text, path, isEntry, shape) {
  const { entries, errors } = parseReasonedAllowlist(text);
  const findings = errors.map((e) => `LIST_FORMAT: ${path}: ${e}`);
  const valid = [];
  for (const entry of entries.keys()) {
    if (isEntry(entry)) valid.push(entry);
    else findings.push(`LIST_FORMAT: ${path}: "${entry}" is not ${shape}`);
  }
  // The shared parser keeps the last of two equal names.
  const seen = new Set();
  for (const raw of text.split("\n")) {
    const name = raw.split("#")[0].trim();
    if (name === "") continue;
    if (seen.has(name)) findings.push(`LIST_FORMAT: ${path}: "${name}" is listed twice`);
    seen.add(name);
  }
  return { entries: valid, findings };
}

const isUngatedEntry = (e) => {
  const [method, path, ...rest] = e.split(" ");
  return rest.length === 0 && MUTATING.includes(method) && /^\/api\/\S+$/.test(path ?? "");
};
const isRouteFileEntry = (e) => /^src\/app\/api\/\S+\/route\.tsx?$/.test(e);

// ─── The handlers ─────────────────────────────────────────────

const isFunctionValue = (n) => Node.isArrowFunction(n) || Node.isFunctionExpression(n);

/** The function an exported method runs, or null when it is not one of the forms routes use. */
function resolveHandler(node, sf) {
  if (!node) return null;
  if (Node.isFunctionDeclaration(node) || isFunctionValue(node)) return node;
  if (Node.isIdentifier(node)) {
    const name = node.getText();
    const init = sf.getVariableDeclaration(name)?.getInitializer();
    return sf.getFunction(name) ?? (init && isFunctionValue(init) ? init : null);
  }
  if (Node.isCallExpression(node) && node.getExpression().getText() === "withRequestLog") {
    return resolveHandler(node.getArguments()[0], sf);
  }
  return null;
}

/** Exported HTTP methods of a route file: Map<method, handler | null>. */
function exportedMethods(sf, problem) {
  const methods = new Map();
  for (const fn of sf.getFunctions()) {
    if (fn.hasExportKeyword() && METHODS.includes(fn.getName())) methods.set(fn.getName(), fn);
  }
  for (const statement of sf.getVariableStatements()) {
    if (!statement.hasExportKeyword()) continue;
    for (const decl of statement.getDeclarations()) {
      if (!Node.isIdentifier(decl.getNameNode())) {
        problem(decl, "exports a destructured value, so its methods cannot be read");
      } else if (METHODS.includes(decl.getName())) {
        methods.set(decl.getName(), resolveHandler(decl.getInitializer(), sf));
      }
    }
  }
  for (const decl of sf.getExportDeclarations()) {
    const named = decl.getNamedExports().map((s) => s.getAliasNode()?.getText() ?? s.getName());
    if (decl.isNamespaceExport() || named.some((n) => METHODS.includes(n))) {
      problem(decl, "re-exports its methods; declare them in the file");
    }
  }
  return methods;
}

/** The function `call` is an enforced step-up of, or null when it is any other use. */
function enforcedIn(call) {
  const awaited = call.getParent();
  const decl = awaited?.getParent();
  if (!Node.isAwaitExpression(awaited) || !Node.isVariableDeclaration(decl)) return null;
  const statement = decl.getVariableStatement();
  const next = statement?.getNextSibling();
  if (!Node.isIfStatement(next)) return null;
  let condition = next.getExpression();
  while (Node.isBinaryExpression(condition) && condition.getOperatorToken().getKind() === SyntaxKind.AmpersandAmpersandToken) {
    condition = condition.getLeft();
  }
  if (!Node.isIdentifier(condition) || condition.getText() !== decl.getName()) return null;
  const then = next.getThenStatement();
  if (!Node.isReturnStatement(then) && then.getDescendantsOfKind(SyntaxKind.ReturnStatement).length === 0) return null;
  return call.getFirstAncestor((n) => Node.isFunctionLikeDeclaration(n) || isFunctionValue(n)) ?? null;
}

/**
 * Methods of one route file as [{ method, stepUp }], plus findings about the
 * file. `stepUp` is null when the file has a finding: its state is unknown, and
 * reporting a second finding derived from it would only repeat the first.
 */
function readRoute(sf, rel) {
  const findings = [];
  const at = (node) => `${rel}:${node.getStartLineNumber()}`;
  // ts-morph recovers from syntax errors, so a broken file still yields a tree.
  const diagnostics = sf.compilerNode.parseDiagnostics;
  if (!Array.isArray(diagnostics) || diagnostics.length > 0) {
    return { methods: [], unreadable: true, findings: [`ROUTE_UNREADABLE: ${rel} does not parse`] };
  }
  const methods = exportedMethods(sf, (node, why) => findings.push(`ROUTE_UNREADABLE: ${at(node)} ${why}`));
  if (methods.size === 0 && findings.length === 0) {
    findings.push(`ROUTE_UNREADABLE: ${rel} exports no HTTP method`);
  }
  const unreadable = findings.length > 0;

  const enforcing = new Set();
  const handlers = new Set([...methods.values()].filter(Boolean));
  // Most files never name the helper; skipping their identifier walk keeps the gate fast.
  const identifiers = sf.getFullText().includes(STEPUP_FN) ? sf.getDescendantsOfKind(SyntaxKind.Identifier) : [];
  for (const id of identifiers) {
    if (id.getText() !== STEPUP_FN) continue;
    const parent = id.getParent();
    if (Node.isImportSpecifier(parent)) {
      const from = parent.getImportDeclaration().getModuleSpecifierValue();
      if (!parent.getAliasNode() && parent.getName() === STEPUP_FN && from === STEPUP_MODULE) continue;
      findings.push(`STEPUP_NOT_ENFORCED: ${at(id)} imports ${STEPUP_FN} under an alias or from another module`);
      continue;
    }
    const fn = Node.isCallExpression(parent) && parent.getExpression() === id ? enforcedIn(parent) : null;
    if (fn && handlers.has(fn)) enforcing.add(fn);
    else {
      findings.push(
        `STEPUP_NOT_ENFORCED: ${at(id)} is not "const e = await ${STEPUP_FN}(...); if (e) return e;" in the body of an exported method`,
      );
    }
  }
  return {
    methods: [...methods].map(([method, handler]) => ({
      method,
      stepUp: findings.length > 0 ? null : enforcing.has(handler),
    })),
    unreadable,
    findings,
  };
}

// ─── The gate ─────────────────────────────────────────────────

export function checkStepUpRouteTable(root) {
  const missing = [DOC, EXEMPT, UNGATED].filter((path) => !existsSync(join(root, path)));
  if (missing.length > 0) return { findings: missing.map((path) => `INPUT_MISSING: ${path} does not exist`) };
  const routeFiles = walkSourceFiles(join(root, API_DIR)).filter((f) => /^route\.tsx?$/.test(basename(f)));
  if (routeFiles.length === 0) return { findings: [`NO_ROUTES: no route file under ${API_DIR}`] };

  const read = (path) => readFileSync(join(root, path), "utf8");
  const doc = parseRouteTables(read(DOC));
  const exempt = readList(read(EXEMPT), EXEMPT, isRouteFileEntry, "a route file path");
  const ungated = readList(read(UNGATED), UNGATED, isUngatedEntry, '"METHOD /api/path" with a mutating method');
  // Every classification below reads these; with one malformed, the rest is noise.
  const inputFindings = [...doc.findings, ...exempt.findings, ...ungated.findings];
  if (inputFindings.length > 0) return { findings: inputFindings };
  const findings = [];

  const project = createAstProject();
  const stepUpOf = new Map();
  const unreadablePaths = new Set();
  for (const file of routeFiles) {
    const rel = relative(root, file).split("\\").join("/");
    const route = readRoute(project.createSourceFile(rel, readFileSync(file, "utf8")), rel);
    findings.push(...route.findings);
    if (route.unreadable) unreadablePaths.add(apiPathOf(rel));
    for (const { method, stepUp } of route.methods) stepUpOf.set(`${method} ${apiPathOf(rel)}`, stepUp);
  }

  const notGated = [
    { name: "the Deferred table", keys: doc.deferred },
    { name: UNGATED, keys: new Set(ungated.entries) },
    {
      name: EXEMPT,
      keys: new Set(exempt.entries.flatMap((f) => MUTATING.map((m) => `${m} ${apiPathOf(f)}`)).filter((k) => stepUpOf.has(k))),
    },
  ];

  for (const [key, stepUp] of stepUpOf) {
    const lists = notGated.filter((l) => l.keys.has(key)).map((l) => l.name);
    const isGated = doc.gated.has(key);
    if (isGated) lists.unshift("a gated table");
    if (lists.length > 1) findings.push(`CONTRADICTION: ${key} is in ${lists.join(" and ")}`);
    if (isGated && stepUp === false) findings.push(`GATED_WITHOUT_STEPUP: ${key} is in a gated table but its handler does not enforce step-up`);
    if (stepUp && !isGated) findings.push(`STEPUP_NOT_IN_TABLE: ${key} enforces step-up but is in no gated table`);
    if (stepUp === false && lists.length === 0 && MUTATING.includes(key.split(" ")[0])) {
      findings.push(`UNCLASSIFIED_MUTATION: ${key} has no step-up and is in no list`);
    }
  }
  const listed = [
    ...[...doc.gated].map((key) => [key, "a gated table"]),
    ...[...doc.deferred].map((key) => [key, "the Deferred table"]),
    ...ungated.entries.map((key) => [key, UNGATED]),
  ];
  for (const [key, where] of listed) {
    if (!stepUpOf.has(key) && !unreadablePaths.has(key.split(" ")[1])) findings.push(`STALE_ENTRY: ${key} is in ${where} but no route exports it`);
  }
  for (const file of exempt.entries) {
    if (!existsSync(join(root, file))) findings.push(`STALE_ENTRY: ${file} is in ${EXEMPT} but does not exist`);
  }

  return { findings: findings.sort(), routes: routeFiles.length, methods: stepUpOf.size, gated: doc.gated.size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), "../../.."));
  const { findings, routes, methods, gated } = checkStepUpRouteTable(root);
  if (findings.length > 0) {
    console.error(findings.join("\n"));
    console.error(
      `\n${findings.length} finding(s). A mutation in a gated class of ${DOC} needs step-up AND a row there;\n` +
        `one whose need is undecided, a row in its Deferred table; any other, a line with a reason in ${UNGATED}.`,
    );
    process.exit(1);
  }
  console.log(`check-stepup-route-table: OK (${routes} route files, ${methods} methods, ${gated} gated)`);
}
