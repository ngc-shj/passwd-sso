/**
 * Every dynamic API route exports its handlers through `withRequestLog`, which
 * answers 404 for a path param that is not a uuid (malformed-route-id-404 C4).
 *
 * The check lives in the wrapper (src/lib/http/with-request-log.ts), so a
 * dynamic route that skips the wrapper serves malformed ids to Prisma again.
 * This test walks every `route.ts` under src/app/api whose path has a `[`
 * segment and requires, per file:
 *   1. every export is classified: an HTTP-method binding must be
 *      `export const <M> = withRequestLog(...)`, the outermost callee being an
 *      identifier imported from `@/lib/http/with-request-log`; segment config
 *      is allowed; `_`-prefixed re-exports only in the `[...nextauth]` route;
 *      `export { x as GET }`, `export *`, `export default` and any other
 *      export fail;
 *   2. the only catch-all segment is `[...nextauth]` (the wrapper skips
 *      string[] / undefined params, which catch-alls produce);
 *   3. `nonUuidParams` appears only in the SCIM Users/Groups `[id]` routes,
 *      with the exact value `["id"]` on every export there;
 *   4. no handler repeats the wrapper's check on a route param (clause 5
 *      below, a best-effort tripwire).
 *
 * Clauses 1-3 are a fail-closed gate. The param-copy clause is a TRIPWIRE, not
 * a proof: it flags a call `<x>.safeParse(b)` / `<x>.parse(b)` / `<x>.test(b)`
 * whose argument `b` is an identifier whose same-file symbol is a binding
 * element (renamed or not) of a destructuring of `await params` /
 * `await ctx.params`, inside the handler function found behind the export.
 * Known misses: params reassigned through another variable or passed whole to a
 * helper, checks inside a helper function or another file, a handler it cannot
 * resolve (e.g. the nextauth chain), params destructured in the parameter list.
 * The cost of a miss is dead code, not a 500.
 *
 * Static limits: a wrapper call in a dead branch cannot occur (it is the
 * export initializer), but the wrapped handler is not inspected. Verified
 * without a Program: ts-morph resolves only same-file bindings here.
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import { readdirSync } from "node:fs";
import { Node, Project, SyntaxKind } from "ts-morph";
import type { SourceFile } from "ts-morph";

const REPO_ROOT = path.resolve(__dirname, "../..");
const API_DIR = path.join(REPO_ROOT, "src/app/api");
const API_MARKER = "src/app/api/";

const HTTP_METHODS: ReadonlySet<string> = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** Next.js route-segment config: not handlers, allowed beside them. */
const SEGMENT_CONFIG: ReadonlySet<string> = new Set([
  "runtime", "dynamic", "revalidate", "maxDuration", "fetchCache", "preferredRegion",
]);
const WRAPPER = "withRequestLog";
const WRAPPER_MODULE = "@/lib/http/with-request-log";
const NEXTAUTH_ROUTE = "auth/[...nextauth]/route.ts";
const PINNED_NON_UUID_ROUTES: ReadonlySet<string> = new Set([
  "scim/v2/Users/[id]/route.ts",
  "scim/v2/Groups/[id]/route.ts",
]);
const PARSE_METHODS: ReadonlySet<string> = new Set(["safeParse", "parse", "test"]);

/** Problem tags, one per clause, so the red proof can pin which clause reddens. */
const CLAUSE = {
  EXPORTS: "exports",
  CATCH_ALL: "catch-all",
  NON_UUID: "nonUuidParams",
  PARAM_COPY: "param-copy",
} as const;
type Clause = (typeof CLAUSE)[keyof typeof CLAUSE];

/** `route.ts` files under `dir`, by an fs walk (the `[id]` brackets break glob matching). */
function walkRouteFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walkRouteFiles(full));
    else if (entry.name === "route.ts") found.push(full);
  }
  return found.sort();
}

/** The path below src/app/api, with forward slashes. */
function apiRelativePath(filePath: string): string {
  const normalized = filePath.split(path.sep).join("/");
  const at = normalized.lastIndexOf(API_MARKER);
  return at < 0 ? normalized : normalized.slice(at + API_MARKER.length);
}

function unwrap(node: Node | undefined): Node | undefined {
  let current = node;
  while (
    current &&
    (Node.isParenthesizedExpression(current) ||
      Node.isAsExpression(current) ||
      Node.isSatisfiesExpression(current) ||
      Node.isNonNullExpression(current))
  ) {
    current = current.getExpression();
  }
  return current;
}

/** The function node behind a handler initializer, through wrappers like `withRequestLog(handleX)`; null when it cannot be found. */
function resolveFunction(node: Node | undefined, seen = new Set<Node>()): Node | null {
  if (!node || seen.has(node)) return null;
  seen.add(node);
  if (Node.isFunctionDeclaration(node) || Node.isArrowFunction(node) || Node.isFunctionExpression(node)) return node;
  if (Node.isVariableDeclaration(node)) return resolveFunction(node.getInitializer(), seen);
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isNonNullExpression(node) || Node.isSatisfiesExpression(node)) {
    return resolveFunction(node.getExpression(), seen);
  }
  if (Node.isIdentifier(node)) {
    for (const decl of node.getSymbol()?.getDeclarations() ?? []) {
      const resolved = resolveFunction(decl, seen);
      if (resolved) return resolved;
    }
    return null;
  }
  if (Node.isCallExpression(node)) {
    for (const arg of node.getArguments()) {
      const resolved = resolveFunction(arg, seen);
      if (resolved) return resolved;
    }
    return null;
  }
  return null;
}

/** Whether `callee` is an identifier bound by an import of withRequestLog from the wrapper module. */
function isWrapperCallee(callee: Node): boolean {
  if (!Node.isIdentifier(callee)) return false;
  return (callee.getSymbol()?.getDeclarations() ?? []).some(
    (decl) =>
      Node.isImportSpecifier(decl) &&
      decl.getName() === WRAPPER &&
      decl.getImportDeclaration().getModuleSpecifierValue() === WRAPPER_MODULE,
  );
}

type Handler = { name: string; initializer: Node | undefined };

/**
 * Clause 1: classify every export of `sf`. Collects the HTTP handlers that are
 * correctly wrapped into `handlers` and returns the problems.
 */
function classifyExports(sf: SourceFile, rel: string, handlers: Handler[]): string[] {
  const where = sf.getFilePath();
  const problems: string[] = [];
  const fail = (message: string) => problems.push(`${where}: [${CLAUSE.EXPORTS}] ${message}`);

  const classifyName = (name: string, initializer: Node | undefined) => {
    if (HTTP_METHODS.has(name)) {
      const init = unwrap(initializer);
      if (!init || !Node.isCallExpression(init) || !isWrapperCallee(init.getExpression())) {
        fail(`handler ${name} is not \`export const ${name} = withRequestLog(...)\` imported from ${WRAPPER_MODULE}`);
        return;
      }
      handlers.push({ name, initializer: init });
    } else if (!SEGMENT_CONFIG.has(name)) {
      fail(`unknown export "${name}"`);
    }
  };

  for (const statement of sf.getStatements()) {
    if (Node.isExportDeclaration(statement)) {
      const named = statement.getNamedExports();
      if (statement.isNamespaceExport() || (named.length === 0 && !statement.hasNamedExports())) {
        fail("`export *` is not allowed");
        continue;
      }
      for (const spec of named) {
        const exported = spec.getAliasNode()?.getText() ?? spec.getName();
        if (rel === NEXTAUTH_ROUTE && exported.startsWith("_")) continue;
        fail(`re-export "${exported}" (\`export { x as ${exported} }\` bypasses the wrapper check)`);
      }
    } else if (Node.isExportAssignment(statement)) {
      fail("default export is not allowed");
    } else if (Node.isVariableStatement(statement)) {
      if (!statement.hasExportKeyword()) continue;
      for (const decl of statement.getDeclarations()) {
        const nameNode = decl.getNameNode();
        if (!Node.isIdentifier(nameNode)) fail("destructured export is not allowed");
        else classifyName(nameNode.getText(), decl.getInitializer());
      }
    } else if (
      Node.isFunctionDeclaration(statement) ||
      Node.isClassDeclaration(statement) ||
      Node.isEnumDeclaration(statement) ||
      Node.isInterfaceDeclaration(statement) ||
      Node.isTypeAliasDeclaration(statement) ||
      Node.isModuleDeclaration(statement)
    ) {
      if (!statement.hasExportKeyword() && !statement.isDefaultExport()) continue;
      const name = statement.isDefaultExport() ? "default" : (statement.getName() ?? "(anonymous)");
      // A function declaration is never `withRequestLog(...)`: an HTTP name fails here.
      classifyName(name, undefined);
    }
  }
  if (handlers.length === 0 && problems.length === 0) fail("no HTTP-method handler");
  return problems;
}

/** Clause 2: the only catch-all segment is `[...nextauth]`. */
function catchAllProblems(sf: SourceFile, rel: string): string[] {
  return rel
    .split("/")
    .filter((segment) => /^\[\[?\.\.\./.test(segment) && segment !== "[...nextauth]")
    .map((segment) => `${sf.getFilePath()}: [${CLAUSE.CATCH_ALL}] catch-all segment ${segment}`);
}

/** Clause 3: `nonUuidParams` only in the pinned SCIM routes, exactly `["id"]` on every export there. */
function nonUuidParamsProblems(sf: SourceFile, rel: string, handlers: readonly Handler[]): string[] {
  const where = sf.getFilePath();
  const tag = `${where}: [${CLAUSE.NON_UUID}]`;
  if (!PINNED_NON_UUID_ROUTES.has(rel)) {
    return sf.getFullText().includes("nonUuidParams") ? [`${tag} nonUuidParams in a route that is not pinned`] : [];
  }
  const problems: string[] = [];
  for (const { name, initializer } of handlers) {
    const options = initializer && Node.isCallExpression(initializer) ? unwrap(initializer.getArguments()[1]) : undefined;
    const property = options && Node.isObjectLiteralExpression(options) ? options.getProperty("nonUuidParams") : undefined;
    const value = property && Node.isPropertyAssignment(property) ? unwrap(property.getInitializer()) : undefined;
    const elements = value && Node.isArrayLiteralExpression(value) ? value.getElements() : [];
    const exact = elements.length === 1 && Node.isStringLiteral(elements[0]) && elements[0].getLiteralValue() === "id";
    if (!exact) problems.push(`${tag} handler ${name} must pass { nonUuidParams: ["id"] }`);
  }
  return problems;
}

/** Whether `expression`'s last segment is `params` (`params`, `ctx.params`). */
function endsInParams(expression: Node): boolean {
  if (Node.isIdentifier(expression)) return expression.getText() === "params";
  return Node.isPropertyAccessExpression(expression) && expression.getName() === "params";
}

/** Whether `identifier` resolves, by symbol, to a binding element of `{ ... } = await <...>.params`. */
function isRouteParamBinding(identifier: Node): boolean {
  return (identifier.getSymbol()?.getDeclarations() ?? []).some((decl) => {
    if (!Node.isBindingElement(decl)) return false;
    const variable = decl.getParent()?.getParent();
    if (!variable || !Node.isVariableDeclaration(variable)) return false;
    const init = unwrap(variable.getInitializer());
    return !!init && Node.isAwaitExpression(init) && endsInParams(unwrap(init.getExpression()) ?? init);
  });
}

/** Clause 4 (tripwire): a handler that parses/tests a route param itself. */
function paramCopyProblems(sf: SourceFile, handlers: readonly Handler[]): string[] {
  const seen = new Set<Node>();
  const problems: string[] = [];
  for (const { name, initializer } of handlers) {
    const fn = resolveFunction(initializer);
    if (!fn || seen.has(fn)) continue;
    seen.add(fn);
    for (const call of fn.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || !PARSE_METHODS.has(callee.getName())) continue;
      const arg = call.getArguments()[0];
      if (arg && Node.isIdentifier(arg) && isRouteParamBinding(arg)) {
        problems.push(
          `${sf.getFilePath()}:${call.getStartLineNumber()}: [${CLAUSE.PARAM_COPY}] handler ${name} re-checks route param "${arg.getText()}"; withRequestLog already does`,
        );
      }
    }
  }
  return problems;
}

/** What is wrong with `sf` as a dynamic route file, empty when nothing is. */
function reachProblems(sf: SourceFile): string[] {
  const rel = apiRelativePath(sf.getFilePath());
  const handlers: Handler[] = [];
  return [
    ...classifyExports(sf, rel, handlers),
    ...catchAllProblems(sf, rel),
    ...nonUuidParamsProblems(sf, rel, handlers),
    ...paramCopyProblems(sf, handlers),
  ];
}

function memoryProject(files: Record<string, string>): Project {
  const project = new Project({ useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true });
  for (const [file, text] of Object.entries(files)) project.createSourceFile(file, text);
  return project;
}

let realTree: { rels: string[]; problems: string[] } | undefined;
/** The real tree, parsed once and shared by the per-clause assertions. */
function realTreeProblems() {
  if (realTree) return realTree;
  const files = walkRouteFiles(API_DIR).filter((file) => apiRelativePath(file).includes("["));
  // Syntax only: the check reads each route file's own exports, so imports are
  // not loaded (resolving them parses much of src/ and runs past the timeout).
  const project = new Project({ skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true });
  project.addSourceFilesAtPaths(files);
  realTree = {
    rels: project.getSourceFiles().map((sf) => apiRelativePath(sf.getFilePath())).sort(),
    problems: project.getSourceFiles().flatMap(reachProblems),
  };
  return realTree;
}

const problemsFor = (clause: Clause) => realTreeProblems().problems.filter((p) => p.includes(`[${clause}]`));

describe("dynamic route files reach withRequestLog's param check", () => {
  it("walks the whole dynamic route tree", () => {
    const { rels } = realTreeProblems();
    expect(rels.length, "the walk is truncated").toBeGreaterThanOrEqual(100);
    for (const member of [
      "scim/v2/Users/[id]/route.ts",
      "teams/[teamId]/members/[memberId]/approve/route.ts",
      "vault/delegation/[id]/route.ts",
    ]) {
      expect(rels, `missing ${member}`).toContain(member);
    }
  }, 60_000);

  it("classifies every export and wraps every handler in withRequestLog", () => {
    expect(problemsFor(CLAUSE.EXPORTS)).toEqual([]);
  }, 60_000);

  it("has no catch-all segment but [...nextauth]", () => {
    expect(problemsFor(CLAUSE.CATCH_ALL)).toEqual([]);
  }, 60_000);

  it("passes nonUuidParams only from the pinned SCIM routes, as exactly [\"id\"]", () => {
    expect(problemsFor(CLAUSE.NON_UUID)).toEqual([]);
  }, 60_000);

  it("keeps no per-route copy of the param check (tripwire)", () => {
    expect(problemsFor(CLAUSE.PARAM_COPY)).toEqual([]);
  }, 60_000);
});

describe("the reach check itself", () => {
  const WRAPPER_IMPORT = `import { withRequestLog } from "${WRAPPER_MODULE}";\n`;
  const ROUTE = "/repo/src/app/api/teams/[teamId]/passwords/[id]/route.ts";
  const problemsOf = (text: string, file = ROUTE) =>
    reachProblems(memoryProject({ [file]: text }).getSourceFileOrThrow(file));

  it.each([
    ["a wrapped handler", `${WRAPPER_IMPORT}async function handleGET() { return null; }\nexport const GET = withRequestLog(handleGET);`],
    ["an inline wrapped arrow", `${WRAPPER_IMPORT}export const POST = withRequestLog(async () => null);`],
    ["an aliased wrapper import", `import { withRequestLog as logged } from "${WRAPPER_MODULE}";\nexport const GET = logged(async () => null);`],
    ["route-segment config beside a handler", `${WRAPPER_IMPORT}export const runtime = "nodejs";\nexport const GET = withRequestLog(async () => null);`],
    ["a same-name binding that is not a route param", `${WRAPPER_IMPORT}async function handleGET(req, ctx) { const { id } = parsed.data; if (!uuidSchema.safeParse(id).success) return null; return null; }\nexport const GET = withRequestLog(handleGET);`],
    ["a uuid schema inside a body schema", `${WRAPPER_IMPORT}const schema = z.object({ serviceAccountId: uuidSchema });\nasync function handleGET(req, ctx) { const { teamId } = await ctx.params; return schema.safeParse(body); }\nexport const GET = withRequestLog(handleGET);`],
  ])("accepts %s", (_label, text) => {
    expect(problemsOf(text)).toEqual([]);
  });

  it("accepts the pinned SCIM route passing nonUuidParams: [\"id\"] on every export", () => {
    const text = `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null, { nonUuidParams: ["id"] });\nexport const PUT = withRequestLog(async () => null, { nonUuidParams: ["id"] });`;
    expect(problemsOf(text, "/repo/src/app/api/scim/v2/Users/[id]/route.ts")).toEqual([]);
  });

  it("accepts the _-prefixed re-exports in the nextauth route", () => {
    const text = `${WRAPPER_IMPORT}function wrap(h) { return h; }\nexport { wrap as _wrap };\nexport const GET = withRequestLog(wrap(handlers.GET));`;
    expect(problemsOf(text, "/repo/src/app/api/auth/[...nextauth]/route.ts")).toEqual([]);
  });

  it.each([
    [
      "(1) an unwrapped handler binding",
      `${WRAPPER_IMPORT}async function handleGET() { return null; }\nexport const GET = handleGET;`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "(2) a renamed re-export of a handler",
      `${WRAPPER_IMPORT}async function handleGET() { return null; }\nexport { handleGET as GET };`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "(3) withRequestLog imported from another module",
      `import { withRequestLog } from "./local-log";\nexport const GET = withRequestLog(async () => null);`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "(3b) a local withRequestLog",
      `const withRequestLog = (h) => h;\nexport const GET = withRequestLog(async () => null);`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "an exported handler function declaration",
      `export async function GET() { return null; }`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "export *",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null);\nexport * from "./other";`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "a default export",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null);\nexport default function () { return null; }`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "an unknown export",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null);\nexport const helper = 1;`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "a _-prefixed re-export outside the nextauth route",
      `${WRAPPER_IMPORT}function wrap(h) { return h; }\nexport { wrap as _wrap };\nexport const GET = withRequestLog(async () => null);`,
      ROUTE,
      CLAUSE.EXPORTS,
    ],
    [
      "(4) nonUuidParams in a non-pinned route",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null, { nonUuidParams: ["id"] });`,
      ROUTE,
      CLAUSE.NON_UUID,
    ],
    [
      "a pinned SCIM route with a different nonUuidParams value",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null, { nonUuidParams: ["id", "x"] });`,
      "/repo/src/app/api/scim/v2/Groups/[id]/route.ts",
      CLAUSE.NON_UUID,
    ],
    [
      "a pinned SCIM route with an export missing nonUuidParams",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null, { nonUuidParams: ["id"] });\nexport const DELETE = withRequestLog(async () => null);`,
      "/repo/src/app/api/scim/v2/Users/[id]/route.ts",
      CLAUSE.NON_UUID,
    ],
    [
      "(5) a second catch-all segment",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null);`,
      "/repo/src/app/api/other/[...rest]/route.ts",
      CLAUSE.CATCH_ALL,
    ],
    [
      "an optional catch-all segment",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async () => null);`,
      "/repo/src/app/api/other/[[...rest]]/route.ts",
      CLAUSE.CATCH_ALL,
    ],
    [
      "(6) a renamed param checked inside || / ! expressions (sa-grants shape)",
      `${WRAPPER_IMPORT}const uuidSchema = z.string().uuid();
async function handleGET(req, ctx) {
  const { teamId, id: entryId, grantId } = await params;
  if (!uuidSchema.safeParse(entryId).success || !uuidSchema.safeParse(grantId).success) return null;
  return null;
}
export const GET = withRequestLog(handleGET);`,
      ROUTE,
      CLAUSE.PARAM_COPY,
    ],
    [
      "(7) a param read through ctx.params and checked with an inline schema",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async (req, ctx) => {
  const { id: requestId } = await ctx.params;
  if (!z.string().uuid().safeParse(requestId).success) return null;
  return null;
});`,
      ROUTE,
      CLAUSE.PARAM_COPY,
    ],
    [
      "a param tested with a regex",
      `${WRAPPER_IMPORT}export const GET = withRequestLog(async (req, ctx) => {
  const { id } = await ctx.params;
  if (!UUID_RE.test(id)) return null;
  return null;
});`,
      ROUTE,
      CLAUSE.PARAM_COPY,
    ],
  ])("refuses %s", (_label, text, file, clause) => {
    const problems = problemsOf(text, file);
    expect(problems.length).toBeGreaterThan(0);
    // Each mutation reddens its own clause and no other.
    expect(problems.every((p) => p.includes(`[${clause}]`))).toBe(true);
  });
});
