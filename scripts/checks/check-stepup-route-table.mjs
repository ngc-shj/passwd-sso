#!/usr/bin/env node
/**
 * CI guard: the step-up route tables in docs/security/step-up-reauth-routes.md
 * ("Tenant routes (gated)" and "Team routes (gated)") must match the route
 * handlers, METHOD BY METHOD.
 *
 * Why: check-permanent-delete-stepup.sh is satisfied by any
 * `requireRecentCurrentAuthMethod(` anywhere in a route file, so a multi-method
 * route that gates one method and leaves another bare passes it. This check
 * resolves each exported method (`export const POST = withRequestLog(handlePOST)`
 * or `export async function POST`) to its handler and asks the handler itself.
 *
 * Three counts (`--count gaps|contradictions|unlisted` prints just the number):
 *   gaps            a gated-table route x method whose handler does not call
 *                   requireRecentCurrentAuthMethod (or whose route file, method
 *                   export or handler cannot be found — fail closed)
 *   contradictions  a gated-table route that is ALSO a Deferred-table route
 *                   (same method) or an exempt route (stepup-delete-exempt.txt,
 *                   any method), or is on the ungated list
 *   unlisted        a mutating method (POST/PUT/PATCH/DELETE) under
 *                   src/app/api/tenant/** or src/app/api/teams/** that is in no
 *                   gated table, no Deferred table, no exempt file and not in
 *                   stepup-ungated-routes.txt (each entry carries a reason)
 *
 * Deferred-table, exempt and ungated routes are never counted as gaps: only
 * rows of the two gated tables are checked for a call. Entries naming a route
 * or method that no longer exists are reported as stale.
 *
 * The call is looked for in the handler body and in same-file functions it
 * calls (transitively); a call in a comment does not count (AST).
 *
 * Without --count: prints findings, exits 1 when any exist. With --count it
 * prints the number only and exits 0.
 *
 * Env overrides (self-test): STEPUP_TABLE_ROOT.
 */
import { SyntaxKind } from "ts-morph";
import { existsSync, readFileSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createAstProject, walkSourceFiles } from "./lib/ast-project.mjs";
import { parseReasonedAllowlist } from "./lib/reasoned-allowlist.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = process.env.STEPUP_TABLE_ROOT || join(__dirname, "..", "..");
const DOC_PATH = join(REPO_ROOT, "docs/security/step-up-reauth-routes.md");
const EXEMPT_PATH = join(REPO_ROOT, "scripts/checks/stepup-delete-exempt.txt");
const UNGATED_PATH = join(REPO_ROOT, "scripts/checks/stepup-ungated-routes.txt");
const API_DIR = join(REPO_ROOT, "src/app/api");
const SCAN_ROOTS = ["tenant", "teams"];
const MUTATING = ["POST", "PUT", "PATCH", "DELETE"];
const STEPUP_FN = "requireRecentCurrentAuthMethod";

/** Rows of the markdown table under the `## <heading>` line: [{ route, methods }]. */
function parseTable(markdown, headingPrefix, { allowEmpty = false } = {}) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## ${headingPrefix}`));
  if (start === -1) throw new Error(`doc has no "## ${headingPrefix}" section`);
  const rows = [];
  for (let i = start + 1; i < lines.length && !lines[i].startsWith("## "); i++) {
    const m = lines[i].match(/^\|\s*`(\/api\/[^`]+)`\s*\|\s*([^|]+?)\s*\|/);
    if (!m) continue;
    // The method cell may carry prose after the verbs ("DELETE" only when ...),
    // so take the leading verb list only.
    const methods = m[2].match(/^[A-Z]+(?:\s*,\s*[A-Z]+)*/)?.[0].split(/\s*,\s*/) ?? [];
    rows.push({ route: m[1], methods });
  }
  if (rows.length === 0 && !allowEmpty) throw new Error(`"## ${headingPrefix}" has no route rows`);
  return rows;
}

function routeOfFile(absPath) {
  const rel = relative(REPO_ROOT, absPath).split(sep).join("/");
  return "/" + rel.replace(/^src\/app\//, "").replace(/\/route\.tsx?$/, "");
}

function exemptRoutes(path) {
  if (!existsSync(path)) return new Set();
  const { entries, errors } = parseReasonedAllowlist(readFileSync(path, "utf8"));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return new Set([...entries.keys()].map((p) => "/" + p.replace(/^src\/app\//, "").replace(/\/route\.tsx?$/, "")));
}

/** `METHOD /api/route` keys of the ungated list. */
function ungatedKeys(path) {
  if (!existsSync(path)) return new Set();
  const { entries, errors } = parseReasonedAllowlist(readFileSync(path, "utf8"));
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return new Set(entries.keys());
}

/** Function-like nodes declared at file top level, by name. */
function localFunctions(sf) {
  const fns = new Map();
  for (const f of sf.getFunctions()) if (f.getName()) fns.set(f.getName(), f);
  for (const v of sf.getVariableDeclarations()) {
    const init = v.getInitializer();
    if (init && [SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(init.getKind())) {
      fns.set(v.getName(), init);
    }
  }
  return fns;
}

const FUNCTION_KINDS = [SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression];

/**
 * Names called from `node`. A function declared by name inside `node` counts
 * only when something calls it; anonymous callbacks are walked in place.
 */
function calledNames(node) {
  const names = new Set();
  const nested = new Map();
  const walk = (n) => {
    if (n.getKind() === SyntaxKind.FunctionDeclaration && n.getName()) {
      nested.set(n.getName(), n);
      return;
    }
    if (n.getKind() === SyntaxKind.VariableDeclaration) {
      const init = n.getInitializer();
      if (init && FUNCTION_KINDS.includes(init.getKind())) {
        nested.set(n.getName(), init);
        return;
      }
    }
    if (n.getKind() === SyntaxKind.CallExpression) {
      const callee = n.getExpression();
      if (callee.getKind() === SyntaxKind.Identifier) names.add(callee.getText());
    }
    n.forEachChild(walk);
  };
  node.forEachChild(walk);
  const followed = new Set();
  const queue = [...names];
  while (queue.length > 0) {
    const name = queue.pop();
    const fn = nested.get(name);
    if (!fn || followed.has(name)) continue;
    followed.add(name);
    for (const inner of calledNames(fn)) {
      if (!names.has(inner)) {
        names.add(inner);
        queue.push(inner);
      }
    }
  }
  return names;
}

/** True when `fn` (or a same-file function it calls) calls the step-up helper. */
function callsStepUp(fn, fns, seen = new Set()) {
  const names = calledNames(fn);
  if (names.has(STEPUP_FN)) return true;
  for (const name of names) {
    const callee = fns.get(name);
    if (callee && !seen.has(name)) {
      seen.add(name);
      if (callsStepUp(callee, fns, seen)) return true;
    }
  }
  return false;
}

/**
 * Exported HTTP methods of a route file: Map<METHOD, { handlers: node[] } >.
 * A method whose handler cannot be resolved maps to an empty handler list.
 */
function exportedMethods(sf, fns) {
  const out = new Map();
  for (const f of sf.getFunctions()) {
    if (f.isExported() && f.getName()) out.set(f.getName(), [f]);
  }
  for (const stmt of sf.getVariableStatements()) {
    if (!stmt.isExported()) continue;
    for (const v of stmt.getDeclarations()) {
      const init = v.getInitializer();
      if (!init) continue;
      if ([SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(init.getKind())) {
        out.set(v.getName(), [init]);
        continue;
      }
      // withRequestLog(handleX): every identifier or inline function argument.
      const handlers = [];
      for (const call of init.getKind() === SyntaxKind.CallExpression ? [init] : []) {
        for (const arg of call.getArguments()) {
          if (arg.getKind() === SyntaxKind.Identifier && fns.has(arg.getText())) {
            handlers.push(fns.get(arg.getText()));
          } else if ([SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(arg.getKind())) {
            handlers.push(arg);
          }
        }
      }
      out.set(v.getName(), handlers);
    }
  }
  return out;
}

function collectRouteMethods() {
  const project = createAstProject();
  const routes = new Map(); // route -> Map<METHOD, boolean callsStepUp | null (unresolved)>
  const files = SCAN_ROOTS.flatMap((d) => walkSourceFiles(join(API_DIR, d)));
  // Gated tables also name routes outside tenant/teams (/api/directory-sync).
  files.push(...walkSourceFiles(join(API_DIR, "directory-sync")));
  for (const file of files) {
    if (!/[\\/]route\.tsx?$/.test(file)) continue;
    const sf = project.createSourceFile(file, readFileSync(file, "utf8"), { overwrite: true });
    const fns = localFunctions(sf);
    const methods = new Map();
    for (const [method, handlers] of exportedMethods(sf, fns)) {
      if (!["GET", "HEAD", "OPTIONS", ...MUTATING].includes(method)) continue;
      methods.set(method, handlers.length === 0 ? null : handlers.every((h) => callsStepUp(h, fns)));
    }
    routes.set(routeOfFile(file), methods);
  }
  return routes;
}

function analyse() {
  const doc = readFileSync(DOC_PATH, "utf8");
  const gated = [
    ...parseTable(doc, "Tenant routes (gated)"),
    ...parseTable(doc, "Team routes (gated)"),
  ];
  // Class-7 rows under tenant/teams count as listed; the rest of that table is
  // outside the scanned trees.
  const classSeven = parseTable(doc, "Vault-data permanent-delete routes (gated");
  const deferred = parseTable(doc, "Deferred", { allowEmpty: true });
  const exempt = exemptRoutes(EXEMPT_PATH);
  const ungated = ungatedKeys(UNGATED_PATH);
  const routes = collectRouteMethods();

  const gapList = [];
  const contradictionRoutes = new Map(); // one entry per route, however many methods clash
  const unlistedList = [];
  const staleList = [];

  const gatedKeys = new Set();
  for (const { route, methods } of gated) {
    const file = routes.get(route);
    for (const method of methods) {
      gatedKeys.add(`${method} ${route}`);
      const clash =
        deferred.some((d) => d.route === route && d.methods.includes(method)) ? "Deferred table"
        : exempt.has(route) ? "stepup-delete-exempt.txt"
        : ungated.has(`${method} ${route}`) ? "stepup-ungated-routes.txt"
        : null;
      if (clash) {
        // A contradiction, not a gap: the route is declared exempt, so its
        // handler is not required to call the helper.
        contradictionRoutes.set(route, `${route} (gated and in ${clash})`);
        continue;
      }
      const state = file?.get(method);
      if (state !== true) {
        const why = !file ? "no route file" : state === undefined ? "method not exported" : state === null ? "handler not resolved" : "no step-up call";
        gapList.push(`${method} ${route} (${why})`);
      }
    }
  }

  for (const { route, methods } of classSeven) for (const m of methods) gatedKeys.add(`${m} ${route}`);
  const deferredKeys = new Set(deferred.flatMap((d) => d.methods.map((m) => `${m} ${d.route}`)));
  for (const [route, methods] of routes) {
    if (!SCAN_ROOTS.some((d) => route === `/api/${d}` || route.startsWith(`/api/${d}/`))) continue;
    for (const method of methods.keys()) {
      if (!MUTATING.includes(method)) continue;
      const key = `${method} ${route}`;
      if (!gatedKeys.has(key) && !deferredKeys.has(key) && !exempt.has(route) && !ungated.has(key)) {
        unlistedList.push(key);
      }
    }
  }

  const known = (key) => {
    const [method, route] = key.split(" ");
    return routes.get(route)?.has(method) ?? false;
  };
  for (const key of [...deferredKeys, ...ungated]) {
    if (!known(key)) staleList.push(`${key} (no such route method)`);
  }
  for (const route of exempt) {
    const dir = join(API_DIR, route.replace(/^\/api\//, ""));
    if (!routes.has(route) && !existsSync(join(dir, "route.ts")) && !existsSync(join(dir, "route.tsx"))) {
      staleList.push(`${route} (exempt, no such route)`);
    }
  }
  return { gaps: gapList, contradictions: [...contradictionRoutes.values()], unlisted: unlistedList, stale: staleList };
}

const result = analyse();
const countIdx = process.argv.indexOf("--count");
if (countIdx !== -1) {
  const which = process.argv[countIdx + 1];
  if (!["gaps", "contradictions", "unlisted"].includes(which)) {
    console.error("usage: check-stepup-route-table.mjs [--count gaps|contradictions|unlisted]");
    process.exit(2);
  }
  console.log(String(result[which].length));
  process.exit(0);
}

let failed = false;
for (const [kind, label] of [
  ["gaps", "GATED_ROUTE_WITHOUT_STEPUP"],
  ["contradictions", "GATED_AND_EXEMPT"],
  ["unlisted", "MUTATION_NOT_IN_ANY_TABLE"],
  ["stale", "STALE_ENTRY"],
]) {
  for (const item of result[kind]) {
    failed = true;
    console.error(`${label}: ${item}`);
  }
}
if (failed) {
  console.error(
    "check-stepup-route-table: fix the handler, or the table in docs/security/step-up-reauth-routes.md," +
      " or add a reasoned entry to scripts/checks/stepup-ungated-routes.txt",
  );
  process.exit(1);
}
console.log("check-stepup-route-table: OK");
