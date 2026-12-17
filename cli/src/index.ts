#!/usr/bin/env node

/**
 * passwd-sso CLI — Password manager command-line interface.
 *
 * Long-lived process model: `unlock` enters a REPL loop where
 * commands can be executed interactively. `lock` exits the process.
 */

import { Command } from "commander";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { loginCommand } from "./commands/login.js";
import { statusCommand } from "./commands/status.js";
import { unlockCommand } from "./commands/unlock.js";
import { listCommand } from "./commands/list.js";
import { getCommand } from "./commands/get.js";
import { generateCommand } from "./commands/generate.js";
import { totpCommand } from "./commands/totp.js";
import { exportCommand } from "./commands/export.js";
import { envCommand } from "./commands/env.js";
import { runCommand } from "./commands/run.js";
import { apiKeyListCommand, apiKeyCreateCommand, apiKeyRevokeCommand } from "./commands/api-key.js";
import { saKeygenCommand, saPubkeyCommand, saTokenSetCommand } from "./commands/sa.js";
import { agentCommand } from "./commands/agent.js";
import { decryptCommand } from "./commands/decrypt.js";
import {
  auditVerifyCommand,
  InvalidAlgorithmError,
  InvalidTypError,
  InvalidSignatureError,
  ManifestSchemaValidationError,
  InvalidTenantIdFormatError,
  TenantNotInManifestError,
  ChainBreakError,
  ChainSeqRegressionError,
  InvalidTagSecretLengthError,
  KidMismatchError,
  ChainLocationMismatchError,
} from "./commands/audit-verify.js";
import { isUnlocked, lockVault } from "./lib/vault-state.js";
import { clearPendingClipboard } from "./lib/clipboard.js";
import { setInsecure, clearTokenCache, startBackgroundRefresh, stopBackgroundRefresh } from "./lib/api-client.js";
import * as output from "./lib/output.js";

const require = createRequire(import.meta.url);
const cliPkg = require("../package.json") as { version: string };

const program = new Command();

program
  .name("passwd-sso")
  .description("Password manager CLI")
  .version(cliPkg.version)
  .option("-k, --insecure", "Allow self-signed TLS certificates")
  .hook("preAction", () => {
    if (program.opts().insecure) {
      setInsecure(true);
    }
  });

program
  .command("login")
  .description("Authenticate via browser (OAuth 2.1 PKCE) or paste a token")
  .option("--token", "Use manual token paste instead of browser OAuth")
  .option("-s, --server <url>", "Server URL")
  .action((opts) => loginCommand({ useToken: opts.token, server: opts.server }));

program
  .command("status")
  .description("Show connection and vault status")
  .option("--json", "Output as JSON")
  .action((opts) => statusCommand({ json: opts.json }));

program
  .command("unlock")
  .description("Unlock the vault with your master passphrase")
  .action(async () => {
    await unlockCommand();
    if (isUnlocked()) {
      await interactiveMode();
    }
  });

program
  .command("generate")
  .description("Generate a secure password")
  .option("-l, --length <n>", "Password length", "20")
  .option("--no-uppercase", "Exclude uppercase letters")
  .option("--no-digits", "Exclude digits")
  .option("--no-symbols", "Exclude symbols")
  .option("-c, --copy", "Copy to clipboard")
  .option("--json", "Output as JSON")
  .action((opts) => generateCommand({
    length: parseInt(opts.length, 10),
    noUppercase: opts.uppercase === false,
    noDigits: opts.digits === false,
    noSymbols: opts.symbols === false,
    copy: opts.copy,
    json: opts.json,
  }));

program
  .command("env")
  .description("Output vault secrets as environment variables")
  .option("-c, --config <path>", "Path to .passwd-sso-env.json")
  .option("--format <format>", "Output format: shell, dotenv, json", "shell")
  .action((opts) => envCommand({ config: opts.config, format: opts.format }));

program
  .command("run")
  .description("Inject vault secrets into a command's environment")
  .option("-c, --config <path>", "Path to .passwd-sso-env.json")
  .argument("<command...>", "Command to execute")
  .action((command: string[], opts) => runCommand({ config: opts.config, command }));

const apiKeyCmd = program
  .command("api-key")
  .description("Manage API keys");

apiKeyCmd
  .command("list")
  .description("List all API keys")
  .option("--json", "Output as JSON")
  .action((opts) => apiKeyListCommand({ json: opts.json }));

apiKeyCmd
  .command("create")
  .description("Create a new API key")
  .requiredOption("-n, --name <name>", "Key name")
  .option("-s, --scopes <scopes>", "Comma-separated scopes", "passwords:read")
  .option("-d, --days <days>", "Expiry in days", "90")
  .option("--json", "Output as JSON")
  .action((opts) => apiKeyCreateCommand({
    name: opts.name,
    scopes: opts.scopes.split(","),
    days: parseInt(opts.days, 10),
    json: opts.json,
  }));

apiKeyCmd
  .command("revoke")
  .description("Revoke an API key")
  .argument("<id>", "API key ID")
  .option("--json", "Output as JSON")
  .action((id: string, opts) => apiKeyRevokeCommand(id, { json: opts.json }));

const saCmd = program
  .command("sa")
  .description("Service-account key and token for `run`/`env` service-account mode");

saCmd
  .command("keygen")
  .description("Generate the service account's P-256 key; prints the public JWK and fingerprint")
  .requiredOption("--key <ref>", "Where to store the private key: file:<path> or keychain:<service>")
  .option("--replace", "Replace an existing key (existing grants must be refreshed afterwards)")
  .action((opts) => saKeygenCommand({ key: opts.key, replace: opts.replace }));

saCmd
  .command("pubkey")
  .description("Print the public JWK and fingerprint of the stored key")
  .requiredOption("--key <ref>", "file:<path> or keychain:<service>")
  .action((opts) => saPubkeyCommand({ key: opts.key }));

const saTokenCmd = saCmd
  .command("token")
  .description("Service-account token storage");

saTokenCmd
  .command("set")
  .description("Store an sa_ token read from stdin")
  .requiredOption("--token-ref <ref>", "file:<path> or keychain:<service>")
  .action((opts) => saTokenSetCommand({ tokenRef: opts.tokenRef }));

program
  .command("agent")
  .description("Start SSH agent or decrypt agent backed by vault")
  .option("--eval", "Output shell eval-compatible commands")
  .option("--decrypt", "Start decrypt agent mode (Unix socket)")
  .action((opts) => agentCommand({ eval: opts.eval, decrypt: opts.decrypt }));

program
  .command("decrypt <id>")
  .description("Decrypt a credential field via agent socket (for hooks)")
  .requiredOption("--mcp-client <clientId>", "MCP client ID (mcpc_xxx) for authorization")
  .option("--field <field>", "Field to decrypt (default: password, ignored with --json)")
  .option("--json", "Output all decrypted fields as JSON (ignores --field)")
  .action((id: string, opts) => decryptCommand(id, { field: opts.field, mcpClient: opts.mcpClient, json: opts.json }));

program
  .command("audit-verify")
  .description("Verify an audit anchor manifest JWS (signature + optional tenant coverage)")
  .requiredOption("-m, --manifest <path-or-url>", "Path to JWS file or URL")
  .option("-p, --public-key <path>", "Path to .pub file (hex Ed25519); auto-fetched via kid if absent")
  .option("--my-tenant-id <uuid>", "Your tenant UUID for chain-coverage check")
  .option("--tag-secret-file <path>", "Path to file containing hex tag secret (recommended; must be mode 0600)")
  .option("--tag-secret <hex>", "Hex tag secret on the CLI (discouraged — recorded in shell history)")
  .option("--prior-manifest <path>", "Prior manifest JWS file for regression check")
  .option("--prior-public-key <path>", "Path to the prior manifest's .pub file, when it was signed under another key")
  .option("--archive-url <url>", "Override AUDIT_ANCHOR_PUBLIC_KEY_ARCHIVE_URL for public key fetch")
  .action(async (opts) => {
    try {
      await auditVerifyCommand({
        manifest: opts.manifest,
        publicKey: opts.publicKey,
        myTenantId: opts.myTenantId,
        tagSecret: opts.tagSecret,
        tagSecretFile: opts.tagSecretFile,
        priorManifest: opts.priorManifest,
        priorPublicKey: opts.priorPublicKey,
        archiveUrl: opts.archiveUrl,
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)) + "\n";
      process.stderr.write(msg);
      if (err instanceof InvalidAlgorithmError) process.exit(10);
      else if (err instanceof InvalidTypError) process.exit(11);
      else if (err instanceof InvalidSignatureError) process.exit(12);
      else if (err instanceof ManifestSchemaValidationError) process.exit(13);
      else if (err instanceof InvalidTenantIdFormatError) process.exit(14);
      else if (err instanceof TenantNotInManifestError) process.exit(15);
      else if (err instanceof ChainBreakError) process.exit(16);
      else if (err instanceof ChainSeqRegressionError) process.exit(17);
      else if (err instanceof InvalidTagSecretLengthError) process.exit(18);
      else if (err instanceof KidMismatchError) process.exit(19);
      else if (err instanceof ChainLocationMismatchError) process.exit(20);
      else process.exit(1);
    }
  });

try {
  await program.parseAsync();
} catch (err) {
  // Render action-handler errors as a clean one-liner — never a stack trace
  output.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// ─── Interactive REPL Mode ──────────────────────────────────────

async function interactiveMode(): Promise<void> {
  output.info("Vault unlocked. Type a command or `help` for options. `lock` to exit.");

  // Keep token alive during REPL session
  startBackgroundRefresh();

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "passwd-sso> ",
  });

  rl.prompt();

  for await (const line of rl) {
    const args = line.trim().split(/\s+/);
    const cmd = args[0];

    if (!cmd) {
      rl.prompt();
      continue;
    }

    try {
      switch (cmd) {
        case "list":
        case "ls":
          await listCommand({ json: args.includes("--json") });
          break;

        case "get":
          if (!args[1]) {
            output.error("Usage: get <id> [--copy] [--json] [--field <name>]");
          } else {
            const fieldIdx = args.indexOf("--field");
            const fieldArg = fieldIdx !== -1 ? args[fieldIdx + 1] : undefined;
            const field = fieldArg && !fieldArg.startsWith("-") ? fieldArg : undefined;
            if (fieldIdx !== -1 && !field) {
              output.error("Usage: get <id> --field <name>");
              break;
            }
            await getCommand(args[1], {
              copy: args.includes("--copy") || args.includes("-c"),
              json: args.includes("--json"),
              field,
            });
          }
          break;

        case "totp":
          if (!args[1]) {
            output.error("Usage: totp <id> [--copy] [--json]");
          } else {
            await totpCommand(args[1], {
              copy: args.includes("--copy") || args.includes("-c"),
              json: args.includes("--json"),
            });
          }
          break;

        case "generate":
        case "gen": {
          const lengthIdx = args.indexOf("-l");
          const lengthIdx2 = args.indexOf("--length");
          const idx = lengthIdx !== -1 ? lengthIdx : lengthIdx2;
          const rawLength = idx !== -1 ? args[idx + 1] : undefined;
          const parsedLength = rawLength && !rawLength.startsWith("-") ? parseInt(rawLength, 10) : NaN;
          if (idx !== -1 && (Number.isNaN(parsedLength) || parsedLength <= 0)) {
            output.error("Usage: generate [-l <number>] [--copy]");
            break;
          }
          await generateCommand({
            length: Number.isNaN(parsedLength) ? 20 : parsedLength,
            copy: args.includes("--copy") || args.includes("-c"),
            json: args.includes("--json"),
          });
          break;
        }

        case "export": {
          const fmtIdx = args.indexOf("--format");
          const outLong = args.indexOf("--output");
          const outShort = args.indexOf("-o");
          const outIdx = outLong !== -1 ? outLong : outShort;
          await exportCommand({
            format: fmtIdx !== -1 ? args[fmtIdx + 1] : "json",
            output: outIdx !== -1 ? args[outIdx + 1] : undefined,
          });
          break;
        }

        case "env": {
          const envFmtIdx = args.indexOf("--format");
          const envConfIdx = args.indexOf("-c");
          const envConfIdx2 = args.indexOf("--config");
          const envCIdx = envConfIdx !== -1 ? envConfIdx : envConfIdx2;
          await envCommand({
            config: envCIdx !== -1 ? args[envCIdx + 1] : undefined,
            format: envFmtIdx !== -1 ? args[envFmtIdx + 1] : "shell",
          });
          break;
        }

        case "decrypt": {
          if (!args[1]) {
            output.error("Usage: decrypt <id> --mcp-client <mcpc_xxx> [--field <field>]");
          } else {
            const tokenIdx = args.indexOf("--mcp-client");
            const mcpClient = tokenIdx !== -1 ? args[tokenIdx + 1] : undefined;
            if (!mcpClient || mcpClient.startsWith("-")) {
              output.error("Usage: decrypt <id> --mcp-client <mcpc_xxx> [--field <field>]");
              break;
            }
            const fieldIdx = args.indexOf("--field");
            const fieldArg = fieldIdx !== -1 ? args[fieldIdx + 1] : undefined;
            const field = fieldArg && !fieldArg.startsWith("-") ? fieldArg : undefined;
            const json = args.includes("--json");
            await decryptCommand(args[1], { field, mcpClient, json });
          }
          break;
        }

        case "api-key": {
          const sub = args[1];
          if (sub === "list") {
            await apiKeyListCommand({ json: args.includes("--json") });
          } else {
            output.error("Usage: api-key list [--json]");
          }
          break;
        }

        case "status":
          await statusCommand({ json: args.includes("--json") });
          break;

        case "lock":
        case "exit":
        case "quit":
          stopBackgroundRefresh();
          lockVault();
          clearTokenCache();
          clearPendingClipboard();
          output.success("Vault locked.");
          rl.close();
          return;

        case "help":
        case "?":
          console.log(`
Commands:
  list [--json]                                 List all entries
  get <id> [--copy] [--json]                    Show entry details
  get <id> --field password --copy              Copy a specific field
  totp <id> [--copy] [--json]                   Generate TOTP code
  generate [-l N] [--copy] [--json]             Generate password
  export [--format json|csv] [-o file]          Export vault
  env [--format shell|dotenv|json]              Output vault secrets as env vars
  decrypt <id> --mcp-client <mcpc_xxx> [--field]  Decrypt via agent socket
  api-key list [--json]                         List API keys
  status [--json]                               Show connection status
  lock                                          Lock vault and exit
          `.trim());
          break;

        default:
          output.error(`Unknown command: ${cmd}. Type 'help' for options.`);
      }
    } catch (err) {
      output.error(err instanceof Error ? err.message : "An error occurred");
    }

    rl.prompt();
  }

  // EOF (Ctrl+D) — cleanup
  stopBackgroundRefresh();
  lockVault();
  clearTokenCache();
  clearPendingClipboard();
  output.success("Vault locked.");
}
