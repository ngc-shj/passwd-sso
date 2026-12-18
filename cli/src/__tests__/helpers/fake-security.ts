/**
 * A stand-in for /usr/bin/security: a node script that records every spawn
 * (argv + stdin) to calls.jsonl and keeps items in items.json. The `mode`
 * file next to it picks the behaviour:
 *   ok      - stores what `security -i` is told to add
 *   stderr  - writes to stderr, exits 0, stores nothing
 *   drop    - silent, exits 0, stores nothing
 *   wrong   - silent, exits 0, stores a different value
 *   noninteractive - what the login keychain answers in a plain ssh session:
 *             the write prints errSecInteractionNotAllowed and exits 36; a
 *             read prints nothing and exits 36 (observed on macOS 26)
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = `#!${process.execPath}
const fs = require("fs");
const dir = __dirname;
const modePath = dir + "/mode";
const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, "utf8").trim() : "ok";
const itemsPath = dir + "/items.json";
const items = fs.existsSync(itemsPath) ? JSON.parse(fs.readFileSync(itemsPath, "utf8")) : {};
const args = process.argv.slice(2);
let stdin = "";
process.stdin.on("data", (d) => { stdin += d; });
process.stdin.on("end", () => {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, stdin }) + "\\n");
  if (mode === "noninteractive") {
    if (args[0] === "-i") {
      process.stderr.write("security: SecKeychainItemCreateFromContent (<default>): User interaction is not allowed.\\nadd-generic-password: returned -25308\\n");
    }
    process.exit(36);
  }
  if (args[0] === "-i") {
    for (const line of stdin.split("\\n").filter(Boolean)) {
      const t = line.split(" ");
      if (t[0] !== "add-generic-password") continue;
      const update = t.includes("-U");
      const svc = t[t.indexOf("-s") + 1];
      const hex = t[t.indexOf("-X") + 1];
      if (mode === "stderr") { process.stderr.write("security: simulated failure\\n"); process.exit(0); }
      if (mode === "drop") continue;
      if (items[svc] !== undefined && !update) { process.stderr.write("already exists\\n"); process.exit(0); }
      items[svc] = mode === "wrong" ? "AAAA" : Buffer.from(hex, "hex").toString("ascii");
    }
    fs.writeFileSync(itemsPath, JSON.stringify(items));
    process.exit(0);
  }
  if (args[0] === "find-generic-password") {
    const svc = args[args.indexOf("-s") + 1];
    if (items[svc] === undefined) {
      process.stderr.write("security: The specified item could not be found in the keychain.\\n");
      process.exit(44);
    }
    process.stdout.write(items[svc] + "\\n");
    process.exit(0);
  }
  process.stderr.write("unsupported\\n");
  process.exit(1);
});
`;

export interface FakeSecurity {
  dir: string;
  bin: string;
  setMode(mode: "ok" | "stderr" | "drop" | "wrong" | "noninteractive"): void;
  calls(): { args: string[]; stdin: string }[];
  cleanup(): void;
}

export function createFakeSecurity(): FakeSecurity {
  const dir = mkdtempSync(join(tmpdir(), "psso-fake-security-"));
  const bin = join(dir, "security");
  writeFileSync(bin, SCRIPT);
  chmodSync(bin, 0o755);
  return {
    dir,
    bin,
    setMode: (mode) => writeFileSync(join(dir, "mode"), mode),
    calls: () => {
      const p = join(dir, "calls.jsonl");
      if (!existsSync(p)) return [];
      return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
