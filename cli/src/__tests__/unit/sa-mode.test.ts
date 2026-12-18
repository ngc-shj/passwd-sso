import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const server: { url: string } = { url: "" };

vi.mock("../../lib/secrets-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/secrets-config.js")>()),
  getSecretsServerUrl: () => server.url,
}));
vi.mock("../../lib/api-client.js", () => ({ getToken: vi.fn(), getTokenServerUrl: vi.fn() }));
vi.mock("../../commands/unlock.js", () => ({ autoUnlockIfNeeded: vi.fn() }));
vi.mock("../../lib/vault-state.js", () => ({ getEncryptionKey: vi.fn(), getUserId: vi.fn() }));
vi.mock("../../lib/output.js", () => ({
  error: vi.fn(), warn: vi.fn(), info: vi.fn(), success: vi.fn(), table: vi.fn(), json: vi.fn(), masked: vi.fn(),
}));

const { envCommand } = await import("../../commands/env.js");
const { runCommand } = await import("../../commands/run.js");
const { loadSecretsConfig } = await import("../../lib/secrets-config.js");
const { getToken } = await import("../../lib/api-client.js");
const { autoUnlockIfNeeded } = await import("../../commands/unlock.js");
const { getEncryptionKey } = await import("../../lib/vault-state.js");
const output = await import("../../lib/output.js");
const { GRANT_NOT_LIVE_REASONS } = await import("../../lib/v1-entry-failure.js");

// Produced by the web implementation (scripts/generate-sa-grant-vectors.mjs).
const vectors = JSON.parse(
  readFileSync(new URL("../fixtures/sa-grant-vectors.json", import.meta.url), "utf8"),
);
const TOKEN = "sa_testtoken";

type Responder = (req: IncomingMessage) => { status: number; headers?: Record<string, string>; body?: unknown };
let respond: Responder;
let seen: IncomingMessage[] = [];
let httpServer: Server;

function liveBody() {
  return {
    entry: vectors.entry,
    grant: {
      serviceAccountId: vectors.ctx.serviceAccountId,
      itemKeyId: vectors.ctx.itemKeyId,
      ...vectors.wrap,
    },
  };
}

beforeAll(async () => {
  httpServer = createServer((req, res) => {
    seen.push(req);
    const r = respond(req);
    res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
    res.end(r.body === undefined ? "" : JSON.stringify(r.body));
  });
  await new Promise<void>((ok) => httpServer.listen(0, "127.0.0.1", ok));
  server.url = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
});
afterAll(() => httpServer.close());

describe("service-account mode of env / run", () => {
  let dir: string;
  let configPath: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let logged: string[];

  function writeConfig(overrides: { id?: string; team?: string; entry?: string } = {}) {
    writeFileSync(join(dir, "token"), TOKEN, { mode: 0o600 });
    writeFileSync(join(dir, "key"), JSON.stringify(vectors.recipientPrivateJwk), { mode: 0o600 });
    chmodSync(join(dir, "token"), 0o600);
    chmodSync(join(dir, "key"), 0o600);
    configPath = join(dir, ".passwd-sso-env.json");
    writeFileSync(configPath, JSON.stringify({
      serviceAccount: {
        id: overrides.id ?? vectors.ctx.serviceAccountId,
        tokenRef: `file:${join(dir, "token")}`,
        keyRef: `file:${join(dir, "key")}`,
      },
      secrets: {
        DB_PASSWORD: {
          entry: overrides.entry ?? vectors.entry.id,
          field: "password",
          ...(overrides.team ? { team: overrides.team } : {}),
        },
      },
    }));
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "psso-sa-mode-"));
    seen = [];
    respond = () => ({ status: 200, body: liveBody() });
    logged = [];
    vi.mocked(output.error).mockReset();
    vi.mocked(getToken).mockReset();
    vi.mocked(autoUnlockIfNeeded).mockReset();
    vi.mocked(getEncryptionKey).mockReset();
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`__exit__${code}`);
    }) as never);
    logSpy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logged.push(a.join(" ")); });
  });
  afterEach(() => {
    exitSpy.mockRestore();
    logSpy.mockRestore();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function envFails(): Promise<string> {
    await expect(envCommand({ config: configPath, format: "json" })).rejects.toThrow("__exit__1");
    return String(vi.mocked(output.error).mock.calls[0]?.[0]);
  }

  it("env fetches the grant with the SA bearer token, decrypts it, and never touches the vault", async () => {
    writeConfig();
    vi.stubEnv("PSSO_PASSPHRASE", "must-be-ignored");

    await envCommand({ config: configPath, format: "json" });

    expect(JSON.parse(logged.join("\n"))).toEqual({ DB_PASSWORD: "p@ss-w0rd" });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`/api/v1/sa/grants/${vectors.entry.id}`);
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(autoUnlockIfNeeded).not.toHaveBeenCalled();
    expect(getEncryptionKey).not.toHaveBeenCalled();
    expect(getToken).not.toHaveBeenCalled();
  });

  it("run injects the secret and strips the SA token and passphrase from the child env", async () => {
    writeConfig();
    vi.stubEnv("PSSO_PASSPHRASE", "must-be-ignored");
    vi.stubEnv("PSSO_SA_TOKEN", "sa_from_parent");
    const outFile = join(dir, "child.json");
    const exited = new Promise<number>((ok) => {
      exitSpy.mockImplementation(((code?: number) => { ok(code ?? 0); }) as never);
    });

    await runCommand({
      config: configPath,
      command: [process.execPath, "-e",
        `require("fs").writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ pw: process.env.DB_PASSWORD, tok: process.env.PSSO_SA_TOKEN ?? null, pass: process.env.PSSO_PASSPHRASE ?? null }))`],
    });

    expect(await exited).toBe(0);
    expect(JSON.parse(readFileSync(outFile, "utf8"))).toEqual({ pw: "p@ss-w0rd", tok: null, pass: null });
    expect(autoUnlockIfNeeded).not.toHaveBeenCalled();
  });

  it("refuses a grant for another service account", async () => {
    writeConfig({ id: "99999999-9999-4999-8999-999999999999" });
    expect(await envFails()).toContain("SERVICE_ACCOUNT_MISMATCH");
  });

  it("refuses a grant whose itemKeyId differs from the entry's", async () => {
    writeConfig();
    const body = liveBody();
    body.grant.itemKeyId = "55555555-5555-4555-8555-555555555555";
    respond = () => ({ status: 200, body });
    expect(await envFails()).toContain("ITEM_KEY_MISMATCH");
  });

  it("refuses an entry from a team other than the configured one", async () => {
    writeConfig({ team: "66666666-6666-4666-8666-666666666666" });
    expect(await envFails()).toMatch(/different team/);
  });

  it("accepts the entry when the configured team matches", async () => {
    writeConfig({ team: vectors.ctx.teamId });
    await envCommand({ config: configPath, format: "json" });
    expect(JSON.parse(logged.join("\n"))).toEqual({ DB_PASSWORD: "p@ss-w0rd" });
  });

  it("accepts a configured team that differs only in case and surrounding whitespace", async () => {
    writeConfig({ team: `  ${vectors.ctx.teamId.toUpperCase()} ` });
    await envCommand({ config: configPath, format: "json" });
    expect(JSON.parse(logged.join("\n"))).toEqual({ DB_PASSWORD: "p@ss-w0rd" });
  });

  it("refuses a response that serves another entry than the one requested", async () => {
    writeConfig();
    respond = () => ({
      status: 200,
      body: { ...liveBody(), entry: { ...vectors.entry, id: "77777777-7777-4777-8777-777777777777" } },
    });
    const msg = await envFails();
    expect(msg).toMatch(/different entry/);
    expect(logged).toEqual([]);
  });

  it("accepts the served entry when the configured id differs only in case", async () => {
    writeConfig({ entry: vectors.entry.id.toUpperCase() });
    await envCommand({ config: configPath, format: "json" });
    expect(JSON.parse(logged.join("\n"))).toEqual({ DB_PASSWORD: "p@ss-w0rd" });
  });

  it("maps 409 SA_GRANT_NOT_LIVE (reason under details) to a clear message", async () => {
    writeConfig();
    respond = () => ({
      status: 409,
      body: { error: "SA_GRANT_NOT_LIVE", details: { status: "invalidated", reason: "item_key_changed" } },
    });
    const msg = await envFails();
    expect(msg).toMatch(/not live/);
    expect(msg).toContain("item_key_changed");
    expect(msg).toMatch(/refresh or re-create/);
  });

  it.each([
    ["entry_trashed", /restore the entry from the trash/],
    ["sa_inactive", /reactivate the service account/],
  ])("tells the operator how to resume a grant paused by %s, not to refresh it", async (reason, remedy) => {
    writeConfig();
    respond = () => ({ status: 409, body: { error: "SA_GRANT_NOT_LIVE", details: { status: "paused", reason } } });
    const msg = await envFails();
    expect(msg).toMatch(/is paused/);
    expect(msg).toMatch(remedy);
    expect(msg).not.toMatch(/refresh/);
  });

  it("knows exactly the adjudicator's reasons (as the web generator wrote them into the vectors)", () => {
    expect([...GRANT_NOT_LIVE_REASONS].sort()).toEqual(vectors.reasons);
  });

  it("does not print an unknown reason string from the server", async () => {
    writeConfig();
    respond = () => ({ status: 409, body: { error: "SA_GRANT_NOT_LIVE", details: { reason: "\u001b[31mevil" } } });
    expect(await envFails()).not.toContain("evil");
  });

  it("maps 404 to a clear message", async () => {
    writeConfig();
    respond = () => ({ status: 404, body: { error: "NOT_FOUND" } });
    expect(await envFails()).toMatch(/No grant for entry/);
  });

  it("does not follow a redirect with the bearer token", async () => {
    writeConfig();
    respond = () => ({ status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" } });
    expect(await envFails()).toMatch(/redirected the request/);
    expect(seen).toHaveLength(1);
  });

  it("reports a tampered blob without leaking decrypted or raw crypto text", async () => {
    writeConfig();
    const body = liveBody();
    body.entry = { ...body.entry, blobAuthTag: "00".repeat(16) };
    respond = () => ({ status: 200, body });
    const msg = await envFails();
    expect(msg).toMatch(/Could not open the granted entry/);
    expect(msg).not.toContain("p@ss-w0rd");
  });

  it("reports a missing token store entry by name", async () => {
    writeConfig();
    rmSync(join(dir, "token"));
    expect(await envFails()).toMatch(/No service-account token/);
    expect(seen).toHaveLength(0);
  });

  it("refuses a group-readable key file before any request", async () => {
    writeConfig();
    chmodSync(join(dir, "key"), 0o640);
    expect(await envFails()).toMatch(/no group\/world access/);
    expect(seen).toHaveLength(0);
  });
});

describe("serviceAccount in the secrets config", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "psso-sa-config-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function load(config: unknown) {
    const p = join(dir, "c.json");
    writeFileSync(p, JSON.stringify(config));
    return loadSecretsConfig(p);
  }
  const sa = { id: "sa-1", tokenRef: "file:/tmp/t", keyRef: "keychain:svc" };
  const secrets = { X: { entry: "e1", field: "password", team: "t1" } };

  it("accepts serviceAccount with team mappings", () => {
    const cfg = load({ serviceAccount: sa, secrets });
    expect(cfg.serviceAccount?.id).toBe("sa-1");
    expect(cfg.secrets.X.team).toBe("t1");
  });

  it("rejects serviceAccount together with apiKey", () => {
    expect(() => load({ apiKey: "api_x", serviceAccount: sa, secrets })).toThrow(/both 'apiKey' and 'serviceAccount'/);
  });

  it.each([
    [{ ...sa, tokenRef: "" }],
    [{ ...sa, keyRef: "nonsense" }],
    [{ ...sa, keyRef: "keychain:-bad" }],
    [{ id: "sa-1" }],
    ["str"],
  ])("rejects a malformed serviceAccount %j", (bad) => {
    expect(() => load({ serviceAccount: bad, secrets })).toThrow();
  });

  it("rejects an empty team", () => {
    expect(() => load({ serviceAccount: sa, secrets: { X: { entry: "e1", field: "f", team: " " } } })).toThrow(/team/);
  });
});
