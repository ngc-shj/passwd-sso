/**
 * Self-test for scripts/checks/check-stepup-route-table.mjs.
 *
 * Each fixture tree is clean except for one defect and the whole finding list
 * is asserted, so a refusal branch that stops firing, or one that starts firing
 * on its neighbour, turns a test red. The run on the real tree is the gate itself.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkStepUpRouteTable } from "../checks/check-stepup-route-table.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GATE = join(REPO_ROOT, "scripts/checks/check-stepup-route-table.mjs");

const DOC = "docs/security/step-up-reauth-routes.md";
const UNGATED = "scripts/checks/stepup-ungated-routes.txt";
const EXEMPT = "scripts/checks/stepup-delete-exempt.txt";

const IMPORT = 'import { requireRecentCurrentAuthMethod } from "@/lib/auth/session/recent-current-auth-method";\n';
const CALL = "  const e = await requireRecentCurrentAuthMethod(req, userId);\n";
const GUARD = `${CALL}  if (e) return e;\n`;

const handler = (method, body = "") =>
  `async function handle${method}(req) {\n${body}  return ok();\n}\nexport const ${method} = withRequestLog(handle${method});\n`;
/** A route whose DELETE has `body` in place of the guard; its gated row stays. */
const gatedRoute = (body, prelude = IMPORT) => prelude + handler("DELETE", body);

let root;
let files;

function docWith({ gated = "", deferred = "", more = "" } = {}) {
  return `# Doc

## Gated classes (require step-up)

Prose naming \`/api/anything\` is not a row.

## Team routes (gated)

| Route | Method(s) | Class |
|-------|-----------|-------|
| \`/api/teams/[teamId]\` | DELETE | lifecycle |
${gated}
## Vault-data permanent-delete routes (gated — class 7)

| Route | Method(s) | Note |
|-------|-----------|------|
| \`/api/teams/[teamId]\` | DELETE | also listed above |

## Deferred / not-yet-gated (tracked)

| Route | Method | Why deferred |
|-------|--------|--------------|
${deferred}${more}`;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stepup-route-table-"));
  files = {
    [DOC]: docWith(),
    [UNGATED]: "# comments only\n",
    [EXEMPT]: "# comments only\n",
    "src/app/api/teams/[teamId]/route.ts": gatedRoute(GUARD),
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function findings() {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return checkStepUpRouteTable(root).findings;
}

const TEAM = "src/app/api/teams/[teamId]/route.ts";
const NOTE = "src/app/api/notes/route.ts";
const only = (code, ...parts) => {
  const found = findings();
  expect(found).toHaveLength(1);
  expect(found[0].startsWith(`${code}: `)).toBe(true);
  for (const part of parts) expect(found[0]).toContain(part);
};

describe("accepted", () => {
  it("a gated method in two gated tables, with comment-only lists", () => {
    expect(findings()).toEqual([]);
  });

  it.each([
    ["a narrowed condition", `${CALL}  if (e && e.status !== 403) return e;\n`],
    ["work before the return", `${CALL}  if (e) {\n    await log();\n    return e;\n  }\n`],
    ["a nested return", `${CALL}  if (e) {\n    if (e.status !== 403) return e;\n    return redirect();\n  }\n`],
    ["a ternary return", `${CALL}  if (e) {\n    return e.status === 403 ? redirect() : e;\n  }\n`],
    ["a call in an inner branch", `  if (permanent) {\n  ${CALL}    if (e) return e;\n  }\n`],
  ])("%s", (_name, body) => {
    files[TEAM] = gatedRoute(body);
    expect(findings()).toEqual([]);
  });

  it.each([
    ["withRequestLog options", `async function handleDELETE(req) {\n${GUARD}}\nexport const DELETE = withRequestLog(handleDELETE, { nonUuidParams: ["id"] });\n`],
    ["an inline handler", `export const DELETE = withRequestLog(async (req) => {\n${GUARD}});\n`],
    ["an arrow handler by name", `const run = async (req) => {\n${GUARD}};\nexport const DELETE = withRequestLog(run);\n`],
    ["an exported function", `export async function DELETE(req) {\n${GUARD}}\n`],
  ])("%s", (_name, source) => {
    files[TEAM] = IMPORT + source;
    expect(findings()).toEqual([]);
  });

  it("an unresolvable wrapper and a non-method re-export in a file that never names the helper", () => {
    files[NOTE] = "export { helper as _helper };\nexport const POST = withRequestLog(wrap(handlers.POST));\n";
    files[UNGATED] = "POST /api/notes  # creates a note\n";
    expect(findings()).toEqual([]);
  });

  it("a mutation in each of the three not-gated lists, and an unlisted GET", () => {
    files[NOTE] = handler("GET") + handler("POST");
    files["src/app/api/a/route.ts"] = handler("PUT");
    files["src/app/api/b/route.ts"] = handler("POST") + handler("DELETE");
    files[UNGATED] = "POST /api/notes  # creates a note\n";
    files[DOC] = docWith({ deferred: "| `/api/a` | PUT | open |\n" });
    files[EXEMPT] = "src/app/api/b/route.ts  # one-time token ceremony\n";
    expect(findings()).toEqual([]);
  });

  it("every method of a multi-method row, beside a file that is not a route", () => {
    files[NOTE] = IMPORT + handler("PUT", GUARD) + handler("DELETE", GUARD);
    files["src/app/api/notes/helpers.ts"] = "export const helper = () => null;\n";
    files[DOC] = docWith({ gated: "| `/api/notes` | PUT, DELETE | lifecycle |\n" });
    expect(findings()).toEqual([]);
  });
});

it("sorts the findings", () => {
  files["src/app/api/a/route.ts"] = handler("POST");
  files["src/app/api/b/route.ts"] = handler("DELETE");
  expect(findings().map((f) => f.match(/\w+ \/api\/\w+/)[0])).toEqual(["DELETE /api/b", "POST /api/a"]);
});

describe("GATED_WITHOUT_STEPUP", () => {
  it("names the bare method of a route that gates the other one", () => {
    files[TEAM] = gatedRoute(GUARD) + handler("PUT");
    files[DOC] = docWith({ gated: "| `/api/teams/[teamId]` | PUT, DELETE | identity |\n" });
    only("GATED_WITHOUT_STEPUP", "PUT /api/teams/[teamId]");
  });

  it("does not count a call in a comment", () => {
    files[TEAM] = gatedRoute("  // const e = await requireRecentCurrentAuthMethod(req, userId); if (e) return e;\n");
    only("GATED_WITHOUT_STEPUP", "DELETE /api/teams/[teamId]");
  });
});

describe("STEPUP_NOT_IN_TABLE", () => {
  it.each(["POST", "GET"])("reports a %s that enforces step-up with no gated row", (method) => {
    files[NOTE] = IMPORT + handler(method, GUARD);
    only("STEPUP_NOT_IN_TABLE", `${method} /api/notes`);
  });
});

describe("UNCLASSIFIED_MUTATION", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("reports a %s in no list, under any prefix", (method) => {
    files[NOTE] = handler(method);
    only("UNCLASSIFIED_MUTATION", `${method} /api/notes`);
  });

  it("reads route.tsx", () => {
    files["src/app/api/notes/route.tsx"] = handler("POST");
    only("UNCLASSIFIED_MUTATION", "POST /api/notes");
  });
});

// Every case keeps the gated row, so a second finding would mean the unknown
// step-up state leaked into the classification.
describe("STEPUP_NOT_ENFORCED", () => {
  it.each([
    ["a dropped result", "  await requireRecentCurrentAuthMethod(req, userId);\n", 3],
    ["a call that is not awaited", "  const e = requireRecentCurrentAuthMethod(req, userId);\n  if (e) return e;\n", 3],
    ["a call in parentheses that is not awaited", "  const e = (requireRecentCurrentAuthMethod(req, userId));\n  if (e) return e;\n", 3],
    ["the helper passed to another function", "  const e = await run(requireRecentCurrentAuthMethod, req);\n  if (e) return e;\n", 3],
    ["a statement before the if", `${CALL}  await mutate();\n  if (e) return e;\n`, 3],
    ["an if without a return", `${CALL}  if (e) log(e);\n`, 3],
    ["an if on something else", `${CALL}  if (other) return e;\n`, 3],
    ["an if the result does not decide", `${CALL}  if (e || other) return e;\n`, 3],
    ["a nested function", `  const check = async () => {\n${GUARD}  };\n`, 4],
  ])("%s", (_name, body, line) => {
    files[TEAM] = gatedRoute(body);
    only("STEPUP_NOT_ENFORCED", `${TEAM}:${line} `);
  });

  it("a dropped result in a route that is in no list", () => {
    files[NOTE] = IMPORT + handler("POST", "  await requireRecentCurrentAuthMethod(req, userId);\n");
    only("STEPUP_NOT_ENFORCED", `${NOTE}:3 `);
  });

  it("a same-file helper", () => {
    files[TEAM] = `${IMPORT}async function gate(req) {\n${GUARD}}\n${handler("DELETE", "  await gate(req);\n")}`;
    only("STEPUP_NOT_ENFORCED", `${TEAM}:3 `);
  });

  it("an unresolvable handler", () => {
    files[TEAM] = `${IMPORT}async function run(req) {\n${GUARD}}\nexport const DELETE = withRequestLog(wrap(run));\n`;
    only("STEPUP_NOT_ENFORCED", `${TEAM}:3 `);
  });

  it("an import from another module", () => {
    files[TEAM] = gatedRoute(GUARD, 'import { requireRecentCurrentAuthMethod } from "./fake";\n');
    only("STEPUP_NOT_ENFORCED", `${TEAM}:1 `, "another module");
  });

  it("an alias", () => {
    files[TEAM] = gatedRoute(
      "  const e = await gate(req, userId);\n  if (e) return e;\n",
      IMPORT.replace("Method }", "Method as gate }"),
    );
    only("STEPUP_NOT_ENFORCED", `${TEAM}:1 `, "alias");
  });
});

describe("ROUTE_UNREADABLE", () => {
  it.each([
    ["no exported method", "export const runtime = 'nodejs';\n"],
    ["a syntax error", `${gatedRoute(GUARD)}export const = ;\n`],
  ])("%s, on a listed route", (_name, source) => {
    files[TEAM] = source;
    only("ROUTE_UNREADABLE", TEAM);
  });

  // DELETE is readable beside each of these, and its gated row must not turn into
  // a second finding: what the file exports is not fully known.
  it.each([
    ["export *", 'export * from "./impl";\n'],
    ["a destructured export", "export const { PUT } = handlers;\n"],
    ["a method re-exported by name", "export { run as PUT };\n"],
  ])("%s, beside a readable method", (_name, line) => {
    files[TEAM] = line + handler("DELETE");
    only("ROUTE_UNREADABLE", `${TEAM}:1 `);
  });
});

describe("CONTRADICTION", () => {
  const row = "| `/api/teams/[teamId]` | DELETE | open |\n";

  it.each([
    ["the Deferred table", () => (files[DOC] = docWith({ deferred: row }))],
    [UNGATED, () => (files[UNGATED] = "DELETE /api/teams/[teamId]  # some stated reason\n")],
    [EXEMPT, () => (files[EXEMPT] = `${TEAM}  # some stated reason\n`)],
  ])("a gated row that is also in %s", (where, arrange) => {
    arrange();
    only("CONTRADICTION", "DELETE /api/teams/[teamId]", "a gated table", where);
  });

  it("two not-gated lists", () => {
    files[NOTE] = handler("POST");
    files[DOC] = docWith({ deferred: "| `/api/notes` | POST | open |\n" });
    files[UNGATED] = "POST /api/notes  # creates a note\n";
    only("CONTRADICTION", "POST /api/notes", "the Deferred table", UNGATED);
  });
});

describe("STALE_ENTRY", () => {
  it.each([
    ["a gated row, missing route", "/api/gone", () => (files[DOC] = docWith({ gated: "| `/api/gone` | POST | sink |\n" }))],
    ["a gated row, missing method", "PUT /api/teams/[teamId]", () => (files[DOC] = docWith({ gated: "| `/api/teams/[teamId]` | PUT | sink |\n" }))],
    ["a Deferred row", "/api/gone", () => (files[DOC] = docWith({ deferred: "| `/api/gone` | POST | open |\n" }))],
    ["an ungated entry", "/api/gone", () => (files[UNGATED] = "POST /api/gone  # some stated reason\n")],
    ["an exempt file", "src/app/api/gone/route.ts", () => (files[EXEMPT] = "src/app/api/gone/route.ts  # some stated reason\n")],
  ])("%s", (_name, named, arrange) => {
    arrange();
    only("STALE_ENTRY", named);
  });

  it("a missing method in two lists is stale in each, not a contradiction", () => {
    files[DOC] = docWith({ gated: "| `/api/gone` | POST | sink |\n" });
    files[UNGATED] = "POST /api/gone  # some stated reason\n";
    const found = findings();
    expect(found).toHaveLength(2);
    expect(found.every((f) => f.startsWith("STALE_ENTRY: POST /api/gone "))).toBe(true);
  });
});

describe("input findings stop the run before classification", () => {
  // An unclassified mutation is present in every case and must not be reported.
  beforeEach(() => {
    files[NOTE] = handler("POST");
  });

  it.each([DOC, UNGATED, EXEMPT])("INPUT_MISSING: %s", (path) => {
    files[path] = null;
    only("INPUT_MISSING", path);
  });

  it("NO_ROUTES", () => {
    files[NOTE] = null;
    files[TEAM] = null;
    only("NO_ROUTES");
  });

  it.each([
    ["a row in another section", () => docWith({ more: "\n## Notes\n\n| `/api/notes` | POST | x |\n" })],
    ["a method cell with prose", () => docWith({ gated: "| `/api/notes` | POST only | x |\n" })],
    ["a route cell without backticks", () => docWith({ gated: "| /api/notes | POST | x |\n" })],
    ["no Deferred section", () => docWith().replace("## Deferred", "## Later")],
    ["no gated row", () => docWith().replaceAll("| `/api/teams/[teamId]` | DELETE |", "| none | none |")],
  ])("DOC_FORMAT: %s", (_name, text) => {
    files[DOC] = text();
    // A defect of the whole doc is reported on line 1.
    const line = files[DOC].split("\n").findIndex((l) => l.includes("/api/notes")) + 1 || 1;
    only("DOC_FORMAT", `${DOC}:${line} `);
  });

  it.each([
    ["no reason", UNGATED, "POST /api/notes\n"],
    ["a short reason", UNGATED, "POST /api/notes  # ok\n"],
    ["a method that is not a mutation", UNGATED, "GET /api/notes  # some stated reason\n"],
    ["a path where METHOD /api/path belongs", UNGATED, `${NOTE}  # some stated reason\n`],
    ["a path outside /api", UNGATED, "POST /notes  # some stated reason\n"],
    ["METHOD /api/path where a file belongs", EXEMPT, "POST /api/notes  # some stated reason\n"],
    ["a repeated entry", UNGATED, "POST /api/notes  # some stated reason\n".repeat(2)],
  ])("LIST_FORMAT: %s", (_name, path, text) => {
    files[path] = text;
    only("LIST_FORMAT", path);
  });
});

describe("the command", () => {
  const run = () => spawnSync("node", [GATE, root], { encoding: "utf8" });

  it("exits 0 on a clean tree and reports what it examined", () => {
    findings();
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("OK (1 route files, 1 methods, 1 gated)");
  });

  it("exits 1 and prints the finding", () => {
    files[NOTE] = handler("POST");
    findings();
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("UNCLASSIFIED_MUTATION: POST /api/notes");
  });

  it("is queued in pre-pr.sh, on the default root", () => {
    const prePr = readFileSync(join(REPO_ROOT, "scripts/pre-pr.sh"), "utf8");
    expect(prePr).toMatch(/^queue_step "Static: stepup-route-table" node scripts\/checks\/check-stepup-route-table\.mjs$/m);
  });
});
